<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { RoomEvent, Track, attachToElement } from 'livekit-client'
import type { LocalParticipant, RemoteParticipant } from 'livekit-client'
import { joinRoom } from '@/lib/livekit'

type AnyParticipant = LocalParticipant | RemoteParticipant

const roomName = ref('test')
const identity = ref(`user-${Math.floor(Math.random() * 1000)}`)
const status = ref<'idle' | 'connecting' | 'connected' | 'error'>('idle')
const errorMsg = ref('')
const participants = ref<AnyParticipant[]>([])

type AnyRoom = Awaited<ReturnType<typeof joinRoom>>

let room: AnyRoom | null = null

const videoEls = new Map<string, HTMLVideoElement>()

const remoteParticipants = computed(() =>
  participants.value.filter((p) => p !== room?.localParticipant),
)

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

async function join() {
  errorMsg.value = ''
  status.value = 'connecting'
  try {
    room = await joinRoom({ room: roomName.value.trim(), identity: identity.value.trim() })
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
      status.value = 'idle'
      participants.value = []
      videoEls.clear()
      room = null
    })
    refreshParticipants()
    status.value = 'connected'
    await nextTick()
    for (const p of r.remoteParticipants.values()) attachCameraTrack(p)
  } catch (e) {
    status.value = 'error'
    errorMsg.value = e instanceof Error ? e.message : String(e)
    void room?.disconnect().catch(() => undefined)
    room = null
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

    <form v-if="status !== 'connected'" class="join-form" @submit.prevent="join">
      <label>Room name
        <input v-model.trim="roomName" required />
      </label>
      <label>Your display name
        <input v-model.trim="identity" required maxlength="32" />
      </label>
      <button type="submit" :disabled="status === 'connecting'">
        {{ status === 'connecting' ? 'Joining&hellip;' : 'Join room' }}
      </button>
    </form>

    <p v-if="status === 'error'" class="error">{{ errorMsg }}</p>

    <section v-if="status === 'connected'" class="in-room">
      <div class="room-head">
        <span>In room <strong>{{ roomName }}</strong></span>
        <button @click="leave">Leave</button>
      </div>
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
      Smoke test: open this page in a second tab and join the same room &mdash; you should see each
      other&rsquo;s names appear, hear audio, and (if camera is allowed) video.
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

.join-form label {
  display: block;
  margin-bottom: 1rem;
  font-weight: 600;
}

.join-form input {
  display: block;
  width: 100%;
  box-sizing: border-box;
  margin-top: 0.35rem;
  padding: 0.55rem 0.7rem;
  border-radius: 8px;
  border: 1px solid #30363d;
  background: #0d1117;
  color: inherit;
  font-size: 1rem;
}

.join-form button,
.room-head button {
  padding: 0.55rem 1.4rem;
  border-radius: 8px;
  border: 1px solid #238636;
  background: #238636;
  color: #fff;
  font-size: 1rem;
  cursor: pointer;
}

.join-form button:hover,
.room-head button:hover {
  filter: brightness(1.1);
}

.join-form button:disabled {
  opacity: 0.6;
  cursor: wait;
}

.error {
  color: #f85149;
  background: rgba(248, 81, 73, 0.1);
  border: 1px solid rgba(248, 81, 73, 0.4);
  padding: 0.6rem 0.8rem;
  border-radius: 8px;
}

.room-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 1rem;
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
