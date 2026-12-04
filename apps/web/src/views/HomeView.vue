<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { RoomEvent, Track, attachToElement } from 'livekit-client'
import type { LocalParticipant, RemoteParticipant } from 'livekit-client'
import { joinRoom, setCamera } from '@/lib/livekit'
import { startMic, stopMic } from '@/lib/mic'
import type { MicHandle } from '@/lib/mic'
import {
  audioSettings,
  effectiveVolume,
  forgetParticipantVolume,
  participantVolume,
  setParticipantVolume,
} from '@/lib/audioSettings'
import AudioSettingsPanel from '@/components/AudioSettingsPanel.vue'
import { micIsMuted, speakerSids } from '@/lib/participants'
import type { ParticipantView } from '@/lib/participants'

type AnyParticipant = LocalParticipant | RemoteParticipant
import { createRoom, deleteRoom, fetchRooms } from '@/lib/rooms'
import type { Room } from '@/lib/rooms'

type AnyRoom = Awaited<ReturnType<typeof joinRoom>>

// ---------- lobby state ----------
const rooms = ref<Room[]>([])
const roomsError = ref('')
const displayName = ref('')
const newRoomName = ref('')
const newRoomPrivate = ref(false)
const createBusy = ref(false)
const createError = ref('')
const justCreated = ref<Room | null>(null)
const manualRoom = ref('test')

// ---------- in-room state ----------
const status = ref<'idle' | 'connecting' | 'connected' | 'error'>('idle')
const errorMsg = ref('')
const warnMsg = ref('')
const micMuted = ref(false)
// Camera is OFF by default — the user opts in per session via the "Turn camera on" button.
const cameraOn = ref(false)
// True when the browser's autoplay policy blocked remote audio (common on fresh mobile
// sessions). The banner offers a tap-to-unlock; play() inside that gesture always succeeds.
const soundLocked = ref(false)
// Live diagnostic: how many attached remote <audio> elements are actually playing, so a
// silent-phone issue can be read off-screen without devtools.
const audioState = ref('no remote audio yet')
function updateAudioState() {
  const els = [...audioEls.values()]
  if (els.length === 0) {
    audioState.value = 'no remote audio yet'
    return
  }
  const playing = els.filter((v) => !v.el.paused).length
  audioState.value = `${playing}/${els.length} remote audio track(s) playing`
}
const currentRoomName = ref('')
const participants = ref<AnyParticipant[]>([])
// Speaking highlight (server-side voice activity) + mic-mute icon state.
const activeSpeakers = ref<Set<string>>(new Set()) // sids currently transmitting audio
const trackVersion = ref(0) // bumped on TrackMuted/TrackUnmuted so mute icons re-render

// Single reactive source for the participant board and video tiles. Re-evaluates when the
// participant list, the active-speaker set, or trackVersion (mute/unmute) changes.
const participantViews = computed(() => {
  void trackVersion.value
  return participants.value.map((p): ParticipantView => ({
    sid: p.sid,
    identity: p.identity,
    name: p.name ?? p.identity,
    isYou: p === room?.localParticipant,
    speaking: activeSpeakers.value.has(p.sid),
    micMuted: micIsMuted(p),
  }))
})

const remoteViews = computed(() => participantViews.value.filter((v) => !v.isYou))

let room: AnyRoom | null = null
const videoEls = new Map<string, HTMLVideoElement>()
// trackSid -> attached <audio> element (+ owner identity), so we can retry play() after
// an unlock tap and re-apply output routing / per-participant volumes live.
const audioEls = new Map<string, { el: HTMLAudioElement; identity: string }>()

// Unlock the page's audio policy during a user gesture (Join click / Enter). If it works,
// later programmatic play() calls go through; if not, soundLocked + the banner is the fallback.
let unlockCtx: AudioContext | null = null
async function unlockAudio(): Promise<void> {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    unlockCtx ??= new Ctx()
    await unlockCtx.resume()
  } catch {
    /* non-fatal — the tap-to-enable banner covers it */
  }
}

async function enableSound() {
  await unlockAudio()
  for (const v of audioEls.values()) {
    void v.el.play().catch(() => undefined)
  }
  soundLocked.value = false
}

// ---------- audio settings: live application ----------
let micHandle: MicHandle | null = null
const showAudioSettings = ref(false)

