import { LocalAudioTrack, Track } from 'livekit-client'
import type { LocalParticipant, LocalTrack, Room as LKRoom } from 'livekit-client'

// Local mic capture pipeline for a LiveKit room.
// Two ways to capture:
//   gain === 1 -> the SDK captures (createTracks), with its own source tagging and processing.
//   gain != 1, or push-to-talk
//              -> getUserMedia(deviceId) -> AudioContext GainNode -> gate -> MediaStreamDestination.
// Both then publish the same way, with source=MICROPHONE, so the SDK's setMicrophoneEnabled()
// finds the publication by source and mutes/unmutes it in place.
//
// The mic is ALWAYS published muted. The caller unmutes it afterwards if the user isn't muted, so
// no audio can go out while the user is (or just became) muted.
//
// Ownership: there is no module-level "active mic". Every start owns the pipeline it built and
// can only ever clean up that one, so a slow or failed start for channel A cannot touch the mic
// that channel B is using. A start whose `signal` aborts releases whatever it has captured, and
// is re-checked after every await so a late permission grant never goes live.

export interface MicHandle {
  /**
   * Live-update gain. False if this pipeline has no gain node, so it must be restarted for the
   * new level to apply (the SDK path, which only ever runs at normal level).
   */
  setGain(g: number): boolean
  /**
   * Let the mic be heard for this many seconds from now, or not at all (0), without disconnecting it.
   * The end is kept by the audio clock: page timers are slowed down in hidden pages. False if this
   * pipeline has no gate, so it must be restarted to be silenced.
   */
  talk(seconds: number): boolean
  /**
   * How loud the sound that is really being sent is (RMS): after mute, push-to-talk and gain, so exactly 0 when
   * nobody can hear it. Null if this browser can't measure it now.
   */
  level(): number | null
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
  /** Push-to-talk: start silent, and rather have no mic than one that can't be silenced. */
  gated?: boolean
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

/** A captured mic that isn't published yet. */
interface Capture {
  track: LocalTrack
  setGain(g: number): boolean
  talk(seconds: number): boolean
  /** Turn the device off and free audio resources. Synchronous and idempotent. */
  release(): void
}

/** SDK path — device pinning + capture processing via options. */
async function captureViaSdk(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<Capture> {
  const [track] = await lp.createTracks({
    audio: captureOpts({ deviceId, noiseSuppression: opts.noiseSuppression }) ?? true,
  })
  if (!track) throw new Error('no audio track captured')
  // If gain was asked for and we are here anyway, the browser refused the gain path: a restart
  // would only end up here again, so don't ask for one.
  const canRestart = opts.gain === 1
  return {
    track,
    setGain: (g) => g === 1 || !canRestart,
    talk: (s) => s === Infinity,
    release: () => track.stop(),
  }
}

/** Gain path — route capture through a WebAudio GainNode. Null if superseded meanwhile. */
async function captureViaGain(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<Capture | null> {
  const constraints: MediaTrackConstraints = {}
  if (deviceId) constraints.deviceId = { exact: deviceId }
  if (opts.noiseSuppression !== undefined) constraints.noiseSuppression = opts.noiseSuppression
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
  const releaseDevice = (): void => stream.getTracks().forEach((t) => t.stop())

  try {
    const running = await runningContext(opts.audioContext)
    if (opts.signal?.aborted) {
      releaseDevice()
      if (running?.owned) void running.ctx.close().catch(() => undefined)
      return null
    }
    if (!running && opts.gated) throw new Error('AudioContext not running, so push-to-talk could not silence the mic')
    if (!running) {
      console.warn(
        '[mic] AudioContext not running (mobile autoplay policy?) — falling back to SDK mic path; input gain will apply after rejoin.',
      )
      releaseDevice()
      return await captureViaSdk(lp, opts, deviceId)
    }

    const { ctx, owned } = running
    const src = ctx.createMediaStreamSource(stream)
    const gainNode = ctx.createGain()
    gainNode.gain.value = opts.gain
    const dest = ctx.createMediaStreamDestination()
    const gate = opts.gated ? ctx.createGain() : null
    const talk = (s: number): boolean => {
      if (!gate) return s === Infinity
      const now = ctx.currentTime
      gate.gain.cancelScheduledValues(now)
      gate.gain.setValueAtTime(s > 0 ? 1 : 0, now)
      if (s > 0 && s !== Infinity) gate.gain.setValueAtTime(0, now + s)
      return true
    }
    src.connect(gainNode)
    if (gate) {
      gate.gain.value = 0
      gainNode.connect(gate)
      gate.connect(dest)
    } else gainNode.connect(dest)
    const output = dest.stream.getAudioTracks()[0]
    if (!output) throw new Error('no audio track from gain pipeline')
    const track = new LocalAudioTrack(output)
    track.source = Track.Source.Microphone
    let released = false
    return {
      track,
      setGain(g: number): boolean {
        gainNode.gain.value = Math.min(2, Math.max(0, g))
        return true
      },
      talk,
      release(): void {
        if (released) return
        released = true
        releaseDevice()
        track.stop()
        src.disconnect()
        gainNode.disconnect()
        gate?.disconnect()
        if (owned) void ctx.close().catch(() => undefined) // never close a borrowed context
      },
    }
  } catch (e) {
    releaseDevice()
    throw e
  }
}

/** Listens to the track that is published, without playing it. */
function measure(track: LocalTrack, ctx: AudioContext | null | undefined): { level(): number | null; stop(): void } {
  let analyser: AnalyserNode | null = null
  let src: MediaStreamAudioSourceNode | null = null
  let of: MediaStreamTrack | null = null
  let samples = new Float32Array(0)
  const stop = (): void => {
    src?.disconnect()
    src = null
    of = null
  }
  return {
    stop,
    level() {
      if (ctx?.state !== 'running') return null
      try {
        const now = track.mediaStreamTrack
        if (now !== of) {
          stop() // the SDK replaced it
          analyser ??= ctx.createAnalyser()
          src = ctx.createMediaStreamSource(new MediaStream([now]))
          src.connect(analyser)
          of = now
        }
        if (!analyser) return null
        if (samples.length !== analyser.fftSize) samples = new Float32Array(analyser.fftSize)
        analyser.getFloatTimeDomainData(samples)
      } catch {
        return null // only the ring needs it; never disturb the call
      }
      return Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length)
    },
  }
}

/** Capture, mute, then publish. Null if `signal` aborted; throws on failure, device released. */
async function openMic(
  lp: LocalParticipant,
  opts: StartMicOpts,
  deviceId: string | undefined,
): Promise<MicHandle | null> {
  const { signal } = opts
  const capture = await (opts.gain === 1 && !opts.gated ? captureViaSdk : captureViaGain)(lp, opts, deviceId)
  if (!capture) return null
  const { track, setGain, talk } = capture
  const meter = measure(track, opts.audioContext)
  const release = (): void => {
    meter.stop()
    capture.release()
  }
  const stop = async (): Promise<void> => {
    signal?.removeEventListener('abort', release)
    release() // first: the device is off even if unpublishing stalls
    await lp.unpublishTrack(track, true).catch(() => undefined)
  }
  if (signal?.aborted) {
    release()
    return null
  }
  // Free the device as soon as this start is superseded, even while an await below is stuck.
  signal?.addEventListener('abort', release)
  try {
    await track.mute()
    if (!signal?.aborted) await lp.publishTrack(track, { source: Track.Source.Microphone })
  } catch (e) {
    await stop()
    throw e
  }
  if (signal?.aborted) {
    await stop()
    return null
  }
  return { setGain, talk, level: meter.level, stop }
}

/**
 * Start a mic pipeline for this room per settings, published MUTED — the caller unmutes it with
 * setMicrophoneEnabled(true). Returns a handle the caller must stop(), or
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

  try {
    return await openMic(lp, opts, opts.deviceId)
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
    return await openMic(lp, opts, undefined)
  } catch (e) {
    console.warn('mic start failed:', e)
    return null
  }
}
