import { Room } from 'livekit-client'

// LiveKit connection setup for the web client.
// - The WS URL is returned by the API with each token (LiveKit:PublicUrl config);
//   VITE_LIVEKIT_WS_URL remains only as a fallback if the response has no url.
// - Tokens are minted by the bruisecord API; in dev the browser reaches it through the /api proxy.

const FALLBACK_WS_URL = import.meta.env.VITE_LIVEKIT_WS_URL ?? 'ws://localhost:7880'

export interface JoinOptions {
  room?: string
  identity?: string
}

interface TokenResponse {
  token: string
  url?: string
}

/** Mint a LiveKit access token from the bruisecord API (proxied at /api in dev). */
export async function fetchLivekitToken(room = 'test', identity?: string): Promise<TokenResponse> {
  const params = new URLSearchParams({ room })
  if (identity) params.set('identity', identity)
  const res = await fetch(`/api/token?${params.toString()}`)
  if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`)
  return (await res.json()) as TokenResponse
}

/** Connect to LiveKit and join a room. Returns the connected Room client. */
export async function joinRoom({ room = 'test', identity }: JoinOptions): Promise<Room> {
  const { token, url } = await fetchLivekitToken(room, identity)
  const client = new Room()
  await client.connect(url ?? FALLBACK_WS_URL, token)
  return client
}

/** Publish local mic + camera tracks to the room. Falls back to audio-only when the camera is denied. */
export async function publishLocalTracks(client: Room): Promise<{ audio: boolean; video: boolean }> {
  const participant = client.localParticipant
  if (!participant) throw new Error('not connected to a room')
  let stream: MediaStream
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
  } catch {
    // Partial permission (e.g. camera denied): fall back to mic-only so the user still joins with audio.
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  }
  for (const track of stream.getTracks()) {
    await participant.publishTrack(track)
  }
  return { audio: stream.getAudioTracks().length > 0, video: stream.getVideoTracks().length > 0 }
}