function applyOutputTo(el: HTMLAudioElement, identity: string): void {
  el.volume = effectiveVolume(identity)
  if (audioSettings.outputDeviceId && 'setSinkId' in el) {
    const sinkEl = el as HTMLAudioElement & { setSinkId(id: string): Promise<void> }
    void sinkEl.setSinkId(audioSettings.outputDeviceId).catch(() => undefined)
  }
}

function applyOutputToAll(): void {
  for (const v of audioEls.values()) applyOutputTo(v.el, v.identity)
}

// Input gain: live on the custom pipeline (no republish needed); no-op on the SDK path.
watch(
  () => audioSettings.inputGain,
  (g) => micHandle?.setGain(g),
)

// Input device change mid-session: rebuild the mic pipeline, preserving mute state.
watch(
  () => audioSettings.inputDeviceId,
  async () => {
    const r = room
    if (!r || !inRoom.value) return
    const keepMuted = micMuted.value
    await stopMic()
    micHandle = null
    micHandle = await startMic(r, {
      deviceId: audioSettings.inputDeviceId || undefined,
      gain: audioSettings.inputGain,
    })
    if (keepMuted && r.localParticipant) {
      await r.localParticipant.setMicrophoneEnabled(false).catch(() => undefined)
    }
  },
)

// Output routing + master / per-participant volumes apply live to attached elements.
watch(
  [() => audioSettings.outputDeviceId, () => audioSettings.masterVolume, () => audioSettings.participantVolumes],
  () => applyOutputToAll(),
  { deep: true },
)

function participantVolPct(identity: string): number {
  return Math.round(participantVolume(identity) * 100)
}

function setParticipantVol(identity: string, e: Event): void {
  setParticipantVolume(identity, Number((e.target as HTMLInputElement).value) / 100)
}

const inRoom = computed(() => status.value === 'connecting' || status.value === 'connected')

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function loadRooms() {
  roomsError.value = ''
  try {
    rooms.value = await fetchRooms()
  } catch (e) {
    roomsError.value = `Could not load rooms: ${errMsg(e)}`
  }
}
void loadRooms()

async function handleCreate() {
  createError.value = ''
  justCreated.value = null
  const name = newRoomName.value.trim()
  if (!name || createBusy.value) return
  createBusy.value = true
  try {
    justCreated.value = await createRoom(name, newRoomPrivate.value)
    newRoomName.value = ''
    await loadRooms()
  } catch (e) {
    createError.value = errMsg(e)
  } finally {
    createBusy.value = false
  }
}

async function handleDelete(r: Room) {
  try {
    await deleteRoom(r.name)
    if (justCreated.value?.name === r.name) justCreated.value = null
    await loadRooms()
  } catch {
    /* non-fatal */
  }
}

// ---------- in-room plumbing ----------
function setVideoEl(participantIdentity: string, el: unknown) {
  if (el instanceof HTMLVideoElement) videoEls.set(participantIdentity, el)
  else videoEls.delete(participantIdentity)
}

function refreshParticipants() {
  if (!room) return
  participants.value = [room.localParticipant, ...room.remoteParticipants.values()]
}

function attachCameraTrack(participant: AnyParticipant) {
  const track = participant.getTrackPublication(Track.Source.Camera)?.track
  const el = videoEls.get(participant.identity)
  if (track && el) attachToElement(track.mediaStreamTrack, el)
}

