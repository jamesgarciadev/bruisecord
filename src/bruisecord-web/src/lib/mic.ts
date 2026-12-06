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

export interface MicHandle {
  /** Live-update gain (custom path only; SDK path ignores — AGC owns that level). */
  setGain(g: number): void
  stop(): Promise<void>
}

interface ActivePipeline {
  lp: LocalParticipant
  custom: boolean
  stream: MediaStream | null
  ctx: AudioContext | null
  /** Borrowed contexts (e.g. the shared unlock context) must not be closed here. */
  ownsCtx: boolean
  gainNode: GainNode | null
}

let active: ActivePipeline | null = null

function audioCtxCtor(): typeof AudioContext | undefined {
  const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  return Ctx
}

/** Tear down whatever mic pipeline is running. Idempotent; safe after disconnect. */
export async function stopMic(): Promise<void> {
  const a = active
  active = null
  if (!a) return
  try {
    if (a.custom) {
      const pub = a.lp.getTrackPublication(Track.Source.Microphone)
      if (pub?.track) await a.lp.unpublishTrack(pub.track, false).catch(() => undefined)
      a.stream?.getTracks().forEach((t) => t.stop())
      if (a.ownsCtx) await a.ctx?.close().catch(() => undefined)
    } else {
      await a.lp.setMicrophoneEnabled(false).catch(() => undefined)
    }
  } catch (e) {
    console.warn('mic stop failed:', e)
  }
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
}

/** True when the error means "that device doesn't exist here" (a stale pinned deviceId). */
function isMissingDeviceError(e: unknown): boolean {
  return (
    e instanceof DOMException &&
    (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')
  )
}

/**
 * The actual capture pipeline, parameterised by the device to pin (`undefined` = browser
 * default). Throws on failure; {@link startMic} decides whether a stale pin is worth
 * retrying without. Any previous pipeline is torn down first.
 */
async function runCapture(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<MicHandle> {
  await stopMic()

  try {
    if (opts.gain === 1) {
      // SDK path — device pinning + capture processing via options; source tagging handled by the SDK.
      await lp.setMicrophoneEnabled(true, captureOpts({ deviceId, noiseSuppression: opts.noiseSuppression }))
      active = { lp, custom: false, stream: null, ctx: null, ownsCtx: false, gainNode: null }
    } else {
      // Gain path — route capture through a WebAudio GainNode before publishing.
      const constraints: MediaTrackConstraints = {}
      if (deviceId) constraints.deviceId = { exact: deviceId }
      if (opts.noiseSuppression !== undefined) constraints.noiseSuppression = opts.noiseSuppression
      const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })

      // Prefer the caller's already-unlocked context (created inside a user gesture — see
      // stores/voice.ts unlockAudio). A fresh context created HERE is outside any gesture window on
      // mobile, where resume() can silently leave it suspended; publishing through a
      // suspended graph transmits silence. If no running context is available we fall back
      // to the SDK path so voice still works (gain applies after rejoin).
      let ctx = opts.audioContext ?? null
      let ownsCtx = false
      if (!ctx || ctx.state !== 'running') {
        const Ctx = audioCtxCtor()
        if (Ctx) {
          const fresh = new Ctx()
          await fresh.resume().catch(() => undefined)
          if (fresh.state === 'running') {
            ctx = fresh
            ownsCtx = true
          } else {
            await fresh.close().catch(() => undefined)
          }
        }
      }

      if (!ctx || ctx.state !== 'running') {
        console.warn(
          '[mic] AudioContext not running (mobile autoplay policy?) — falling back to SDK mic path; input gain will apply after rejoin.',
        )
        stream.getTracks().forEach((t) => t.stop())
        await lp.setMicrophoneEnabled(true, captureOpts({ deviceId, noiseSuppression: opts.noiseSuppression }))
        active = { lp, custom: false, stream: null, ctx: null, ownsCtx: false, gainNode: null }
      } else {
        const src = ctx.createMediaStreamSource(stream)
        const gainNode = ctx.createGain()
        gainNode.gain.value = opts.gain
        const dest = ctx.createMediaStreamDestination()
        src.connect(gainNode)
        gainNode.connect(dest)
        const track = dest.stream.getAudioTracks()[0]
        if (!track) throw new Error('no audio track from gain pipeline')
        await lp.publishTrack(track, { source: Track.Source.Microphone })
        active = { lp, custom: true, stream, ctx, ownsCtx, gainNode }
      }
    }

    const a = active
    return {
      setGain(g: number): void {
        if (a?.custom && a.gainNode) a.gainNode.gain.value = Math.min(2, Math.max(0, g))
      },
      stop(): Promise<void> {
        return stopMic()
      },
    }
  } catch (e) {
    await stopMic()
    throw e
  }
}

/**
 * Start (or restart) the mic pipeline for this room per settings. Returns a handle, or
 * null when no audio could be published (permission denied / device gone).
 *
 * A pinned `opts.deviceId` that doesn't exist on THIS browser (e.g. the desktop's mic
 * while testing on a phone) is retried once without the pin, falling back to the browser
 * default instead of dead-ending the join. The stored preference is left untouched.
 */
export async function startMic(
  room: LKRoom,
  opts: StartMicOpts,
): Promise<MicHandle | null> {
  const lp = room.localParticipant
  if (!lp) return null

  try {
    return await runCapture(lp, opts, opts.deviceId)
  } catch (e) {
    if (opts.deviceId && isMissingDeviceError(e)) {
      console.warn(
        '[mic] pinned input device unavailable on this browser — falling back to default:',
        e,
      )
      try {
        return await runCapture(lp, opts, undefined)
      } catch (e2) {
        console.warn('mic start failed:', e2)
        await stopMic()
        return null
      }
    }
    console.warn('mic start failed:', e)
    await stopMic()
    return null
  }
}

/** True when a mic pipeline is currently publishing for this room. */
export function micActive(): boolean {
  return active !== null
}