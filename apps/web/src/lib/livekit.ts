import { Room } from 'livekit-client'

// LiveKit connection setup for the web client.
// - WS URL is host-published (see docker-compose.yaml); override via VITE_LIVEKIT_WS_URL.
// - Tokens are minted by the bruisecord API; in dev the browser reaches it through the /api proxy.

const LIVEKIT_WS_URL: string = import.meta.env.VITE_LIVEKIT_WS_URL ?? 'ws://localhost:7880'

export interface JoinOptions {
  room?: string
  identity?: string
}

/** Mint a LiveKit access token from the bruisecord API (proxied at /api in dev). */
export async function fetchLivekitToken(room = 'test', identity?: string): Promise<string> {
  const params = new URLSearchParams({ room })
  if (identity) params.set('identity', identity)
  const res = await fetch(`/api/token?${params.toString()}`)
  if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`)
  const data = (await res.json()) as { token: string }
  return data.token
}

/** Connect to LiveKit and join a room. Returns the connected Room client. */
export async function joinRoom({ room = 'test', identity }: JoinOptions): Promise<Room> {
  const token = await fetchLivekitToken(room, identity)
  const client = new Room()
  await client.connect(LIVEKIT_WS_URL, token)
  return client
}

/** Publish local mic + camera tracks to the room. */
export async function publishLocalTracks(client: Room): Promise<void> {
  const participant = client.localParticipant
  if (!participant) throw new Error('not connected to a room')
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  for (const track of stream.getTracks()) {
    await participant.publishTrack(track)
  }
}
