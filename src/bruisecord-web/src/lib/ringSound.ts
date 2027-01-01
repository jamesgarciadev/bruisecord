// The sound of an incoming call: two soft notes that repeat, made here with Web Audio (no sound file, like lib/sounds.ts).

/** Seconds from the start of one pair of notes to the next. */
const PERIOD = 3
const NOTES = [
  { freq: 587.33, at: 0, dur: 0.5 }, // D5
  { freq: 880, at: 0.28, dur: 0.9 }, // A5
]
const LENGTH = Math.max(...NOTES.map((n) => n.at + n.dur))
const PEAK = 0.2
/** A browser that may play takes a moment to start; only after this long do we say that it is blocked. */
const START_MS = 500

/** The owner's PC must never ring because of a test, so this doesn't depend on how a test is started. */
const mustBeSilent = (): boolean => import.meta.env.MODE === 'test' || navigator.webdriver === true

interface Pair { at: number; notes: OscillatorNode[] }

/** `onBlocked`: whether the browser wants a click or a key before it plays; then call `unlock` inside one. */
export function createRingSound(onBlocked: (blocked: boolean) => void) {
  let ctx: AudioContext | null = null
  let out: GainNode | null = null
  let volume = 1
  let endsAt: number | null = null
  let planned: Pair[] = []
  let starting: ReturnType<typeof setTimeout> | undefined

  function context(): AudioContext | null {
    if (mustBeSilent()) return null
    if (!ctx && window.AudioContext) {
      try {
        ctx = new window.AudioContext()
        out = ctx.createGain()
        out.gain.value = volume
        out.connect(ctx.destination)
        ctx.addEventListener('statechange', update)
      } catch {
        ctx = null // no audio hardware: the window still shows
      }
    }
    return ctx
  }

  function pair(c: AudioContext, at: number): Pair {
    const notes = NOTES.map((n) => {
      const osc = c.createOscillator()
      const gain = c.createGain()
      const from = at + n.at
      osc.frequency.value = n.freq
      // Exponential ramps can't touch zero.
      gain.gain.setValueAtTime(0.0001, from)
      gain.gain.exponentialRampToValueAtTime(PEAK, from + 0.03)
      gain.gain.exponentialRampToValueAtTime(0.0001, from + n.dur)
      osc.connect(gain)
      gain.connect(out!)
      osc.start(from)
      osc.stop(from + n.dur)
      return osc
    })
    return { at, notes }
  }

  /** Everything that starts after `after`, on the audio clock. */
  function cut(after = -Infinity): void {
    for (const p of planned) if (p.at > after) for (const note of p.notes) note.stop()
    planned = planned.filter((p) => p.at <= after)
  }

  /**
   * Plans the whole ring at once. In a hidden tab the browser lets timers run only once a minute, but the audio clock goes on.
   * Notes that are sounding go on too, so that a change of the end isn't heard.
   */
  function plan(c: AudioContext, until: number): void {
    const now = c.currentTime
    cut(now)
    const end = now + (until - performance.now()) / 1000
    const last = planned[planned.length - 1]
    for (let at = Math.max(now + 0.05, last ? last.at + PERIOD : 0); at + LENGTH <= end; at += PERIOD) planned.push(pair(c, at))
  }

  function update(): void {
    clearTimeout(starting)
    const c = endsAt === null ? null : context()
    if (endsAt === null || !c) {
      cut()
      onBlocked(false)
    } else if (c.state === 'running') {
      onBlocked(false)
      plan(c, endsAt)
    } else {
      resume() // then plan() again, because its clock stood still
      starting = setTimeout(() => onBlocked(true), START_MS)
    }
  }

  function resume(): void {
    void ctx?.resume().catch(() => undefined) // then 'statechange'
  }

  return {
    /** On the clock of performance.now(). Null: be silent now. */
    ringUntil(at: number | null): void {
      endsAt = at
      update()
    },
    /** 0 to 1. */
    setVolume(v: number): void {
      volume = v
      if (out) out.gain.value = v
    },
    unlock(): void {
      if (endsAt !== null && ctx?.state !== 'running') resume()
    },
    close(): void {
      endsAt = null
      update()
      void ctx?.close().catch(() => undefined)
      ctx = out = null
    },
  }
}
