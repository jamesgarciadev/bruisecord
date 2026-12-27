import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { RoomEvent, Track } from 'livekit-client'
import type { Room } from 'livekit-client'
import { gateway } from '@/lib/gateway'
import { joinVoiceChannel } from '@/lib/livekit'
import { startMic, stopMic } from '@/lib/mic'
import type { MicHandle } from '@/lib/mic'
import { micIsMuted, speakerSids } from '@/lib/participants'
import type { ParticipantView } from '@/lib/participants'
import {
  playDeafenTone,
  playJoinTone,
  playLeaveTone,
  playMuteTone,
  playUndeafenTone,
  playUnmuteTone,
  setToneContext,
  setToneVolume,
} from '@/lib/sounds'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'

// Voice room store (Phase 2 voice core, bible §6.3 / §13). Ports the in-room logic of
// reference/legacy-voice/web/views/HomeView.vue onto the guild-scoped token endpoint:
// the room name IS the voice channel id, and the LiveKit identity is derived server-side
// from the caller's JWT (so no client-supplied identity is trusted). Scope is VOICE ONLY —
// camera/video tiling and screen share are Phase 3 and deliberately not scaffolded here
// (bible §0.2 rule 8: don't scaffold a later phase while an earlier one is unfinished).

/** Where the user most recently disconnected from — drives the UI's "left X" flash. */
export interface LastLeftInfo {
  channelName: string
  guildName: string
}