async function join(name?: string) {
  // Called from a user gesture — unlock audio policy NOW while transient activation is valid.
  void unlockAudio()
  const target = (name ?? manualRoom.value).trim() || 'test'
  errorMsg.value = ''
  warnMsg.value = ''
  micMuted.value = false
  cameraOn.value = false
  soundLocked.value = false
  audioEls.clear()
  updateAudioState()
  currentRoomName.value = target
  status.value = 'connecting'
  try {
    const identity = displayName.value.trim() || `user-${Math.floor(Math.random() * 1000)}`
    room = await joinRoom({ room: target, identity })
    const r = room
    r.on(RoomEvent.ParticipantConnected, refreshParticipants)
    r.on(RoomEvent.ParticipantDisconnected, (p) => {
      videoEls.delete(p.identity)
      forgetParticipantVolume(p.identity)
      refreshParticipants()
    })
    r.on(RoomEvent.TrackSubscribed, (track, publication, p) => {
      if (track.kind === Track.Kind.Video && track.source === Track.Source.Camera) attachCameraTrack(p)
      else if (track.kind === Track.Kind.Audio) {
        // v2 does NOT auto-play remote audio — attach() creates an <audio> element. Play it
        // explicitly: on fresh mobile sessions the autoplay policy rejects play(), in which
        // case we surface a tap-to-enable banner instead of failing silently.
        const el = track.attach() as HTMLAudioElement
        audioEls.set(publication.trackSid, { el, identity: p.identity })
        applyOutputTo(el, p.identity)
        el.addEventListener('playing', () => {
          soundLocked.value = false
          updateAudioState()
        })
        el.addEventListener('pause', () => updateAudioState())
        void el.play().catch((e: unknown) => {
          if (e instanceof DOMException && e.name === 'NotAllowedError') soundLocked.value = true
          updateAudioState()
        })
        updateAudioState()
      }
    })
    r.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
      audioEls.delete(publication.trackSid)
      track.detach() // recycles the SDK-created element when a participant leaves or unshares
      updateAudioState()
    })
    // Server-side voice activity -> green highlight on whoever is talking.
    r.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      activeSpeakers.value = speakerSids(speakers)
    })
    // publication.isMuted is not reactive by itself — bump a version to re-render the icons.
    r.on(RoomEvent.TrackMuted, () => {
      trackVersion.value++
    })
    r.on(RoomEvent.TrackUnmuted, () => {
      trackVersion.value++
    })
    r.on(RoomEvent.Disconnected, () => {
      for (const pub of r.localParticipant.getTrackPublications()) {
        const t = pub.track?.mediaStreamTrack
        if (t) t.stop()
      }
      void stopMic()
      micHandle = null
      status.value = 'idle'
      participants.value = []
      activeSpeakers.value = new Set()
      videoEls.clear()
      audioEls.clear()
      updateAudioState()
      room = null
      void loadRooms()
    })
    refreshParticipants()
    status.value = 'connected'
    await nextTick()
    for (const p of r.remoteParticipants.values()) attachCameraTrack(p)
    // Mic on, camera OFF by default (user opts in via "Turn camera on").
    // The mic goes through the settings-driven pipeline: pinned input device + optional gain.
    // Pass the gesture-unlocked context so the gain pipeline can run on mobile; mic.ts
    // falls back to SDK capture if it is not 'running' there.
    const handle = await startMic(r, {
      deviceId: audioSettings.inputDeviceId || undefined,
      gain: audioSettings.inputGain,
      audioContext: unlockCtx,
    })
    if (!handle) warnMsg.value = 'Mic unavailable or permission denied — you are in the room but publishing no audio.'
    else micHandle = handle
  } catch (e) {
    status.value = 'error'
    errorMsg.value = errMsg(e)
    void room?.disconnect().catch(() => undefined)
    room = null
  }
}

async function toggleMic() {
  const lp = room?.localParticipant
  if (!lp) return
  micMuted.value = !micMuted.value
  try {
    await lp.setMicrophoneEnabled(!micMuted.value)
  } catch {
    micMuted.value = !micMuted.value
  }
}

async function toggleCamera() {
  const r = room
  if (!r) return
  const next = !cameraOn.value
  try {
    await setCamera(r, next)
    cameraOn.value = next
  } catch (e) {
    console.warn('toggle camera failed:', e)
  }
}

function leave() {
  void room?.disconnect()
}

onBeforeUnmount(() => {
  void stopMic()
  void room?.disconnect()
})
</script>

