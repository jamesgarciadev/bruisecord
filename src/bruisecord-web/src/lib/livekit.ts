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

/**
 * Mint a LiveKit access token for a voice channel or a conversation from the bruisecord API (bible §6.3).
 * `joinOnly`: 409 if no call is on in that conversation, so that joining one that just ended can't start a new one.
 */
export async function fetchVoiceToken(channelId: string, joinOnly = false): Promise<VoiceTokenDto> {
  return api.post<VoiceTokenDto>(`/api/voice/${channelId}/token${joinOnly ? '?join=true' : ''}`)
}

/** LiveKit signaling URL for THIS page: same-origin /livekit path, ws or wss to match the protocol. */
function livekitSignalingUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}/livekit`
}

/** Reject as soon as `signal` aborts, without waiting for `p`. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new DOMException('join superseded', 'AbortError'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    p.then(resolve, reject)
  })
}

/**
 * Connect to LiveKit and join a voice channel's room. Returns the connected Room client.
 * `onRoom` receives the Room BEFORE it connects, so the caller can always close an attempt that
 * is still in flight. Aborting `signal` during the token request means it never connects; after
 * that point, cancel by calling the Room's disconnect().
 */
export async function joinVoiceChannel(
  channelId: string,
  opts: { joinOnly?: boolean; signal?: AbortSignal; onRoom?: (room: Room) => void } = {},
): Promise<Room> {
  const client = new Room()
  opts.onRoom?.(client)
  const { livekitUrl, token } = await abortable(fetchVoiceToken(channelId, opts.joinOnly), opts.signal)
  opts.signal?.throwIfAborted()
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