export const useVoiceStore = defineStore('voice', () => {
  const audio = useAudioStore()
  const auth = useAuthStore()
  const guilds = useGuildsStore()

  // ---- connection state ----
  const status = ref<'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'>('idle')
  const errorMsg = ref('')
  const warnMsg = ref('')
  const channelId = ref<string | null>(null)
  // Set by the Disconnected handler (before channelId is cleared) so the UI can show a
  // brief "left X" confirmation; reset when a new join starts.
  const lastLeft = ref<LastLeftInfo | null>(null)

  // ---- in-room state ----
  const micMuted = ref(false)
  // Deafened: silences all remote audio AND auto-mutes the mic (Discord behaviour —
  // undeafening restores audio but leaves the mic muted until the user unmutes).
  const deafened = ref(false)
  // Camera is OFF by default — the user opts in per session (Phase 3 will surface the toggle).
  const soundLocked = ref(false) // browser blocked autoplay; banner offers a tap-to-unlock
  const audioState = ref('no remote audio yet') // live diagnostic: how many remote <audio> els are playing
  const activeSpeakers = ref<Set<string>>(new Set()) // sids currently transmitting audio
  const roomVersion = ref(0) // bumped on membership / track-mute changes so participant views re-render

  // ---- non-reactive LiveKit handles ----
  const room = shallowRef<Room | null>(null)
  let micHandle: MicHandle | null = null
  let unlockCtx: AudioContext | null = null
  // trackSid -> attached <audio> element (+ owner identity), so we can retry play() after an
  // unlock tap and re-apply output routing / per-participant volumes live.
  const audioEls = new Map<string, { el: HTMLAudioElement; identity: string }>()

  // connecting | connected | reconnecting — the user is still in the room in all three.
  const inRoom = computed(() => status.value !== 'idle' && status.value !== 'error')

  // ---- participant board ----
  // Reads room.value (shallowRef) + roomVersion + activeSpeakers + guild member/presence state;
  // recomputes when any changes.
  // DECISION (D1, docs/voice-wiring-plan.md §1): LiveKit identity is the userId, so resolve
  // display names client-side from the guild member list — same nickname||displayName||username
  // logic as the sidebar, and guild.member.updated keeps renames live. The guild is derived
  // from the connected channel's id (not the route), so voice in guild A keeps correct names
  // while browsing guild B. Unknown members render as 'Unknown member' — never a GUID.
  // Server-side token metadata (bible §6.3) is tracked separately for non-web clients.
  function displayNameFor(identity: string, isYou: boolean): string {
    const voiceGuildId = guilds.channels.find((c) => c.id === channelId.value)?.guildId
    if (voiceGuildId) {
      const member = guilds.membersWithPresence(voiceGuildId).find((m) => m.userId === identity)
      if (member) return guilds.displayName(member)
    }
    if (isYou) return auth.user?.displayName ?? auth.user?.username ?? 'You'
    return 'Unknown member'
  }

  const participants = computed<ParticipantView[]>(() => {
    void roomVersion.value
    const r = room.value
    if (!r) return []
    const all = [r.localParticipant, ...Array.from(r.remoteParticipants.values())]
    return all.map((p) => {
      const isYou = p === r.localParticipant
      return {
        sid: p.sid,
        identity: p.identity,
        name: displayNameFor(p.identity, isYou),
        isYou,
        speaking: activeSpeakers.value.has(p.sid),
        micMuted: micIsMuted(p),
      }
    })
  })

  const remoteViews = computed(() => participants.value.filter((v) => !v.isYou))

  // ---- audio output routing ----
  function applyOutputTo(el: HTMLAudioElement, identity: string): void {
    el.volume = deafened.value ? 0 : audio.effectiveVolume(identity) // deafened == silent
    if (audio.outputDeviceId && 'setSinkId' in el) {
      const sinkEl = el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }
      void sinkEl.setSinkId(audio.outputDeviceId).catch(() => undefined)
    }
  }

  function applyOutputToAll(): void {
    for (const v of audioEls.values()) applyOutputTo(v.el, v.identity)
  }

  function updateAudioState(): void {
    const els = [...audioEls.values()]
    if (els.length === 0) {
      audioState.value = 'no remote audio yet'
      return
    }
    const playing = els.filter((v) => !v.el.paused).length
    audioState.value = `${playing}/${els.length} remote audio track(s) playing`
  }

  // ---- mobile autoplay unlock ----
  // Resume an AudioContext inside the user gesture (the join click) so later play() calls
  // succeed; a fresh context created outside a gesture can be left suspended on mobile.
  async function unlockAudio(): Promise<void> {
    try {
      const Ctx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctx) return
      unlockCtx ??= new Ctx()
      setToneContext(unlockCtx) // connection chimes share this context; skipped while suspended
      setToneVolume(audio.soundsVolume)
      await unlockCtx.resume()
    } catch {
      /* not fatal — the tap-to-enable banner covers it */
    }
  }

  /** Retry playback for every attached remote audio element inside a user gesture. */
  async function enableSound(): Promise<void> {
    await unlockAudio()
    for (const v of audioEls.values()) void v.el.play().catch(() => undefined)
    soundLocked.value = false
  }

  // ---- interface cues (gated by the audio store's "interface sounds" setting) ----
  function chimeJoin(): void {
    if (audio.connectionSounds) playJoinTone()
  }
  function chimeLeave(): void {
    if (audio.connectionSounds) playLeaveTone()
  }

  function refreshParticipants(): void {
    roomVersion.value++
  }

  function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e)
  }

  // ---- join / leave (R3: intent + generation) ----
  // R3 (architect review 2026-12-27): join()/leave() only record intent (desiredChannel)
  // and bump a generation counter. Every await inside join() re-checks the generation:
  // a superseded join closes the room it was building instead of leaking it (ghost), and
  // a leave() during 'connecting' stops the join before the mic goes live. Last click
  // always wins; two joins can never overlap.
  let joinGen = 0
  let desiredChannel: string | null = null

  /** UI back to "not in a room" — used when the latest intent is "out" (leave). */
  function resetToIdle(): void {
    status.value = 'idle'
    channelId.value = null
  }

  async function join(id: string, opts: { startMuted?: boolean; startDeafened?: boolean } = {}): Promise<void> {
    // No-op only when already in — or actively connecting to — this exact channel.
    // A click on a DIFFERENT channel always supersedes, even mid-join or mid-teardown
    // (the old guards dropped it on stale status/channelId — R3's lost-last-click bug).
    if (channelId.value === id && (room.value !== null || status.value === 'connecting')) return
    const myGen = ++joinGen
    desiredChannel = id
    void unlockAudio() // must run inside the user gesture (click) for the autoplay policy
    errorMsg.value = ''
    warnMsg.value = ''
    lastLeft.value = null
    micMuted.value = false
    deafened.value = false
    soundLocked.value = false
    audioEls.clear()
    updateAudioState()

    // Bible §6.3 step 2: leave the current room BEFORE joining a new one. Nulling
    // room.value first makes the old room's Disconnected handler a no-op (stale-room guard
    // below), so a late teardown from the replaced room can't kill the new room's mic.
    const old = room.value
    room.value = null
    if (old) {
      chimeLeave() // channel switch: the old room's Disconnected handler is suppressed by the stale-room guard
      void stopMic()
      micHandle = null
      await old.disconnect().catch(() => undefined)
      // R3: intent may have changed while the old room was tearing down. Continuing would
      // run a SECOND concurrent join (the ghost-room bug) — a superseded join just stops.
      if (myGen !== joinGen) {
        if (desiredChannel === null) resetToIdle()
        return
      }
    }

    status.value = 'connecting'
    channelId.value = id
    try {
      // Identity comes from the token (minted server-side from the authenticated user).
      const r = await joinVoiceChannel(id)
      if (myGen !== joinGen) {
        // R3: superseded while connecting — close the room before it can ever go live.
        await r.disconnect().catch(() => undefined)
        if (desiredChannel === null) resetToIdle()
        return
      }
      room.value = r

      r.on(RoomEvent.ParticipantConnected, () => refreshParticipants())
      // B3: identity is the stable userId — do NOT forget per-participant volume on leave;
      // bible §6.5 persists per-user volumes across sessions.
      r.on(RoomEvent.ParticipantDisconnected, () => refreshParticipants())
      r.on(RoomEvent.TrackSubscribed, (track, publication, p) => {
        if (track.kind !== Track.Kind.Audio) return // voice-only; video tiling is Phase 3
        const el = track.attach() as HTMLAudioElement
        audioEls.set(publication.trackSid, { el, identity: p.identity })
        applyOutputTo(el, p.identity)
        // B4: playback actually started — clear the tap-to-enable banner (legacy behaviour).
        el.addEventListener('playing', () => {
          soundLocked.value = false
          updateAudioState()
        })
        el.addEventListener('pause', updateAudioState)
        el.play().catch((e: unknown) => {
          if (e instanceof DOMException && e.name === 'NotAllowedError') soundLocked.value = true
          updateAudioState()
        })
        updateAudioState()
      })
      r.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
        audioEls.delete(publication.trackSid)
        track.detach()
        updateAudioState()
      })
      r.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
        activeSpeakers.value = speakerSids(speakers)
      })
      r.on(RoomEvent.TrackMuted, () => refreshParticipants())
      r.on(RoomEvent.TrackUnmuted, () => refreshParticipants())
      // Bible §11.1: surface LiveKit's automatic reconnection as its own state.
      r.on(RoomEvent.Reconnecting, () => {
        if (room.value === r) status.value = 'reconnecting'
      })
      r.on(RoomEvent.Reconnected, () => {
        if (room.value === r) status.value = 'connected'
      })
      r.on(RoomEvent.Disconnected, () => {
        // B1 stale-room guard: only tear down if THIS room is still the current one — a late
        // Disconnected from a replaced room must not clobber the new join's state or mic.
        if (room.value !== r) return
        // Remember where we were so the UI can show a brief "left X" confirmation —
        // channelId is cleared right below (guild data is still valid at this point).
        const ch = guilds.channels.find((c) => c.id === channelId.value)
        lastLeft.value = ch
          ? {
              channelName: ch.name,
              guildName: guilds.guilds.find((g) => g.id === ch.guildId)?.name ?? '',
            }
          : null
        chimeLeave()
        void stopMic()
        micHandle = null
        status.value = 'idle'
        deafened.value = false
        channelId.value = null
        room.value = null
        audioEls.clear()
        activeSpeakers.value = new Set()
        updateAudioState()
        reportVoiceState() // §6.3: channelId is null here — announce the leave
      })

      refreshParticipants()
      status.value = 'connected'
      chimeJoin()

      micHandle = await startMic(r, {
        deviceId: audio.inputDeviceId || undefined,
        gain: audio.inputGain,
        noiseSuppression: audio.noiseSuppression,
        audioContext: unlockCtx,
      })
      if (!micHandle) {
        // Distinguish "browser won't give us a mic on this origin" (plain http from a
        // non-localhost origin is not a secure context — getUserMedia doesn't exist there)
        // from a genuine permission/device problem, so the banner tells the truth.
        warnMsg.value = window.isSecureContext
          ? "Bruisecord couldn't start your microphone — check browser permissions and the selected input device."
          : 'Bruisecord needs a secure connection for the microphone — browsers block mic capture on plain http from other devices. Open the https:// address instead.'
      } else if (opts.startMuted) {
        // Bible §6.3 step 5: respect the saved self-mute setting when joining.
        micMuted.value = true
        await r.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
      }
      // Saved deafen preference (Discord parity): re-apply on join, silently —
      // the join chime already played; a deafen cue here would double up.
      if (opts.startDeafened) await deafen({ cue: false })
      // R3: re-check AFTER mic start (and the mute/deafen calls) — a Disconnect or switch
      // landing anywhere in this window must close our room, not leave a live mic behind
      // (the old code went 'connected' with the mic up after the user had left).
      if (myGen !== joinGen) {
        micHandle = null
        // Only stop the shared mic pipeline when the user asked out; otherwise the
        // winning join's startMic tears down whatever is active first (mic.ts).
        if (desiredChannel === null) await stopMic()
        await r.disconnect().catch(() => undefined)
        if (desiredChannel === null) resetToIdle()
        return
      }
      reportVoiceState() // §6.3 step 6: announce the joined state (flags are final here)
    } catch (e) {
      if (myGen !== joinGen) return // superseded; the newer intent owns the state
      status.value = 'error'
      errorMsg.value = errMsg(e)
      void room.value?.disconnect().catch(() => undefined)
      room.value = null
      channelId.value = null
    }
  }

  function leave(): void {
    // R3: bump the generation so an in-flight join abandons at its next await — the mic
    // never goes live after Disconnect — then close the current room; the Disconnected
    // handler tears down mic + state. Still connecting (no room yet): reset the UI here;
    // the abandoning join's superseded path agrees (idempotent).
    joinGen++
    desiredChannel = null
    const r = room.value
    if (r) {
      void r.disconnect()
    } else if (status.value === 'connecting') {
      resetToIdle()
    }
  }

  // ---- §6.3 step 6: gateway voice-state reporting ----
  // Join/leave/mute/deafen changes are pushed over the gateway; the 30 s heartbeat re-sends the
  // current state (the server treats an identical payload as a TTL refresh — no broadcast). A
  // closed tab stops heart-beating and the Redis TTL reaps the ghost (§6.3).
  function reportVoiceState(): void {
    const p = gateway.voiceStateUpdate(channelId.value, micMuted.value, deafened.value, false, false)
    p?.catch(() => undefined) // gateway down must not break voice
  }

  let voiceHeartbeat: ReturnType<typeof setInterval> | null = null
  watch(inRoom, (inside) => {
    if (voiceHeartbeat) {
      clearInterval(voiceHeartbeat)
      voiceHeartbeat = null
    }
    if (inside) voiceHeartbeat = setInterval(reportVoiceState, 30_000)
  })

  async function toggleMic(): Promise<void> {
    const lp = room.value?.localParticipant
    if (!lp) return
    micMuted.value = !micMuted.value
    const nowMuted = micMuted.value
    try {
      await lp.setMicrophoneEnabled(!nowMuted)
      // Cue only after the SDK call succeeded — a failed toggle shouldn't click.
      if (audio.connectionSounds) {
        if (nowMuted) playMuteTone()
        else playUnmuteTone()
      }
      reportVoiceState() // §6.3 step 6: mute state changed
    } catch {
      micMuted.value = !nowMuted // revert the flag if the SDK call failed
    }
  }

  // ---- deafen (PR-3, bible §6.4) ----
  // Deafen silences every remote audio element and auto-mutes the mic; undeafen
  // restores audio but deliberately leaves the mic muted (Discord behaviour —
  // the user must unmute explicitly).
  async function deafen(opts: { cue?: boolean } = {}): Promise<void> {
    if (deafened.value) return
    deafened.value = true
    applyOutputToAll() // every attached element drops to volume 0 (see applyOutputTo)
    if (!micMuted.value) {
      micMuted.value = true
      await room.value?.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
    }
    if (opts.cue !== false && audio.connectionSounds) playDeafenTone()
  }

  function undeafen(): void {
    if (!deafened.value) return
    deafened.value = false
    applyOutputToAll() // volumes restored; mic stays muted until the user unmutes
    if (audio.connectionSounds) playUndeafenTone()
  }

  async function toggleDeafen(): Promise<void> {
    if (deafened.value) undeafen()
    else await deafen()
    reportVoiceState() // §6.3 step 6: deaf state changed
  }

  // ---- per-participant volume helpers (UI slider binds to these) ----
  function participantVolPct(identity: string): number {
    return Math.round(audio.participantVolume(identity) * 100)
  }

  function setParticipantVol(identity: string, pct: number): void {
    audio.setParticipantVolume(identity, pct / 100)
  }

  // ---- live audio controls (react to the audio store) ----
  // Input gain: live on the custom pipeline (no republish needed); no-op on the SDK path.
  watch(
    () => audio.inputGain,
    (g) => micHandle?.setGain(g),
  )

  // Chime volume applies live - its own track, independent of voice/master volume.
  watch(() => audio.soundsVolume, (v) => setToneVolume(v))

  // Input device change mid-session: rebuild the mic pipeline, preserving mute state.
  // DECISION (D2, docs/voice-wiring-plan.md §1): pass the unlocked AudioContext so live input
  // gain survives the device change; mic.ts marks caller-provided contexts ownsCtx=false, so
  // rebuilds never close the shared context. Runtime verification: plan R6 (A/B on mobile).
  // Serialized: two rapid device changes can't interleave two startMic calls (which would
  // double-publish the mic track); a change during a rebuild sets a pending flag and re-runs
  // once with the latest deviceId.
  let micRebuildQueued = false
  let micRebuildPending = false

  async function rebuildMicPipeline(): Promise<void> {
    const r = room.value
    if (!r || !inRoom.value) return
    const keepMuted = micMuted.value
    await stopMic()
    micHandle = null
    micHandle = await startMic(r, {
      deviceId: audio.inputDeviceId || undefined,
      gain: audio.inputGain,
      noiseSuppression: audio.noiseSuppression,
      audioContext: unlockCtx,
    })
    if (keepMuted && r.localParticipant) {
      await r.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
    }
  }

  // Input device OR noise-suppression change mid-session: rebuild the capture pipeline
  // (serialized below, so rapid toggles can't interleave two startMic calls).
  watch(() => [audio.inputDeviceId, audio.noiseSuppression], () => {
    if (micRebuildQueued) {
      micRebuildPending = true
      return
    }
    micRebuildQueued = true
    void (async () => {
      try {
        do {
          micRebuildPending = false
          await rebuildMicPipeline()
        } while (micRebuildPending)
      } finally {
        micRebuildQueued = false
      }
    })()
  })

  // Output routing + master / per-participant volumes apply live to attached elements.
  watch(
    [() => audio.outputDeviceId, () => audio.masterVolume, () => audio.participantVolumes],
    () => applyOutputToAll(),
    { deep: true },
  )

  return {
    // state
    status,
    errorMsg,
    warnMsg,
    channelId,
    lastLeft,
    micMuted,
    deafened,
    soundLocked,
    audioState,
    activeSpeakers,
    inRoom,
    // derived
    participants,
    remoteViews,
    // actions
    join,
    leave,
    toggleMic,
    toggleDeafen,
    enableSound,
    participantVolPct,
    setParticipantVol,
  }
})