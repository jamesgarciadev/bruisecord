// Reference client for the protocol in docs/rust-comms-design.md. Deliberately plain, no build step.

/** Errors that trying again won't fix. Anything else is treated as a network problem. */
const FATAL = ['bad_request', 'bad_offer', 'unauthorized', 'forbidden', 'room_full', 'rate_limited', 'replaced']
/** Bible §6.3: after 30 s of reconnecting, give up and let the user retry. */
const GIVE_UP_AFTER = 30_000
const OPEN_TIMEOUT = 2_000
const CONNECT_TIMEOUT = 6_000
const MAX_RETRY_DELAY = 1_000
/** Browsers default to 20 ms. Shorter packets cut latency by about 15 ms, for about 20 kbit/s more per voice. */
const PACKET_MS = 10

/** Linear level (0 to 1) that counts as speech, about -40 dBov, and how long it lights up for. */
const SPEAKING_LEVEL = 0.01
const SPEAKING_HOLD = 300

class CallError extends Error {
  constructor(message, code) {
    super(message)
    this.fatal = FATAL.includes(code)
  }
}

/** One WebSocket plus one peer connection. Reconnecting always means a new one of these. */
class Session {
  constructor({ slots, track, onHealth, onTrack }) {
    this.people = new Map() // user id -> { muted, mid }
    this.receivers = new Map() // mid -> RTCRtpReceiver
    this.audio = []
    this.closed = false
    this.joining = false
    this.onHealth = onHealth
    this.pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' })
    // Every line is offered up front, so nobody joining or leaving ever needs a renegotiation.
    this.sender = this.pc.addTransceiver('audio', { direction: 'sendonly' }).sender
    if (track) this.sender.replaceTrack(track)
    for (let i = 0; i < slots; i++) this.pc.addTransceiver('audio', { direction: 'recvonly' })
    this.pc.ontrack = ({ track, receiver, transceiver }) => {
      this.receivers.set(transceiver.mid, receiver)
      const audio = new Audio()
      audio.srcObject = new MediaStream([track])
      audio.play().catch(() => {}) // Rejects when the session closes first.
      this.audio.push(audio)
      onTrack?.(track, transceiver.mid)
    }
  }

  /** Resolves once audio can flow both ways. */
  async open({ url, token, muted, ptime, onMessage, onStep }) {
    const failed = new Promise((_, reject) => (this.fail = reject))
    failed.catch(() => {}) // It may be rejected after everyone has stopped waiting.
    const inTime = (ms, what, promise) => {
      const timer = setTimeout(() => this.fail(new CallError(`Timed out ${what}`)), ms)
      return Promise.race([promise, failed]).finally(() => clearTimeout(timer))
    }

    this.ws = new WebSocket(url)
    const opened = new Promise((resolve) => (this.ws.onopen = resolve))
    const joined = new Promise((resolve) => {
      this.ws.onmessage = ({ data }) => {
        const message = JSON.parse(data)
        if (message.type === 'joined') {
          for (const p of message.participants) this.people.set(p.id, p)
          resolve(message)
        }
        else if (message.type === 'error') this.end(new CallError(message.message, message.code))
        else this.apply(message)
        onMessage(message)
      }
    })
    this.ws.onclose = () => this.end(new CallError('Signaling was lost'))
    const connected = new Promise((resolve) => {
      this.pc.onconnectionstatechange = () => {
        if (this.pc.connectionState === 'connected') resolve()
        if (this.pc.connectionState === 'failed') this.fail(new CallError('Media failed'))
        this.onHealth(this)
      }
    })

    await inTime(OPEN_TIMEOUT, 'opening signaling', Promise.all([this.pc.setLocalDescription(), opened]))
    onStep?.('signaling open')
    this.joining = true
    this.muted = muted()
    // No ICE candidates to wait for: the server is ICE-lite and learns our address from our checks.
    this.send({ type: 'join', token, sdp: this.pc.localDescription.sdp, muted: this.muted })
    await inTime(CONNECT_TIMEOUT, 'connecting', (async () => {
      const { sdp } = await joined
      const answer = sdp.replaceAll('a=rtcp-mux\r\n', `a=rtcp-mux\r\na=ptime:${ptime}\r\n`)
      await this.pc.setRemoteDescription({ type: 'answer', sdp: answer })
      onStep?.('answer applied')
      await connected
    })())
    onStep?.('media connected')
  }

  apply(message) {
    if (message.type === 'participant.joined') {
      this.people.set(message.participant.id, message.participant)
    } else if (message.type === 'participant.updated') {
      const person = this.people.get(message.id)
      if (person) person.muted = message.muted
    } else if (message.type === 'participant.left') {
      this.people.delete(message.id)
    }
  }

  send(message) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message))
  }

  setMuted(muted) {
    if (this.muted === muted) return
    this.muted = muted
    this.send({ type: 'mute', muted })
  }

  end(error) {
    this.error ??= error
    this.fail?.(this.error)
    this.onHealth(this)
  }

  get healthy() {
    return !this.error && !this.closed && this.pc.connectionState === 'connected'
  }

  close(leave) {
    if (this.closed) return
    this.closed = true
    if (leave) this.send({ type: 'leave' })
    this.fail?.(new CallError('Closed'))
    // Without a clean goodbye the server keeps the seat, which is what a reconnect needs.
    this.ws?.close(leave ? 1000 : 4000)
    this.pc.close()
    for (const audio of this.audio) audio.srcObject = null
  }
}

