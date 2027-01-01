import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch } from 'vue'
import { DisconnectReason, RoomEvent, Track } from 'livekit-client'
import type { RemoteParticipant, RemoteTrack, RemoteTrackPublication, Room } from 'livekit-client'
import { ApiError, type ConversationDto } from '@/lib/api'
import { createBooster, type Boost } from '@/lib/boost'
import { CALL_ENDED, callName, personName } from '@/lib/conversations'
import { gateway } from '@/lib/gateway'
import { joinVoiceChannel } from '@/lib/livekit'
import { startMic } from '@/lib/mic'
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
import { useConversationsStore } from '@/stores/conversations'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useNoticesStore } from '@/stores/notices'
import { usePushToTalkStore } from '@/stores/pushToTalk'

// Voice room store (Phase 2 voice core, bible §6.3 / §13). Ports the in-room logic of
// reference/legacy-voice/web/views/HomeView.vue onto the guild-scoped token endpoint:
// the room name IS the voice channel id (or, for a call between friends, the conversation's:
// docs/messages-design.md, section 3), and the LiveKit identity is derived server-side
// from the caller's JWT (so no client-supplied identity is trusted). Scope is VOICE ONLY —
// camera/video tiling and screen share are Phase 3 and deliberately not scaffolded here
// (bible §0.2 rule 8: don't scaffold a later phase while an earlier one is unfinished).

/** Where the user most recently disconnected from — drives the UI's "left X" flash. */
export interface LastLeftInfo {
  channelName: string
  guildName: string
}

const MIC_FAILED =
  "Mist couldn't start your microphone — check browser permissions and the selected input device."
const MIC_DROPPED =
  'Your microphone was turned off because of a problem. Click unmute to start it again.'

/** How long a call rings (docs/messages-design.md, section 3). */
const ANSWER_MS = 30_000
/** Token + connect, just above livekit-client's own 15 s timeouts. */
const CONNECT_LIMIT_MS = 20_000
/** Closing a replaced room; after this the next join proceeds anyway. */
const CLOSE_LIMIT_MS = 3_000

const MUTE_KEY = 'bruisecord.muted'
const DEAFEN_KEY = 'bruisecord.deafened'

function loadFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function saveFlag(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0')
  } catch {
    /* private mode etc. — the setting stays in memory */
  }
}

/** One join, from click to leave. Owns its room and mic; never touches another session's. */
interface Session {
  channelId: string
  /** The conversation as it was when joining; null in a server's channel. */
  talk: ConversationDto | null
  /** Only join a call that is on; never start one. */
  joinOnly: boolean
  /** Aborted once this session is replaced or left. */
  abort: AbortController
  /** Set before connecting, so an attempt in flight can always be closed. */
  room: Room | null
  /** Settles when the connection attempt is over (and closed, if it opened too late). */
  attempt: Promise<unknown>
  mic: MicHandle | null
  micBusy: boolean
  micRestart: boolean
  /** Mute state last applied to the room's mic; compared with micMuted to find work to do. */
  micSentMuted: boolean
  /** A moderator's mute made LiveKit drop our mic track, so the mic we hold is dead. */
  micRevoked: boolean
  /** The server threw us out. */
  removed: boolean
  /** One automatic rejoin if our own unfinished close may get us kicked as a duplicate. */
  mayRejoin: boolean
  /** The moderator's restriction in the channel we came from, until the user knows how this one differs. */
  cameFrom: Restriction | null
}

interface Restriction {
  muted: boolean
  deaf: boolean
}

/** Resolves true if `p` settles within `ms`, false if the limit is hit first. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms)
  })
  const done = p.then(
    () => true,
    () => true,
  )
  const inTime = await Promise.race([done, limit])
  clearTimeout(timer)
  return inTime
}

/** From here on our own ring shows: -50 dB, below a quiet voice and above a quiet room. */
const OWN_VOICE_RMS = 0.003

