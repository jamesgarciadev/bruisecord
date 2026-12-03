import { Room, Track } from 'livekit-client'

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

/** Publish the local mic to the room. Camera is OFF by design — enable it via setCamera(). */
export async function publishLocalMic(client: Room): Promise<boolean> {
  const participant = client.localParticipant
  if (!participant) throw new Error('not connected to a room')
  // Use the SDK's own enable method instead of raw getUserMedia + publishTrack: it tags the
  // publication with source=MICROPHONE, which the mute button (setMicrophoneEnabled) and
  // micIsMuted() rely on. Raw tracks publish as UNDEFINED — muting was a no-op and "unmuting"
  // spawned duplicate mic tracks (see docs/voice-debugging-notes.md).
  try {
    await participant.setMicrophoneEnabled(true)
    return true
  } catch (e) {
    console.warn('mic unavailable:', e)
    return false
  }
}

/** Turn the local camera on or off. On = acquire + publish with source=CAMERA; off = stop sharing video. */
export async function setCamera(client: Room, enabled: boolean): Promise<boolean> {
  const participant = client.localParticipant
  if (!participant) throw new Error('not connected to a room')
  try {
    await participant.setTrackEnabled(Track.Source.Camera, enabled)
    return true
  } catch (e) {
    console.warn(`camera ${enabled ? 'on' : 'off'} failed:`, e)
    return false
  }
}
