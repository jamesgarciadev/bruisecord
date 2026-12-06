// Connection feedback chimes (Phase 2 voice UX).
//
// Bruisecord's own cues, synthesized on the fly with WebAudio — there are no
// sound files to ship or license (bible §0.2 rule 7: never copy Discord's
// sound assets). Tones play through the same AudioContext the voice store
// unlocks on the join click (stores/voice.ts `unlockAudio`): a context
// created outside a user gesture can stay suspended on mobile, so tones are
// best effort — silently skipped when no running context is available.

let ctx: AudioContext | null = null

/** Adopt the voice store's unlocked context; pass null to detach. */
export function setToneContext(c: AudioContext | null): void {
  ctx = c
}

let toneVolume = 1
/**
 * Chime volume (0..1) - Discord-style two-track model: interface/alert sounds
 * get their own volume, independent of the voice master volume. Applied when
 * a chime is scheduled; at/near zero the chime is silent.
 */
export function setToneVolume(v: number): void {
  toneVolume = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1
}

interface Note {
  freq: number
  /** Seconds after "now" when the note starts. */
  at: number
  /** Seconds the note sounds (decay reaches silence by then). */
  dur: number
  peak?: number
}

function play(notes: Note[]): void {
  if (!ctx || ctx.state !== 'running') return
  if (toneVolume <= 0.001) return // chime volume at/near zero == off
  for (const n of notes) {
    const t0 = ctx.currentTime + n.at
    const osc = ctx.createOscillator()
    const gain = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.value = n.freq
    const peak = (n.peak ?? 0.14) * toneVolume
    // Short attack + exponential decay: a soft blip without clicks or harsh
    // sustain. Exponential ramps can't touch zero, so 0.0001 is the floor.
    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.dur)
    osc.connect(gain)
    gain.connect(ctx.destination)
    osc.start(t0)
    osc.stop(t0 + n.dur + 0.05)
  }
}

/** Bright rising fifth (C5 → G5): joined a voice channel. */
export function playJoinTone(): void {
  play([
    { freq: 523.25, at: 0, dur: 0.13 }, // C5
    { freq: 783.99, at: 0.11, dur: 0.2, peak: 0.16 }, // G5
  ])
}

/** Soft falling third (E5 → C5): left or were disconnected from a voice channel. */
export function playLeaveTone(): void {
  play([
    { freq: 659.25, at: 0, dur: 0.12, peak: 0.12 }, // E5
    { freq: 523.25, at: 0.1, dur: 0.18, peak: 0.12 }, // C5
  ])
}