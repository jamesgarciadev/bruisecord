<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { RoomEvent, Track, attachToElement } from 'livekit-client'
import type { LocalParticipant, RemoteParticipant } from 'livekit-client'
import { joinRoom, publishLocalTracks } from '@/lib/livekit'
import { createRoom, deleteRoom, fetchRooms } from '@/lib/rooms'
import type { Room } from '@/lib/rooms'

type AnyParticipant = LocalParticipant | RemoteParticipant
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
const currentRoomName = ref('')
const participants = ref<AnyParticipant[]>([])

let room: AnyRoom | null = null
const videoEls = new Map<string, HTMLVideoElement>()

const inRoom = computed(() => status.value === 'connecting' || status.value === 'connected')
const remoteParticipants = computed(() =>
  participants.value.filter((p) => p !== room?.localParticipant),
)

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
  const target = (name ?? manualRoom.value).trim() || 'test'
  errorMsg.value = ''
  warnMsg.value = ''
  micMuted.value = false
  currentRoomName.value = target
  status.value = 'connecting'
  try {
    const identity = displayName.value.trim() || `user-${Math.floor(Math.random() * 1000)}`
    room = await joinRoom({ room: target, identity })
    const r = room
    r.on(RoomEvent.ParticipantConnected, refreshParticipants)
    r.on(RoomEvent.ParticipantDisconnected, (p) => {
      videoEls.delete(p.identity)
      refreshParticipants()
    })
    r.on(RoomEvent.TrackSubscribed, (track, _publication, p) => {
      if (track.kind === Track.Kind.Video && track.source === Track.Source.Camera) attachCameraTrack(p)
    })
    r.on(RoomEvent.Disconnected, () => {
      for (const pub of r.localParticipant.getTrackPublications()) {
        const t = pub.track?.mediaStreamTrack
        if (t) t.stop()
      }
      status.value = 'idle'
      participants.value = []
      videoEls.clear()
      room = null
      void loadRooms()
    })
    refreshParticipants()
    status.value = 'connected'
    await nextTick()
    for (const p of r.remoteParticipants.values()) attachCameraTrack(p)
    try {
      const pub = await publishLocalTracks(r)
      if (!pub.audio && !pub.video) warnMsg.value = 'Mic and camera unavailable — you are in the room but publishing nothing.'
      else if (!pub.video) warnMsg.value = 'Camera not available — audio only.'
    } catch {
      warnMsg.value = 'Mic/camera permission denied — you are in the room but publishing nothing.'
    }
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

function leave() {
  void room?.disconnect()
}

onBeforeUnmount(() => {
  void room?.disconnect()
})
</script>

<template>
  <main class="room">
    <h1>bruisecord</h1>
    <p class="sub">Self-hosted voice rooms &mdash; LiveKit smoke test</p>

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
          <button @click="leave">Leave</button>
        </div>
      </div>
      <p v-if="warnMsg" class="warn">{{ warnMsg }}</p>
      <ul class="participants">
        <li v-for="p in participants" :key="p.sid">
          {{ p.name || p.identity }}<span v-if="p === room?.localParticipant"> (you)</span>
        </li>
      </ul>
      <div v-if="remoteParticipants.length" class="tiles">
        <figure v-for="p in remoteParticipants" :key="p.sid">
          <video autoplay playsinline muted :ref="(el) => setVideoEl(p.identity, el)" />
          <figcaption>{{ p.name || p.identity }}</figcaption>
        </figure>
      </div>
    </section>

    <p class="hint">
      Smoke test: open this page in a second browser and join the same room &mdash; names should appear within a
      second, audio flows both ways, video tiles show if camera is allowed. Mute here and check it stops on the
      other side.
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

.participants {
  list-style: none;
  padding: 0;
  margin: 0 0 1.5rem;
}

.participants li {
  padding: 0.35rem 0;
  border-bottom: 1px solid #21262d;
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
