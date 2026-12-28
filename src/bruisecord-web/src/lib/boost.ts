// Plays someone louder than an audio element can (docs/shared-lock-in-design.md, "Boost to 150").
// Used only above 100 %; the caller mutes that person's element meanwhile.

export interface Boost {
  setGain(gain: number): void
  stop(): void
}

// The limiter: loud moments are held near full scale instead of crackling. A compressor also makes everything
// louder by a fixed amount, (1 / its gain at full scale) ^ 0.6 by the Web Audio spec. TRIM takes that out again, so
// that 150 is 1.5 times as loud as 100 and going from 100 to 101 isn't a jump.
const THRESHOLD_DB = -0.5 // any lower and boosting makes someone who is already loud quieter
const RATIO = 20
const MAKEUP_DB = -(THRESHOLD_DB - THRESHOLD_DB / RATIO) * 0.6
const TRIM = 10 ** (-MAKEUP_DB / 20)

const IDLE_MS = 5000

type SinkContext = AudioContext & { setSinkId?: (id: string) => Promise<void> }

/** `onChange`: boosting became possible or impossible, so ask canPlayOn() again. */
export function createBooster(onChange: () => void) {
  // Its own context: the output device below must not move the chimes, which have another one.
  let ctx: SinkContext | null = null
  let sink = ''
  let wantedSink = ''
  let playing = 0
  let idle: ReturnType<typeof setTimeout> | undefined

  /** Let the audio engine sleep when nobody is boosted. Not at once: a slider may be moving across 100. */
  function restSoon(): void {
    clearTimeout(idle)
    idle = setTimeout(() => {
      if (playing === 0 && ctx?.state === 'running') void ctx.suspend().catch(() => undefined)
    }, IDLE_MS)
  }

  function context(): SinkContext | null {
    if (!ctx && window.AudioContext) {
      try {
        ctx = new window.AudioContext()
        ctx.addEventListener('statechange', onChange)
        restSoon()
      } catch {
        /* no audio hardware, or too many contexts: stay on the elements */
      }
    }
    return ctx
  }

  /** Whether boosted sound would be heard on that output device ('' = default) right now. */
  function canPlayOn(deviceId: string): boolean {
    const c = context()
    if (!c) return false
    if (wantedSink !== deviceId && c.setSinkId) {
      wantedSink = deviceId // asked once per choice: a device that fails isn't tried in a loop
      c.setSinkId(deviceId).then(
        () => {
          sink = deviceId
          onChange()
        },
        () => undefined,
      )
    }
    if (sink !== deviceId) return false // and don't wake it for nothing
    if (c.state === 'running') return true
    void c.resume().catch(() => undefined) // works after a click; then onChange
    return false
  }

  /** Null if the browser refuses. */
  function play(track: MediaStreamTrack, gain: number): Boost | null {
    const c = context()
    if (!c) return null
    try {
      const source = c.createMediaStreamSource(new MediaStream([track]))
      const amp = c.createGain()
      amp.gain.value = gain
      const limiter = c.createDynamicsCompressor()
      limiter.threshold.value = THRESHOLD_DB
      limiter.knee.value = 0
      limiter.ratio.value = RATIO
      limiter.attack.value = 0.003
      limiter.release.value = 0.25
      const trim = c.createGain()
      trim.gain.value = TRIM
      amp.connect(limiter)
      limiter.connect(trim)
      trim.connect(c.destination)
      source.connect(amp)
      playing++
      return {
        setGain: (g) => {
          amp.gain.value = g
        },
        stop: () => {
          for (const node of [source, amp, limiter, trim]) node.disconnect()
          playing--
          restSoon()
        },
      }
    } catch {
      return null
    }
  }

  return { canPlayOn, play }
}
