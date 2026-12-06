import { Room, Track } from 'livekit-client'
import { api } from '@/lib/api'

// LiveKit connection setup for the web client (bible §6.3). Phase 2 port from
// reference/legacy-voice/web/lib/livekit.ts, rewired to the guild-scoped token
// endpoint: POST /api/voice/{channelId}/token -> { livekitUrl, token }.
// - LOCAL mode: signaling goes through the page origin's /livekit path (Vite dev proxy ->
//   livekit:7880), so it works on localhost AND over Tailscale serve (wss://*.ts.net).
// - CLOUD/production: the API returns a LiveKit URL with the token and we connect to it directly.
// - Media (UDP 7882 / TCP 7881) goes direct to LiveKit's tailnet IP — the server advertises
//   it in SDP; nothing here needs to know about it.
// - The room name IS the voice channel id; identity is the authenticated user id.

export interface VoiceTokenDto {
  /** Cloud/production sets this; null in local dev (fall back to the /livekit proxy). */
  livekitUrl: string | null
  token: string
}

/** Mint a LiveKit access token for a voice channel from the bruisecord API (bible §6.3). */
export async function fetchVoiceToken(channelId: string): Promise<VoiceTokenDto> {
  return api.post<VoiceTokenDto>(`/api/voice/${channelId}/token`)
}

/** LiveKit signaling URL for THIS page: same-origin /livekit path, ws or wss to match the protocol. */
function livekitSignalingUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/livekit`
}

/** Connect to LiveKit and join a voice channel's room. Returns the connected Room client. */
export async function joinVoiceChannel(channelId: string, identity: string): Promise<Room> {
  const { livekitUrl, token } = await fetchVoiceToken(channelId)
  const client = new Room()
  // Cloud/production: the API returns a LiveKit URL to connect to directly. Local dev: no
  // url — fall back to this page's /livekit dev proxy path (works on localhost and Tailscale alike).
  await client.connect(livekitUrl ?? livekitSignalingUrl(), token)
  return client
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