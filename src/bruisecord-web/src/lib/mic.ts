import { Track } from 'livekit-client'
import type { LocalParticipant, Room as LKRoom } from 'livekit-client'

// Local mic capture pipeline for a LiveKit room.
// Two paths:
//   gain === 1 -> pure SDK path: setMicrophoneEnabled(true, {deviceId}) — the battle-tested
//     route (proper source=MICROPHONE tagging; see docs/voice-debugging-notes.md).
//   gain != 1  -> getUserMedia(deviceId) -> AudioContext GainNode -> MediaStreamDestination,
//     published with an EXPLICIT source=MICROPHONE tag. Verified against livekit-client 2.26:
//     setTrackEnabled() finds the existing publication by source and mutes/unmutes it in place,
//     so the room's mute button keeps working on this track without spawning duplicates.

//
// Ownership: there is no module-level "active mic". Every start owns the pipeline it built and
// can only ever clean up that one, so a slow or failed start for channel A cannot touch the mic
// that channel B is using. A start whose `signal` aborts releases whatever it has captured, and
// is re-checked after every await so a late permission grant never goes live.

export interface MicHandle {
  /** Live-update gain (custom path only; SDK path ignores — AGC owns that level). */
  setGain(g: number): void
  /** Stop capture and unpublish. Idempotent; safe after the room has disconnected. */
  stop(): Promise<void>
}

/** How long to wait for a fresh AudioContext: resume() can hang outside a user gesture. */
const CTX_RESUME_LIMIT_MS = 1000

function audioCtxCtor(): typeof AudioContext | undefined {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  return Ctx
}

/** Map store capture settings to livekit-client capture options (undefined = SDK/browser default). */
function captureOpts(opts: { deviceId?: string; noiseSuppression?: boolean }) {
  const o: { deviceId?: { exact: string }; noiseSuppression?: boolean } = {}
  if (opts.deviceId) o.deviceId = { exact: opts.deviceId }
  if (opts.noiseSuppression !== undefined) o.noiseSuppression = opts.noiseSuppression
  return o.deviceId || o.noiseSuppression !== undefined ? o : undefined
}

type StartMicOpts = {
  deviceId?: string
  gain: number
  noiseSuppression?: boolean
  audioContext?: AudioContext | null
  /** Aborted when this start is superseded (channel switch, leave). */
  signal?: AbortSignal
}

