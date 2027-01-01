// A stand-in for the browser's audio, so that the ring can be tested without a sound. Its clock only runs while it is 'running',
// and it starts by itself only if `allowed`, like a browser before the first click.

class FakeParam {
  value = 1
  peak = 0
  setValueAtTime(v: number): void {
    this.peak = Math.max(this.peak, v)
  }
  exponentialRampToValueAtTime(v: number): void {
    this.peak = Math.max(this.peak, v)
  }
}

class FakeNode {
  to: FakeNode | null = null
  gain = new FakeParam()
  connect(node: FakeNode): void {
    this.to = node
  }
  disconnect(): void {
    this.to = null
  }
}

class FakeNote extends FakeNode {
  type = ''
  frequency = { value: 0 }
  from = Infinity
  until = Infinity
  constructor(private ctx: FakeAudioContext) {
    super()
  }
  start(at = 0): void {
    this.from = at
  }
  /** Again is fine, until it has ended. */
  stop(at = 0): void {
    if (this.until > this.ctx.currentTime) this.until = Math.max(at, this.ctx.currentTime)
  }
  /** Loudness at the speaker; 0 if it isn't connected to it. */
  get level(): number {
    let level = 1
    let node = this.to
    while (node && node !== this.ctx.destination) {
      level *= node.gain.peak || node.gain.value
      node = node.to
    }
    return node ? level : 0
  }
}

export class FakeAudioContext {
  static made: FakeAudioContext[] = []
  static allowed = true
  static reset(): void {
    FakeAudioContext.made = []
    FakeAudioContext.allowed = true
  }

  state = 'suspended'
  destination = new FakeNode()
  notes: FakeNote[] = []
  private ran = 0
  private since = 0
  private listeners: Array<() => void> = []

  constructor() {
    FakeAudioContext.made.push(this)
    void this.resume()
  }
  get currentTime(): number {
    return this.ran + (this.state === 'running' ? (performance.now() - this.since) / 1000 : 0)
  }
  addEventListener(_: string, fn: () => void): void {
    this.listeners.push(fn)
  }
  /** Like a browser: the state never changes during the call itself, and nothing answers while it isn't allowed. */
  resume(): Promise<void> {
    if (!FakeAudioContext.allowed) return new Promise(() => undefined)
    return Promise.resolve().then(() => this.become('running'))
  }
  become(state: string): void {
    if (this.state === state || this.state === 'closed') return
    this.ran = this.currentTime
    this.since = performance.now()
    this.state = state
    for (const fn of this.listeners) fn()
  }
  async close(): Promise<void> {
    this.become('closed')
  }
  createGain(): FakeNode {
    return new FakeNode()
  }
  createOscillator(): FakeNote {
    const note = new FakeNote(this)
    this.notes.push(note)
    return note
  }

  /** What is to be heard from now on, in seconds from now. */
  get coming(): Array<{ from: number; until: number; level: number; freq: number }> {
    const now = this.currentTime
    return this.notes
      .filter((n) => n.until > Math.max(n.from, now) && n.level > 0)
      .map((n) => ({ from: n.from - now, until: n.until - now, level: n.level, freq: n.frequency.value }))
  }
  /** Seconds from now until the last sound is over; 0 if nothing is coming. */
  get lasts(): number {
    return Math.max(0, ...this.coming.map((n) => n.until))
  }
}
