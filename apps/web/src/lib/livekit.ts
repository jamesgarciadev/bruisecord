import { Room } from 'livekit-client'

// LiveKit connection setup for the web client.
// - LOCAL mode: signaling goes through the page origin's /livekit path (Vite dev proxy ->
//   livekit:7880), so it works on localhost AND over Tailscale serve (wss://*.ts.net).
// - CLOUD mode: the API returns a LiveKit Cloud URL with the token and we connect to it directly.
// - Media (UDP 7882 / TCP 7881) goes direct to LiveKit's tailnet IP — the server advertises
//   it in SDP; nothing here needs to know about it.
// - Tokens are minted by the bruisecord API; in dev the browser reaches it through the /api proxy.

export interface JoinOptions {
  room?: string
  identity?: string
}

interface TokenResponse {
  token: string
  /** Cloud mode only — the LiveKit URL to connect to directly. Absent/null in local mode. */
  url?: string | null
}

/** Mint a LiveKit access token from the bruisecord API (proxied at /api in dev). */
export async function fetchLivekitToken(room = 'test', identity?: string): Promise<TokenResponse> {
  const params = new URLSearchParams({ room })
  if (identity) params.set('identity', identity)
  const res = await fetch(`/api/token?${params.toString()}`)
  if (!res.ok) throw new Error(`token request failed: HTTP ${res.status}`)
  return (await res.json()) as TokenResponse
}

/** LiveKit signaling URL for THIS page: same-origin /livekit path, ws or wss to match the protocol. */
function livekitUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/livekit`
}

/** Connect to LiveKit and join a room. Returns the connected Room client. */
export async function joinRoom({ room = 'test', identity }: JoinOptions): Promise<Room> {
  const { token, url } = await fetchLivekitToken(room, identity)
  const client = new Room()
  // Cloud mode: the API returns a LiveKit URL to connect to directly. Local mode: no url —
  // fall back to this page's /livekit dev proxy path (works on localhost and Tailscale alike).
  await client.connect(url ?? livekitUrl(), token)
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