export const useVoiceStore = defineStore('voice', () => {
  const audio = useAudioStore()
  const auth = useAuthStore()
  const conversations = useConversationsStore()
  const guilds = useGuildsStore()
  const notices = useNoticesStore()
  const lockIn = useLockInStore()
  const lockInGroup = useLockInGroupStore()
  const ptt = usePushToTalkStore()

  // ---- connection state ----
  const status = ref<'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'>('idle')
  const errorMsg = ref('')
  const warnMsg = ref('')
  const channelId = ref<string | null>(null)
  // Set by the Disconnected handler (before channelId is cleared) so the UI can show a
  // brief "left X" confirmation; reset when a new join starts.
  const lastLeft = ref<LastLeftInfo | null>(null)

  /** We called and nobody has come yet: 'waiting', then 'long' after ANSWER_MS. The same whatever the reason; the call goes on. */
  const unanswered = ref<'waiting' | 'long' | null>(null)
  let answerTimer: ReturnType<typeof setTimeout> | undefined
  function waitForAnswer(on: boolean): void {
    clearTimeout(answerTimer)
    unanswered.value = on ? 'waiting' : null
    if (on) answerTimer = setTimeout(() => (unanswered.value = 'long'), ANSWER_MS)
  }

  /** Who declined the call we are in. */
  const decliners = ref<string[]>([])
  /** "Ann, Bob and Cat declined your call.", or ''. */
  const declined = computed(() => {
    const names = decliners.value.map((id) => displayNameFor(id, false))
    const last = names.pop()
    return last ? `${names.length ? `${names.join(', ')} and ` : ''}${last} declined your call.` : ''
  })
  // Every window of the caller is told; only the one in that call shows it.
  watch(
    () => guilds.callDeclined,
    (e) => {
      if (!e || e.conversationId !== channelId.value || decliners.value.includes(e.userId)) return
      decliners.value.push(e.userId)
      notices.show(declined.value)
    },
    { flush: 'sync' },
  )

  // ---- in-room state ----
  // The user's own mute/deafen settings: the only copy, saved, and never reset by joining,
  // switching or leaving. The mic and audio elements follow them, not the other way round.
  // Deafened silences all remote audio and always means muted; undeafening leaves the mic
  // muted until the user unmutes, and unmuting while deafened also undeafens (bible §6.4).
  const deafened = ref(loadFlag(DEAFEN_KEY))
  const micMuted = ref(deafened.value || loadFlag(MUTE_KEY))
  watch(micMuted, (on) => saveFlag(MUTE_KEY, on), { flush: 'sync' })
  watch(deafened, (on) => saveFlag(DEAFEN_KEY, on), { flush: 'sync' })
  // A moderator's mute/deafen in the current call, read from LiveKit's permissions: what is really
  // enforced. Separate from the settings above, which it never changes. Deafened includes muted.
  const serverMuted = ref(false)
  const serverDeafened = ref(false)
  /** Our call as the API reports it: says which mute it is, not whether it is in force. */
  const ownState = computed(() => {
    const state = guilds.voiceStates[auth.user?.id ?? '']
    return state && state.channelId === channelId.value ? state : null
  })
  /** Why a moderator's mute locks the mic button; '' when it doesn't. */
  const micLock = computed(() => {
    if (!serverMuted.value) return ''
    if (ownState.value?.serverMute) return 'Muted in this server by a moderator'
    if (ownState.value?.roomMute) return 'Muted in this room by a moderator'
    return 'Muted by a moderator'
  })
  /** The current call's mic is being started or changed. LiveKit can take 10 s to give up on a refused start. */
  const micBusy = ref(false)
  /** The user isn't muted, but nobody can hear them yet. */
  const micStarting = computed(() => micBusy.value && !micMuted.value && !serverMuted.value)
  // Lifting one of two mutes changes nothing for LiveKit, so only the report can tell.
  watch(ownState, (now, before) => {
    if (!now || before?.channelId !== now.channelId || !serverMuted.value) return
    const still = now.serverDeaf ? 'still deafened by a moderator' : 'still muted in this server'
    if (before.roomMute && !now.roomMute && now.serverMute)
      notices.show(`A moderator lifted your room mute. You're ${still}.`)
    else if (before.serverMute && !now.serverMute && !before.serverDeaf && now.roomMute)
      notices.show("A moderator lifted your server mute. You're still muted in this room.")
  })
  // Camera is OFF by default — the user opts in per session (Phase 3 will surface the toggle).
  const soundLocked = ref(false) // browser blocked autoplay; banner offers a tap-to-unlock
  const audioState = ref('no remote audio yet') // live diagnostic: how many remote <audio> els are playing
  const activeSpeakers = ref<Set<string>>(new Set()) // sids currently transmitting audio
  /** Is our own voice being sent? Measured here, not by the server, which ignores quiet microphones. Null: can't tell. */
  const ownVoice = ref<boolean | null>(null)
  const roomVersion = ref(0) // bumped on membership / track-mute changes so participant views re-render

  // ---- non-reactive LiveKit handles ----
  const room = shallowRef<Room | null>(null)
  let unlockCtx: AudioContext | null = null
  // trackSid -> attached <audio> element (+ owner identity), so we can retry play() after an
  // unlock tap and re-apply output routing / per-participant volumes live.
  interface Playback {
    el: HTMLAudioElement
    identity: string
    track: RemoteTrack
    /** Whether the element should be muted: they are silenced, or `boost` plays them instead. */
    elMuted: boolean
    boost: Boost | null
  }
  const audioEls = new Map<string, Playback>()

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
    const talk = channelId.value ? conversations.find(channelId.value) : null
    const person = talk?.people.find((p) => p.id === identity)
    if (person) return personName(person)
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
        speaking: isYou
          ? !micMuted.value && !serverMuted.value && (ownVoice.value ?? activeSpeakers.value.has(p.sid))
          : activeSpeakers.value.has(p.sid),
        // Someone muted by a moderator has no mic track at all.
        micMuted: micIsMuted(p) || p.permissions?.canPublish === false,
        moderatorMuted: p.permissions?.canPublish === false,
      }
    })
  })

  const remoteViews = computed(() => participants.value.filter((v) => !v.isYou))

  // ---- audio output routing ----
  const volumeOf = (identity: string): number =>
    deafened.value ? 0 : audio.effectiveVolume(identity) // deafened == silent

  // Above 100 % the booster plays someone and their element is muted; otherwise the element plays them.
  // Never neither: the new path starts before the old one stops.
  const booster = createBooster(applyOutputToAll)

  function applyOutputTo(v: Playback): void {
    const { el } = v
    const volume = volumeOf(v.identity)
    const old = v.boost
    if (volume <= 1 || !booster.canPlayOn(audio.outputDeviceId)) v.boost = null
    else if (old) old.setGain(volume)
    else v.boost = booster.play(v.track.mediaStreamTrack, volume)

    el.volume = Math.min(1, volume)
    v.elMuted = volume === 0 || v.boost !== null
    el.muted = v.elMuted // iPhone browsers are known to ignore `volume`, but not this
    if (old && !v.boost) old.stop()
    if (audio.outputDeviceId && 'setSinkId' in el) {
      const sinkEl = el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }
      void sinkEl.setSinkId(audio.outputDeviceId).catch(() => undefined)
    }
  }

  function applyOutputToAll(): void {
    for (const v of audioEls.values()) applyOutputTo(v)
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

  // ---- join / leave (R3 design v2) ----
  // Each click creates a Session; `current` is the latest one, or null when out. Anything async
  // re-checks `current === s` before writing to the store, so a replaced session can finish or
  // fail at any time without being seen. A replaced session is aborted and closed at once, and
  // the next one connects only after every earlier close finishes or hits CLOSE_LIMIT_MS. Mic
  // start is not part of that wait: an ignored permission prompt must not block joining.
  let current: Session | null = null
  let closing: Promise<unknown> = Promise.resolve()
  // Channels where a close hit the limit: the server may still see our old connection there.
  const unclosedChannels = new Set<string>()

  /** Abort a session: mic off now, room closed in the background (tracked by `closing`). */
  function retire(s: Session): void {
    s.abort.abort()
    void s.mic?.stop()
    s.mic = null
    const closed = Promise.allSettled([s.room?.disconnect(), s.attempt])
    closing = Promise.all([
      closing,
      settlesWithin(closed, CLOSE_LIMIT_MS).then((inTime) => {
        if (!inTime) unclosedChannels.add(s.channelId)
      }),
    ])
  }

  function clearRoomState(): void {
    room.value = null
    waitForAnswer(false)
    decliners.value = []
    serverMuted.value = false
    serverDeafened.value = false
    micBusy.value = false
    soundLocked.value = false
    for (const v of audioEls.values()) {
      v.el.pause() // silent even if the old room is slow to close
      v.boost?.stop()
    }
    audioEls.clear()
    activeSpeakers.value = new Set()
    ownVoice.value = null
    updateAudioState()
  }

  /**
   * End the current session: back to idle, or to the error state when `error` is given. `onPurpose`: the user
   * or a moderator ended it, so a shared Lock In doesn't keep our place.
   */
  function endSession(error?: string, onPurpose = false): void {
    const s = current
    if (!s) return
    lockInGroup.exit(onPurpose)
    const wasInRoom = room.value !== null
    const talk = s.talk && (conversations.find(s.channelId) ?? s.talk) // maybe we were just removed from it
    if (wasInRoom) {
      // Remember where we were so the UI can show a brief "left X" confirmation.
      const ch = guilds.channels.find((c) => c.id === s.channelId)
      if (talk) lastLeft.value = { channelName: callName(talk, auth.user?.id), guildName: '' }
      else if (ch) {
        lastLeft.value = {
          channelName: ch.name,
          guildName: guilds.guilds.find((g) => g.id === ch.guildId)?.name ?? '',
        }
      } else lastLeft.value = null
      chimeLeave()
    }
    current = null
    endedChannel = s.channelId
    endedTalk = talk
    retire(s)
    clearRoomState()
    channelId.value = null
    status.value = error === undefined ? 'idle' : 'error'
    errorMsg.value = error ?? ''
    // §6.3: announce the leave — also when a switch away from a reported channel never landed.
    if (reportedChannel !== null) reportVoiceState()
  }

  /** `joinOnly`, for a conversation: only if a call is on there. Without it, this may start one. */
  async function join(id: string, joinOnly = false): Promise<void> {
    // No-op only when already in — or actively connecting to — this exact channel.
    if (current?.channelId === id) return
    lockInGroup.exit(true) // Lock In belongs to one call
    void unlockAudio() // must run inside the user gesture (click) for the autoplay policy
    if (room.value) chimeLeave() // channel switch
    await startSession(id, joinOnly, false)
  }

  async function startSession(id: string, joinOnly: boolean, isRejoin: boolean): Promise<void> {
    const s: Session = {
      channelId: id,
      talk: conversations.find(id),
      joinOnly,
      abort: new AbortController(),
      room: null,
      attempt: Promise.resolve(),
      mic: null,
      micBusy: false,
      micRestart: false,
      micSentMuted: true,
      micRevoked: false,
      removed: false,
      mayRejoin: false,
      cameFrom: null,
    }
    const old = current
    // Read before clearRoomState() resets it. A channel left before it was fully joined passes on what it was given.
    const here = { muted: serverMuted.value, deaf: serverDeafened.value }
    s.cameFrom = here.muted || here.deaf ? here : (old?.cameFrom ?? null)
    current = s // before closing the old room, so its Disconnected event is already stale
    if (old) retire(old)
    clearRoomState()
    errorMsg.value = ''
    warnMsg.value = ''
    removalReason = null
    lastLeft.value = null
    channelId.value = id
    status.value = 'connecting'

    // Bible §6.3 step 2: leave the current room BEFORE joining a new one.
    await closing
    if (current !== s) return
    s.mayRejoin = unclosedChannels.delete(id) && !isRejoin

    try {
      await connect(s)
    } catch (e) {
      if (current !== s) return
      if (s.removed || removalReason) return thrownOut(joinOnly)
      const ended = joinOnly && e instanceof ApiError && e.status === 409
      endSession(ended ? undefined : errMsg(e))
      if (ended) notices.show(CALL_ENDED)
      return
    }
    const r = s.room
    if (current !== s || !r) return
    if (s.removed) return thrownOut(joinOnly)

    room.value = r
    if (!s.talk) lockInGroup.enter(id) // before any audio plays: we may still be in a group here
    attachRoomHandlers(s, r)
    if (s.talk && !joinOnly && r.remoteParticipants.size === 0) waitForAnswer(true)
    refreshParticipants()
    status.value = 'connected'
    if (!isRejoin) chimeJoin()
    reportVoiceState() // §6.3 step 6: don't wait for the mic prompt to show up in the channel
    s.micRestart = true
    await followPermissions(s, r, s.cameFrom) // the token may already carry a moderator's mute
    await updateMic(s, r)
    if (current !== s) return
    // They may have got used to talking freely while a moderator had them muted. This doesn't say that a
    // moderator unmuted them: it may just be another server.
    if (s.cameFrom && !serverMuted.value && s.mic && !s.micSentMuted) {
      notices.show(`Your microphone is on in this ${s.talk ? 'call' : 'channel'}.`)
      if (audio.connectionSounds) playUnmuteTone()
    }
    s.cameFrom = null
  }

  // ---- moderation (docs/moderation-design.md, slice B) ----

  /**
   * Follow what LiveKit currently lets us do. Does nothing if that hasn't changed.
   * `known`: the restriction in the channel we came from. Meeting the same one again isn't news, and
   * announcing it would hide "a moderator moved you".
   */
  async function followPermissions(s: Session, r: Room, known?: Restriction | null): Promise<void> {
    const allowed = r.localParticipant.permissions
    const muted = allowed?.canPublish === false
    const deaf = allowed?.canSubscribe === false
    const [wasMuted, wasDeaf] = [serverMuted.value, serverDeafened.value]
    if (muted === wasMuted && deaf === wasDeaf) return
    serverMuted.value = muted
    serverDeafened.value = deaf
    if (muted) s.micRevoked = true

    if ((muted && !wasMuted) || (deaf && !wasDeaf)) {
      if (known?.muted !== muted || known?.deaf !== deaf) {
        notices.show(deaf ? 'A moderator deafened you.' : 'A moderator muted you.')
        if (audio.connectionSounds) (deaf ? playDeafenTone : playMuteTone)()
      }
      await updateMic(s, r)
      return
    }
    await updateMic(s, r)
    if (current !== s || serverMuted.value !== muted || serverDeafened.value !== deaf) return
    const lifted = wasDeaf && !deaf ? 'A moderator undeafened you.' : 'A moderator unmuted you.'
    let now = ''
    if (muted) now = " You're still muted by a moderator."
    else if (micMuted.value) now = " You're still muted by your own setting."
    else if (s.mic && !s.micSentMuted) now = ' Your microphone is on.'
    notices.show(lifted + now)
    if (audio.connectionSounds) (wasDeaf && !deaf ? playUndeafenTone : playUnmuteTone)()
  }

  // The API's reason for ending our call comes over the gateway, before or after LiveKit closes the
  // room. Only LiveKit ends the call; the reason just explains it, so a late one can't end a new call.
  let removalReason: string | null = null
  let endedChannel: string | null = null
  let endedTalk: ConversationDto | null = null
  function explainRemoval(reason: string | null): void {
    if (endedTalk) {
      if (reason === 'call_ended') notices.show(CALL_ENDED)
      // Removed from the group, left it, or no server shared any more: the conversation's page says more.
      else if (reason === 'kicked' || reason === null) notices.show(`You're no longer in ${callName(endedTalk, auth.user?.id)}.`)
      return
    }
    if (reason === 'disconnected') notices.show('A moderator disconnected you from voice. You can join again.')
    else if (reason === 'channel_deleted') notices.show('That voice channel was deleted.')
    else if (reason === null) notices.show('You were removed from the voice channel.')
    // 'kicked' and 'left': the guilds store says which server it was.
  }
  /** Removed before we were really in. If nobody has said why yet and we only wanted to join, the call was over. */
  function thrownOut(joinOnly: boolean): void {
    endSession(undefined, true)
    explainRemoval(removalReason ?? (joinOnly ? 'call_ended' : null))
  }
  watch(
    () => guilds.voiceDisconnected,
    (e) => {
      // Sent to every tab; only the one that is, or just was, in that channel has anything to explain.
      if (!e || e.channelId !== (current?.channelId ?? endedChannel)) return
      if (current) removalReason = e.reason
      else explainRemoval(e.reason)
    },
    { flush: 'sync' },
  )

  // Moving is an ordinary switch, so the mute settings carry over and a token is needed as usual.
  watch(
    () => guilds.voiceMoved,
    (e) => {
      if (!e || e.fromChannelId !== current?.channelId) return
      const name = guilds.channels.find((c) => c.id === e.toChannelId)?.name
      void join(e.toChannelId)
      notices.show(`A moderator moved you to ${name ?? 'another channel'}.`)
    },
    { flush: 'sync' },
  )

  /** Connect the session's room within CONNECT_LIMIT_MS. A room that opens too late is closed. */
  async function connect(s: Session): Promise<void> {
    // Identity comes from the token (minted server-side from the authenticated user).
    const joined = joinVoiceChannel(s.channelId, {
      joinOnly: s.joinOnly,
      signal: s.abort.signal,
      onRoom: (r) => {
        s.room = r
        // While connecting, this event is the only thing that gives the reason: connect() just says that it was cancelled.
        r.on(RoomEvent.Disconnected, (reason) => {
          if (reason === DisconnectReason.PARTICIPANT_REMOVED) s.removed = true
        })
      },
    })
    s.attempt = joined.then((r) => {
      s.room = r
      return s.abort.signal.aborted ? r.disconnect() : undefined
    })
    s.attempt.catch(() => undefined) // failures are handled through `joined` below
    if (!(await settlesWithin(joined, CONNECT_LIMIT_MS)))
      throw new Error('Voice connection timed out. Please try again.')
    await joined
  }

  function attachRoomHandlers(s: Session, r: Room): void {
    const ifCurrent = (fn: () => void) => (): void => {
      if (current === s) fn()
    }
    r.on(
      RoomEvent.ParticipantConnected,
      ifCurrent(() => {
        waitForAnswer(false)
        refreshParticipants()
      }),
    )
    // B3: identity is the stable userId — do NOT forget per-participant volume on leave;
    // bible §6.5 persists per-user volumes across sessions.
    r.on(RoomEvent.ParticipantDisconnected, ifCurrent(refreshParticipants))
    r.on(RoomEvent.TrackMuted, ifCurrent(refreshParticipants))
    r.on(RoomEvent.TrackUnmuted, ifCurrent(refreshParticipants))
    r.on(
      RoomEvent.ParticipantPermissionsChanged,
      ifCurrent(() => {
        refreshParticipants()
        void followPermissions(s, r)
      }),
    )
    const playTrack = (
      track: RemoteTrack,
      publication: RemoteTrackPublication,
      p: RemoteParticipant,
    ): void => {
      if (current !== s || track.kind !== Track.Kind.Audio) return // voice-only; video is Phase 3
      if (audioEls.get(publication.trackSid)?.track === track) return // already attached
      const el = track.attach() as HTMLAudioElement
      const v: Playback = { el, identity: p.identity, track, elMuted: false, boost: null }
      audioEls.get(publication.trackSid)?.boost?.stop()
      audioEls.set(publication.trackSid, v)
      applyOutputTo(v)
      // B4: playback actually started — clear the tap-to-enable banner (legacy behaviour).
      el.addEventListener(
        'playing',
        ifCurrent(() => {
          soundLocked.value = false
          updateAudioState()
        }),
      )
      el.addEventListener('pause', ifCurrent(updateAudioState))
      // LiveKit's startAudio() unmutes every element: when an iPhone user returns to the page, and when
      // the SDK starts the mic. Written only when wrong, because writing fires this event again.
      el.addEventListener(
        'volumechange',
        ifCurrent(() => {
          // LiveKit gives a leaver's element to the next person: only its current owner may write, or two never stop.
          if (audioEls.get(publication.trackSid) === v && el.muted !== v.elMuted) el.muted = v.elMuted
        }),
      )
      el.play().catch((e: unknown) => {
        if (current !== s) return
        if (e instanceof DOMException && e.name === 'NotAllowedError') soundLocked.value = true
        updateAudioState()
      })
      updateAudioState()
    }
    r.on(RoomEvent.TrackSubscribed, playTrack)
    // People already talking may have been subscribed before connect() resolved, i.e. before
    // this handler existed. Without this they would stay silent.
    for (const p of r.remoteParticipants.values()) {
      for (const pub of p.trackPublications.values()) if (pub.track) playTrack(pub.track, pub, p)
    }
    r.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      track.detach()
      if (current !== s) return
      audioEls.get(publication.trackSid)?.boost?.stop()
      audioEls.delete(publication.trackSid)
      updateAudioState()
    })
    r.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      if (current === s) activeSpeakers.value = speakerSids(speakers)
    })
    // Bible §11.1: surface LiveKit's automatic reconnection as its own state.
    r.on(
      RoomEvent.Reconnecting,
      ifCurrent(() => {
        status.value = 'reconnecting'
      }),
    )
    r.on(
      RoomEvent.Reconnected,
      ifCurrent(() => {
        status.value = 'connected'
      }),
    )
    // Only server-initiated or network disconnects get past the guard: leave() and a switch
    // replace `current` before closing the room.
    r.on(RoomEvent.Disconnected, (reason) => {
      if (current !== s) return
      if (reason === DisconnectReason.PARTICIPANT_REMOVED) {
        endSession(undefined, true)
        explainRemoval(removalReason)
      } else if (reason !== DisconnectReason.DUPLICATE_IDENTITY) endSession()
      else if (s.mayRejoin) void startSession(s.channelId, s.joinOnly, true)
      // Never rejoin here: two open tabs would keep kicking each other out.
      else endSession(`You joined this ${s.talk ? 'call' : 'voice channel'} from another tab or device.`)
    })
  }

  /**
   * Stop a mic that failed to mute or unmute, and save the user as muted. Someone who clicked
   * mute wants silence and may not look back at the button; stopping capture always works,
   * because it doesn't rely on LiveKit.
   */
  async function dropMic(s: Session): Promise<void> {
    const mic = s.mic
    s.mic = null
    s.micSentMuted = true
    micMuted.value = true
    warnMsg.value = MIC_DROPPED
    await mic?.stop()
  }

  /** Stop the session's mic, if any, and start one with the latest device settings. */
  async function startSessionMic(s: Session, r: Room): Promise<void> {
    const old = s.mic
    s.mic = null
    await old?.stop()
    if (current !== s) return
    const mic = await startMic(r, {
      deviceId: audio.inputDeviceId || undefined,
      gain: audio.inputGain,
      gated: ptt.on !== false,
      noiseSuppression: audio.noiseSuppression,
      audioContext: unlockCtx,
      signal: s.abort.signal,
    })
    if (current !== s) {
      void mic?.stop()
      return
    }
    s.mic = mic
    if (s.micRevoked) return // muted by a moderator meanwhile; updateMic cleans up
    // startMic publishes muted. With no mic there is nothing to apply until the next click.
    s.micSentMuted = mic ? true : micMuted.value
    // The slider may have moved while the prompt was open.
    if (mic?.setGain(audio.inputGain) === false) s.micRestart = true
    if (mic?.talk(untilKey()) === false) s.micRestart = true // push-to-talk was turned on meanwhile
    // Distinguish "browser won't give us a mic on this origin" (plain http from a
    // non-localhost origin is not a secure context — getUserMedia doesn't exist there)
    // from a genuine permission/device problem, so the banner tells the truth.
    warnMsg.value = mic
      ? ''
      : window.isSecureContext
        ? MIC_FAILED
        : 'Mist needs a secure connection for the microphone — browsers block mic capture on plain http from other devices. Open the https:// address instead.'
  }

  /**
   * Bring the session's mic in line with the settings. This is the only code that starts, mutes
   * or unmutes a mic. A room has one mic slot, so runs never overlap: a call during a run
   * returns at once and the running loop picks the change up, so the latest click wins.
   */
  async function updateMic(s: Session, r: Room): Promise<void> {
    if (s.micBusy) return
    s.micBusy = true
    if (current === s) micBusy.value = true
    try {
      while (current === s) {
        if (s.micRevoked) {
          s.micRevoked = false
          s.micSentMuted = true
          const dead = s.mic
          s.mic = null
          await dead?.stop()
          // An unmute that was under way may have made the SDK open a mic of its own.
          const stray = r.localParticipant.getTrackPublication(Track.Source.Microphone)?.track
          if (stray) await r.localParticipant.unpublishTrack(stray, true).catch(() => undefined)
          continue
        }
        // Wait for the moderator; followPermissions calls again when it is lifted.
        if (serverMuted.value) return
        const mute = micMuted.value
        if (s.micRestart || (!mute && s.micSentMuted && !s.mic)) {
          // Unmuting with no mic (it failed or was dropped) starts one we own.
          s.micRestart = false
          await startSessionMic(s, r)
          continue
        }
        if (mute === s.micSentMuted) return
        try {
          await r.localParticipant.setMicrophoneEnabled(!mute)
          s.micSentMuted = mute
        } catch {
          if (current !== s) return
          if (s.micRevoked) continue // not a failure: a moderator's mute got there first
          await dropMic(s)
          if (current === s) reportVoiceState()
        }
      }
    } finally {
      s.micBusy = false
      if (current === s) micBusy.value = false
    }
  }

  function restartMic(s: Session, r: Room): Promise<void> {
    s.micRestart = true
    return updateMic(s, r)
  }

  function leave(): void {
    endSession(undefined, true)
  }

  // ---- §6.3 step 6: gateway voice-state reporting ----
  // Join/leave/mute/deafen changes are pushed over the gateway; the 30 s heartbeat re-sends the
  // current state (the server treats an identical payload as a TTL refresh — no broadcast). A
  // closed tab stops heart-beating and the Redis TTL reaps the ghost (§6.3).
  let reportedChannel: string | null = null
  function reportVoiceState(): void {
    reportedChannel = channelId.value
    const p = gateway.voiceStateUpdate(channelId.value, micMuted.value, deafened.value, false, false)
    p?.catch(() => undefined) // gateway down must not break voice
  }

  let voiceHeartbeat: ReturnType<typeof setInterval> | null = null
  watch(inRoom, (inside) => {
    if (voiceHeartbeat) {
      clearInterval(voiceHeartbeat)
      voiceHeartbeat = null
    }
    if (inside) {
      voiceHeartbeat = setInterval(() => {
        if (room.value) reportVoiceState() // still connecting: nothing to refresh yet
      }, 30_000)
    }
  })

  // Our own ring, ten times a second. It stays on briefly between words, but not once nothing is sent at all.
  let ownMeter: ReturnType<typeof setInterval> | null = null
  let lastHeard = 0
  watch(inRoom, (inside) => {
    if (ownMeter) clearInterval(ownMeter)
    ownMeter = inside ? setInterval(measureOwnVoice, 100) : null
  })
  function measureOwnVoice(): void {
    const mic = current?.mic
    const level = mic ? mic.level() : 0
    if (level !== null && level >= OWN_VOICE_RMS) lastHeard = Date.now()
    ownVoice.value = level === null ? null : level > 0 && Date.now() - lastHeard < 300
  }

  // ---- mute / deafen buttons (bible §6.4) ----
  // Both work at any time. Outside a call, or while still connecting, they just change the
  // setting; the mic and audio elements pick it up when they start. A moderator's mute or deafen
  // locks the button.
  async function toggleMic(): Promise<void> {
    if (!serverMuted.value) await setMuted(!micMuted.value)
  }

  /** Says what it should be, not "switch", so that an old menu can never open the mic by mistake. */
  async function setMuted(muted: boolean): Promise<void> {
    if (micMuted.value === muted) return
    if (serverMuted.value) {
      if (!muted) return
      micMuted.value = true // silent already, and stays so when the moderator lifts it
      if (room.value) reportVoiceState()
      return
    }
    micMuted.value = muted
    if (!muted && deafened.value) {
      deafened.value = false // nobody should talk into a room they can't hear
      applyOutputToAll()
    }
    await applyToCall(muted ? playMuteTone : playUnmuteTone)
  }

  async function toggleDeafen(): Promise<void> {
    if (serverDeafened.value) return
    deafened.value = !deafened.value
    if (deafened.value) micMuted.value = true
    applyOutputToAll()
    await applyToCall(deafened.value ? playDeafenTone : playUndeafenTone)
  }

  /** Apply the settings to the current call, if any; cue and announce them once they stick. */
  async function applyToCall(cue: () => void): Promise<void> {
    const s = current
    const r = room.value
    if (!s || !r) return
    const muted = micMuted.value
    const update = updateMic(s, r)
    // Don't hold the cue back for a permission prompt when unmuting has to start a new mic.
    if (muted || s.mic) await update
    // Left meanwhile, or the change failed (updateMic has corrected and reported it).
    if (current !== s || micMuted.value !== muted) return
    if (audio.connectionSounds) cue()
    reportVoiceState() // §6.3 step 6
  }

  // ---- live audio controls (react to the audio store) ----
  // Input gain: live on the gain pipeline. Moving away from normal level during a call rebuilds
  // the mic once, because the SDK pipeline has no gain node; after that the slider is live.
  watch(
    () => audio.inputGain,
    (g) => {
      if (current && room.value && current.mic?.setGain(g) === false) void restartMic(current, room.value)
    },
  )

  // Push-to-talk (Windows app): between presses the mic stays connected but silent. It only closes the
  // gate behind the mute; it never unmutes.
  const untilKey = (): number => (ptt.on === false ? Infinity : 0)
  ptt.onTalk((s) => void current?.mic?.talk(s))
  watch(
    () => ptt.on,
    () => {
      if (current && room.value && current.mic?.talk(untilKey()) === false) void restartMic(current, room.value)
    },
    { flush: 'sync' },
  )
  watch(inRoom, (inside) => ptt.call(inside), { immediate: true, flush: 'sync' })
  ptt.onMenu({ mute: (on) => void setMuted(on), leave })
  watch(
    () => (inRoom.value ? micMuted.value || serverMuted.value : null),
    (muted) => {
      if (muted !== null) ptt.muted(muted)
    },
    { flush: 'sync' },
  )

  // Chime volume applies live - its own track, independent of voice/master volume.
  watch(() => audio.soundsVolume, (v) => setToneVolume(v))

  // Input device OR noise-suppression change mid-session: rebuild the capture pipeline,
  // preserving mute state (updateMic serializes rapid changes and uses the latest settings).
  // DECISION (D2, docs/voice-wiring-plan.md §1): pass the unlocked AudioContext so live input
  // gain survives the device change; mic.ts never closes a caller-provided context.
  // Runtime verification: plan R6 (A/B on mobile). Before the room is up there is nothing to
  // rebuild: the first start reads the settings itself.
  watch(
    () => [audio.inputDeviceId, audio.noiseSuppression],
    () => {
      if (current && room.value) void restartMic(current, room.value)
    },
  )

  // Output routing + master / per-participant / Lock In volumes apply live to attached elements.
  watch(
    [
      () => audio.outputDeviceId,
      () => audio.masterVolume,
      () => audio.participantVolumes,
      () => audio.participantMutes,
      () => [lockIn.on, lockIn.picks, lockIn.bars],
    ],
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
    unanswered,
    declined,
    micMuted,
    deafened,
    serverMuted,
    serverDeafened,
    micLock,
    micStarting,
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
  }
})