<template>
  <main class="room">
    <h1>bruisecord</h1>
    <p class="sub">Self-hosted voice rooms &mdash; LiveKit smoke test</p>
    <p class="mic-link"><a href="/mic-test">&#127908; Mic diagnostic (input device tester)</a></p>
    <p class="mic-link"><a href="/settings">&#9881;&#65039; Audio settings (devices &amp; volumes)</a></p>

    <!-- ============ LOBBY ============ -->
    <template v-if="!inRoom">
      <section class="card">
        <h2>Your display name</h2>
        <input v-model.trim="displayName" placeholder="e.g. alice (optional)" maxlength="32" />
      </section>

      <section class="card">
        <h2>Create a room</h2>
        <div class="row">
          <input
            v-model.trim="newRoomName"
            placeholder="room name"
            required
            maxlength="64"
            @keyup.enter="handleCreate"
          />
          <button :disabled="createBusy || !newRoomName.trim()">
            {{ createBusy ? 'Creating&hellip;' : 'Create' }}
          </button>
        </div>
        <label class="toggle">
          <input type="checkbox" v-model="newRoomPrivate" />
          Private &mdash; hidden from the room list, joinable by exact name only
        </label>
        <p v-if="createError" class="error">{{ createError }}</p>
        <div v-if="justCreated" class="banner">
          <span>
            Room <strong>{{ justCreated.name }}</strong> created{{
              justCreated.isPrivate ? ' (private &mdash; not in the list below)' : ''
            }}.
          </span>
          <button @click="join(justCreated!.name)">Join now</button>
        </div>
      </section>

      <section class="card">
        <h2>Available rooms</h2>
        <p v-if="roomsError" class="error">{{ roomsError }}</p>
        <template v-else>
          <ul class="room-list">
            <li v-for="r in rooms" :key="r.name">
              <span class="room-name">{{ r.name }}</span>
              <button @click="join(r.name)">Join</button>
              <button
                class="ghost danger"
                title="Remove from registry (does not kick out live participants)"
                @click="handleDelete(r)"
              >
                &times;
              </button>
            </li>
          </ul>
          <p v-if="rooms.length === 0" class="empty">No public rooms yet &mdash; create one above.</p>
        </template>
      </section>

      <section class="card">
        <h2>Join by exact name</h2>
        <div class="row">
          <input
            v-model.trim="manualRoom"
            placeholder="room name (e.g. a private room)"
            maxlength="64"
            @keyup.enter="join()"
          />
          <button :disabled="!manualRoom.trim()">Join</button>
        </div>
      </section>

      <p v-if="status === 'error'" class="error">{{ errorMsg }}</p>
    </template>

    <!-- ============ IN ROOM ============ -->
    <section v-else class="in-room">
      <div class="room-head">
        <span>In room <strong>{{ currentRoomName }}</strong></span>
        <div class="head-actions">
          <button :class="{ muted: micMuted }" @click="toggleMic">
            {{ micMuted ? 'Unmute mic' : 'Mute mic' }}
          </button>
          <button :class="{ on: cameraOn }" @click="toggleCamera">
            {{ cameraOn ? 'Turn camera off' : 'Turn camera on' }}
          </button>
          <button class="ghost" :class="{ on: showAudioSettings }" @click="showAudioSettings = !showAudioSettings">&#9881; Audio settings</button>
          <button @click="leave">Leave</button>
        </div>
      </div>
      <p v-if="warnMsg" class="warn">{{ warnMsg }}</p>
      <div v-if="soundLocked" class="banner sound-lock">
        <span>&#128263; Your browser blocked the room audio (autoplay policy).</span>
        <button @click="enableSound">Tap to enable sound</button>
      </div>
      <p class="audio-state">{{ audioState }}</p>
      <div v-if="showAudioSettings" class="audio-settings-wrap">
        <AudioSettingsPanel />
      </div>
      <ul class="participants">
        <li v-for="v in participantViews" :key="v.sid" :class="{ speaking: v.speaking }">
          {{ v.name }}<span v-if="v.isYou"> (you)</span>
          <input
            v-if="!v.isYou"
            class="pvol"
            type="range"
            min="0"
            max="100"
            step="5"
            :value="participantVolPct(v.identity)"
            @input="setParticipantVol(v.identity, $event)"
            :title="'volume for ' + v.name"
          />
          <svg
            v-if="v.micMuted"
            class="mic-off"
            viewBox="0 0 24 24"
            width="13"
            height="13"
            role="img"
            aria-label="microphone muted"
          >
            <path
              fill="currentColor"
              d="M19 11h-1.7c0 .74-.16 1.43-.43 2.05l1.43 1.43C18.66 13.4 19 12.23 19 11zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.51-1.42.93-2.25 1.18v1.76c1.38-.28 2.63-.95 3.65-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"
            />
          </svg>
        </li>
      </ul>
      <div v-if="remoteViews.length" class="tiles">
        <figure v-for="v in remoteViews" :key="v.sid" :class="{ speaking: v.speaking }">
          <video autoplay playsinline muted :ref="(el) => setVideoEl(v.identity, el)" />
          <figcaption>{{ v.name }}</figcaption>
        </figure>
      </div>
    </section>

    <p class="hint">
      Smoke test: open this page in a second browser and join the same room &mdash; names should appear within a
      second, audio flows both ways, video tiles show if camera is allowed. A green border marks whoever is talking
      (server-side voice activity); the mic icon means that person's microphone is muted.
    </p>
  </main>
</template>

<style scoped>
.room {
  max-width: 640px;
  margin: 3rem auto;
  padding: 0 1rem;
}

