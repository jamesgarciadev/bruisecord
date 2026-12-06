import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { RoomEvent, Track } from 'livekit-client'
import type { Room } from 'livekit-client'
import { joinVoiceChannel } from '@/lib/livekit'
import { startMic, stopMic } from '@/lib/mic'
import type { MicHandle } from '@/lib/mic'
import { micIsMuted, speakerSids } from '@/lib/participants'
import type { ParticipantView } from '@/lib/participants'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'

// Voice room store (Phase 2 voice core, bible §6.3 / §13). Ports the in-room logic of
// reference/legacy-voice/web/views/HomeView.vue onto the guild-scoped token endpoint:
// the room name IS the voice channel id, and the LiveKit identity is derived server-side
// from the caller's JWT (so no client-supplied identity is trusted). Scope is VOICE ONLY —
// camera/video tiling and screen share are Phase 3 and deliberately not scaffolded here
// (bible §0.2 rule 8: don't scaffold a later phase while an earlier one is unfinished).

export const useVoiceStore = defineStore('voice', () => {
  const audio = useAudioStore()
  const auth = useAuthStore()

  // ---- connection state ----
  const status = ref<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const errorMsg = ref('')
  const warnMsg = ref('')
  const channelId = ref<string | null>(null)

  // ---- in-room state ----
  const micMuted = ref(false)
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

  const inRoom = computed(() => status.value === 'connecting' || status.value === 'connected')

  // ---- participant board ----
  // Reads room.value (shallowRef) + roomVersion + activeSpeakers; recomputes when any changes.
  const participants = computed<ParticipantView[]>(() => {
    void roomVersion.value
    const r = room.value
    if (!r) return []
    const all = [r.localParticipant, ...Array.from(r.remoteParticipants.values())]
    return all.map((p) => ({
      sid: p.sid,
      identity: p.identity,
      // DECISION-NEEDED: the token's `name` claim is the userId, so p.name renders as a GUID.
      // Map identity -> friendly display name (guilds-store member lookup, or have the server
      // set the name claim) before the GuildView voice UI ships.
      name: p.name ?? p.identity,
      isYou: p === r.localParticipant,
      speaking: activeSpeakers.value.has(p.sid),
      micMuted: micIsMuted(p),
    }))
  })

  const remoteViews = computed(() => participants.value.filter((v) => !v.isYou))

  // ---- audio output routing ----
  function applyOutputTo(el: HTMLAudioElement, identity: string): void {
    el.volume = audio.effectiveVolume(identity)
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

  function refreshParticipants(): void {
    roomVersion.value++
  }

  function errMsg(e: unknown): string {
    return e instanceof Error ? e.message : String(e)
  }

  // ---- join / leave ----
  async function join(id: string): Promise<void> {
    void unlockAudio() // must run inside the user gesture (click) for the autoplay policy
    errorMsg.value = ''
    warnMsg.value = ''
    micMuted.value = false
    soundLocked.value = false
    audioEls.clear()
    updateAudioState()
    status.value = 'connecting'
    channelId.value = id
    try {
      const identity = auth.user?.id ?? 'unknown'
      const r = await joinVoiceChannel(id, identity)
      room.value = r

      r.on(RoomEvent.ParticipantConnected, () => refreshParticipants())
      r.on(RoomEvent.ParticipantDisconnected, (p) => {
        audio.forgetParticipantVolume(p.identity)
        refreshParticipants()
      })
      r.on(RoomEvent.TrackSubscribed, (track, publication, p) => {
        if (track.kind !== Track.Kind.Audio) return // voice-only; video tiling is Phase 3
        const el = track.attach() as HTMLAudioElement
        audioEls.set(publication.trackSid, { el, identity: p.identity })
        applyOutputTo(el, p.identity)
        el.addEventListener('playing', updateAudioState)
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
      r.on(RoomEvent.Disconnected, () => {
        void stopMic()
        micHandle = null
        status.value = 'idle'
        channelId.value = null
        room.value = null
        audioEls.clear()
        activeSpeakers.value = new Set()
        updateAudioState()
      })

      refreshParticipants()
      status.value = 'connected'

      micHandle = await startMic(r, {
        deviceId: audio.inputDeviceId || undefined,
        gain: audio.inputGain,
        audioContext: unlockCtx,
      })
      if (!micHandle) {
        warnMsg.value =
          'Microphone could not be started — check browser permissions and the selected input device.'
      }
    } catch (e) {
      status.value = 'error'
      errorMsg.value = errMsg(e)
      void room.value?.disconnect().catch(() => undefined)
      room.value = null
      channelId.value = null
    }
  }

  function leave(): void {
    void room.value?.disconnect() // the Disconnected handler tears down mic + state
  }

  async function toggleMic(): Promise<void> {
    const lp = room.value?.localParticipant
    if (!lp) return
    micMuted.value = !micMuted.value
    try {
      await lp.setMicrophoneEnabled(!micMuted.value)
    } catch {
      micMuted.value = !micMuted.value // revert the flag if the SDK call failed
    }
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

  // Input device change mid-session: rebuild the mic pipeline, preserving mute state.
  watch(
    () => audio.inputDeviceId,
    async () => {
      const r = room.value
      if (!r || !inRoom.value) return
      const keepMuted = micMuted.value
      await stopMic()
      micHandle = null
      // DECISION-NEEDED: the legacy rebuild did NOT pass the unlocked AudioContext, so changing
      // the input device while inputGain != 1 falls back to the SDK path (gain reapplies on rejoin).
      // Passing `audioContext: unlockCtx` here would preserve live gain — confirm intent at runtime.
      micHandle = await startMic(r, {
        deviceId: audio.inputDeviceId || undefined,
        gain: audio.inputGain,
      })
      if (keepMuted && r.localParticipant) {
        await r.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
      }
    },
  )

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
    micMuted,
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
    enableSound,
    participantVolPct,
    setParticipantVol,
  }
})