/** True when the error means "that device doesn't exist here" (a stale pinned deviceId). */
function isMissingDeviceError(e: unknown): boolean {
  return (
    e instanceof DOMException &&
    (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')
  )
}

/** A caller-provided running context, else a fresh one, else null (mobile autoplay policy). */
async function runningContext(
  provided: AudioContext | null | undefined,
): Promise<{ ctx: AudioContext; owned: boolean } | null> {
  // Prefer the caller's already-unlocked context (created inside a user gesture — see
  // stores/voice.ts unlockAudio). A fresh context created HERE is outside any gesture window on
  // mobile, where resume() can silently leave it suspended; publishing through a suspended
  // graph transmits silence.
  if (provided?.state === 'running') return { ctx: provided, owned: false }
  const Ctx = audioCtxCtor()
  if (!Ctx) return null
  const fresh = new Ctx()
  await Promise.race([
    fresh.resume().catch(() => undefined),
    new Promise((r) => setTimeout(r, CTX_RESUME_LIMIT_MS)),
  ])
  if (fresh.state === 'running') return { ctx: fresh, owned: true }
  void fresh.close().catch(() => undefined)
  return null
}

/** SDK path — device pinning + capture processing via options; the SDK tags the source. */
async function captureViaSdk(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<MicHandle | null> {
  const stop = async (): Promise<void> => {
    // Unpublish rather than mute: muting keeps the device captured, and a restart on another
    // device would just unmute the old one.
    const track = lp.getTrackPublication(Track.Source.Microphone)?.track
    if (track) await lp.unpublishTrack(track, true).catch(() => undefined)
    else await lp.setMicrophoneEnabled(false).catch(() => undefined)
  }
  await lp.setMicrophoneEnabled(
    true,
    captureOpts({ deviceId, noiseSuppression: opts.noiseSuppression }),
  )
  if (opts.signal?.aborted) {
    await stop()
    return null
  }
  return { setGain: () => undefined, stop }
}

/** Gain path — route capture through a WebAudio GainNode before publishing. */
async function captureViaGain(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<MicHandle | null> {
  const { signal } = opts
  const constraints: MediaTrackConstraints = {}
  if (deviceId) constraints.deviceId = { exact: deviceId }
  if (opts.noiseSuppression !== undefined) constraints.noiseSuppression = opts.noiseSuppression
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })

  const releaseDevice = (): void => stream.getTracks().forEach((t) => t.stop())
  let teardownGraph = async (): Promise<void> => undefined
  const stop = async (): Promise<void> => {
    signal?.removeEventListener('abort', releaseDevice)
    releaseDevice() // first and synchronous: the device is off even if unpublishing stalls
    await teardownGraph()
  }
  // Free the device as soon as this start is superseded, even while an await below is stuck.
  signal?.addEventListener('abort', releaseDevice)

  try {
    if (signal?.aborted) {
      await stop()
      return null
    }
    const running = await runningContext(opts.audioContext)
    if (!running) {
      console.warn(
        '[mic] AudioContext not running (mobile autoplay policy?) — falling back to SDK mic path; input gain will apply after rejoin.',
      )
      await stop()
      return signal?.aborted ? null : await captureViaSdk(lp, opts, deviceId)
    }

    const { ctx, owned } = running
    const src = ctx.createMediaStreamSource(stream)
    const gainNode = ctx.createGain()
    gainNode.gain.value = opts.gain
    const dest = ctx.createMediaStreamDestination()
    src.connect(gainNode)
    gainNode.connect(dest)
    const track = dest.stream.getAudioTracks()[0]
    teardownGraph = async () => {
      if (track) await lp.unpublishTrack(track, true).catch(() => undefined)
      src.disconnect()
      gainNode.disconnect()
      if (owned) await ctx.close().catch(() => undefined) // never close a borrowed context
    }
    if (!track) throw new Error('no audio track from gain pipeline')
    if (signal?.aborted) {
      await stop()
      return null
    }
    await lp.publishTrack(track, { source: Track.Source.Microphone })
    if (signal?.aborted) {
      await stop()
      return null
    }
    return {
      setGain(g: number): void {
        gainNode.gain.value = Math.min(2, Math.max(0, g))
      },
      stop,
    }
  } catch (e) {
    await stop()
    throw e
  }
}

/**
 * Start a mic pipeline for this room per settings. Returns a handle the caller must stop(), or
 * null when no audio could be published (permission denied / device gone) or `opts.signal`
 * aborted first — callers tell those apart by checking the signal.
 *
 * Starts for the SAME room must not overlap (the room has one microphone slot); starts for
 * different rooms are independent.
 *
 * A pinned `opts.deviceId` that doesn't exist on THIS browser (e.g. the desktop's mic
 * while testing on a phone) is retried once without the pin, falling back to the browser
 * default instead of dead-ending the join. The stored preference is left untouched.
 */
export async function startMic(room: LKRoom, opts: StartMicOpts): Promise<MicHandle | null> {
  const lp = room.localParticipant
  if (!lp) return null
  const capture = opts.gain === 1 ? captureViaSdk : captureViaGain

  try {
    return await capture(lp, opts, opts.deviceId)
  } catch (e) {
    if (opts.signal?.aborted) return null
    if (!opts.deviceId || !isMissingDeviceError(e)) {
      console.warn('mic start failed:', e)
      return null
    }
    console.warn(
      '[mic] pinned input device unavailable on this browser — falling back to default:',
      e,
    )
  }
  try {
    return await capture(lp, opts, undefined)
  } catch (e) {
    console.warn('mic start failed:', e)
    return null
  }
}