h1 {
  font-size: 2rem;
  letter-spacing: -0.02em;
}

.sub {
  color: var(--color-text-weak, #8b949e);
  margin-top: 0.25rem;
}

.card {
  border: 1px solid #30363d;
  background: rgba(22, 27, 34, 0.6);
  border-radius: 10px;
  padding: 1rem 1.2rem;
  margin-bottom: 1rem;
}

.card h2 {
  font-size: 1rem;
  margin: 0 0 0.75rem;
}

.card input[type='text'],
.card input:not([type]) {
  display: block;
  width: 100%;
  box-sizing: border-box;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  border: 1px solid #30363d;
  background: #0d1117;
  color: inherit;
  font-size: 1rem;
}

.row {
  display: flex;
  gap: 0.5rem;
}

.row input {
  flex: 1;
}

button {
  padding: 0.55rem 1.2rem;
  border-radius: 8px;
  border: 1px solid #238636;
  background: #238636;
  color: #fff;
  font-size: 0.95rem;
  cursor: pointer;
}

button:hover {
  filter: brightness(1.1);
}

button:disabled {
  opacity: 0.6;
  cursor: wait;
}

button.ghost {
  background: transparent;
  border-color: #30363d;
  color: var(--color-text-weak, #8b949e);
  padding: 0.3rem 0.6rem;
}

button.ghost.danger:hover {
  border-color: #f85149;
  color: #f85149;
  filter: none;
}

.toggle {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  margin-top: 0.75rem;
  font-size: 0.9rem;
  color: var(--color-text-weak, #8b949e);
}

.banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 1rem;
  margin-top: 0.75rem;
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
  background: rgba(35, 134, 54, 0.12);
  border: 1px solid rgba(35, 134, 54, 0.4);
}

.room-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.room-list li {
  display: flex;
  align-items: center;
  gap: 0.75rem;
  padding: 0.45rem 0;
  border-bottom: 1px solid #21262d;
}

.room-name {
  flex: 1;
  font-weight: 600;
}

.empty {
  color: var(--color-text-weak, #8b949e);
  font-size: 0.9rem;
}

.error {
  color: #f85149;
  background: rgba(248, 81, 73, 0.1);
  border: 1px solid rgba(248, 81, 73, 0.4);
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
}

.warn {
  color: #d29922;
  background: rgba(210, 153, 34, 0.1);
  border: 1px solid rgba(210, 153, 34, 0.4);
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
}

.room-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 1rem;
}

.head-actions {
  display: flex;
  gap: 0.5rem;
}

button.muted {
  border-color: #d29922;
  background: rgba(210, 153, 34, 0.15);
}

/* camera is ON — filled like the primary button */
.head-actions button.on {
  border-color: #238636;
  background: #238636;
}

.sound-lock {
  margin-top: 0.75rem;
}

.audio-state {
  font-size: 0.8rem;
  color: var(--color-text-weak, #8b949e);
  margin-top: 0.5rem;
}

.participants {
  list-style: none;
  padding: 0;
  margin: 0 0 1.5rem;
}

.participants li {
  padding: 0.35rem 0;
  border-bottom: 1px solid #21262d;
  transition: background 0.15s ease, box-shadow 0.15s ease;
}

/* green highlight on whoever is talking (inset shadow = no layout shift) */
.participants li.speaking {
  background: rgba(63, 185, 80, 0.1);
  border-radius: 6px;
  box-shadow: inset 0 0 0 2px #3fb950;
}

.participants li {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}

.pvol {
  width: 72px;
  margin-left: auto;
  accent-color: #2d6cdf;
}

.audio-settings-wrap {
  margin-bottom: 1rem;
}

.mic-off {
  color: #f85149;
  margin-left: 0.4rem;
  vertical-align: -2px;
}

.tiles {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 1rem;
}

.tiles figure {
  margin: 0;
}

.tiles video {
  width: 100%;
  aspect-ratio: 16 / 9;
  background: #0d1117;
  border-radius: 8px;
  object-fit: cover;
  transition: box-shadow 0.15s ease;
}

.tiles figure.speaking video {
  box-shadow: inset 0 0 0 3px #3fb950;
}

.tiles figcaption {
  text-align: center;
  padding-top: 0.4rem;
  color: var(--color-text-weak, #8b949e);
  font-size: 0.9rem;
}

.hint {
  margin-top: 2rem;
  font-size: 0.85rem;
  color: var(--color-text-weak, #8b949e);
}
</style>