/**
 * A voice call that survives network trouble.
 *
 * States: `connecting`, `connected`, `reconnecting`, then `failed` (with `error`) or `left`.
 */
export class VoiceCall {
  /**
   * @param {object} options
   * @param {string} options.url WebSocket address of `/v1/voice`
   * @param {() => string | Promise<string>} options.getToken called for every attempt, as tokens expire
   * @param {number} options.maxParticipants the server's limit, from `/health`
   * @param {number} [options.ptime] packet length in ms
   * @param {() => void} [options.onChange] the state or the participants changed
   */
  constructor(options) {
    this.options = options
    this.state = 'connecting'
    this.muted = options.muted ?? false
    this.track = options.track ?? null
    this.levels = new Map()
    this.retryNow = () => this.wake?.()
    addEventListener('online', this.retryNow)
    this.connect()
  }

  get people() {
    return this.session?.people ?? new Map()
  }

  /** Can be called at any time, so a slow microphone or permission prompt never delays listening. */
  async setTrack(track) {
    this.track = track
    if (track) track.enabled = !this.muted
    await Promise.all([this.session, this.attempt].map((s) => s?.sender.replaceTrack(track)))
  }

  setMuted(muted) {
    this.muted = muted
    if (this.track) this.track.enabled = !muted
    this.session?.setMuted(muted)
    this.changed()
  }

  leave() {
    if (this.ended) return
    this.finish('left')
  }

  /**
   * Who is talking right now. Call it regularly, about 10 times a second.
   *
   * The levels come from the audio being played, so the indicator matches what is heard.
   */
  speaking() {
    const now = performance.now()
    const speaking = new Set()
    for (const [id, { mid, muted }] of this.people) {
      const source = this.session.receivers.get(mid)?.getSynchronizationSources()[0]
      const seen = this.levels.get(id) ?? { loudAt: -Infinity }
      this.levels.set(id, seen)
      // Browsers keep reporting the last packet after audio stops, so only new ones count.
      const fresh = source && source.rtpTimestamp !== seen.rtpTimestamp
      if (fresh && source.audioLevel > SPEAKING_LEVEL) seen.loudAt = now
      seen.rtpTimestamp = source?.rtpTimestamp
      if (!muted && now - seen.loudAt < SPEAKING_HOLD) speaking.add(id)
    }
    return speaking
  }

  async connect() {
    if (this.running) return
    this.running = true
    const started = performance.now()
    for (let delay = 100; !this.ended; delay = Math.min(delay * 2, MAX_RETRY_DELAY)) {
      const attempt = this.newSession()
      this.attempt = attempt
      try {
        const token = await this.options.getToken()
        await attempt.open({
          url: this.options.url,
          token,
          muted: () => this.muted,
          ptime: this.options.ptime ?? PACKET_MS,
          onStep: (step) => this.options.onStep?.(step),
          onMessage: () => this.changed(),
        })
        this.adopt(attempt)
        break
      } catch (error) {
        attempt.close(false)
        this.attempt = null
        if (this.ended) break
        // The old connection may have come back by itself in the meantime.
        if (this.session?.healthy) {
          this.setState('connected')
          break
        }
        if (error.fatal || performance.now() - started > GIVE_UP_AFTER) {
          this.finish('failed', error)
          break
        }
        await new Promise((resolve) => {
          this.wake = resolve
          setTimeout(resolve, delay)
        })
        if (this.session?.healthy) {
          this.setState('connected')
          break
        }
      }
    }
    this.running = false
    // It may have broken again while this was finishing.
    if (this.session && !this.ended) this.checkHealth(this.session)
  }

  newSession() {
    return new Session({
      slots: this.options.maxParticipants - 1,
      track: this.track,
      onHealth: (session) => this.checkHealth(session),
      onTrack: this.options.onTrack,
    })
  }

  /** The old session keeps playing until its replacement is ready. */
  adopt(session) {
    this.session?.close(false)
    this.session = session
    this.attempt = null
    session.setMuted(this.muted)
    this.setState('connected')
  }

  checkHealth(session) {
    if (session !== this.session || this.ended) return
    if (session.healthy) {
      // Recovered by itself. Stop reconnecting, unless the server has already switched over.
      if (this.running && this.attempt && !this.attempt.joining) this.attempt.fail?.(new CallError('Not needed'))
      return
    }
    // While reconnecting, `replaced` just means the new connection took over from this one.
    if (this.running) return
    if (session.error?.fatal) return this.finish('failed', session.error)
    this.setState('reconnecting')
    this.connect()
  }

  setState(state) {
    this.state = state
    this.changed()
  }

  changed() {
    this.options.onChange?.()
  }

  finish(state, error) {
    this.ended = true
    this.error = error
    removeEventListener('online', this.retryNow)
    this.wake?.()
    this.attempt?.close(true)
    this.session?.close(true)
    this.setState(state)
  }
}
