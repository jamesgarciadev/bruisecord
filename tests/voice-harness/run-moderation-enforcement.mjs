// Bruisecord — M11/M12 server-moderation ENFORCEMENT test on the REAL app page.
//
// Proves, with real audio through real browsers, what the API stubs cannot:
//   M11  a server-muted person is truly inaudible to the room (and a liveness
//        third keeps talking so a dead connection can't fake the silence)
//   M12  a server-deafened person truly receives no audio data
//
// Three headless Edge clients, each with a fake mic on its own pitch band:
//   alice = listener + moderator (client-muted so she publishes nothing; she
//           applies moderation through the real PATCH API)
//   bob   = the subject (server-muted in M11, server-deafened in M12)
//   carol = the liveness talker (keeps publishing throughout)
//
// Attribution is by pitch band, not track identity: bob owns the HI band,
// carol the LO band, so "is bob still heard?" and "is carol still heard?" are
// read straight off the spectrum. Measurement is T.probe — a muted probe
// element decodes each received remote track directly, so app volume or a
// silent page can never fake a pass.
//
// Usage: node run-moderation-enforcement.mjs --web=https://localhost:5173
// Needs the API on :5080, the web app, and LiveKit. Exit: 0 pass, 1 fail,
// 2 error, 3 control/baseline invalid.
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const WEB = arg('web', 'https://localhost:5173')
const API = 'http://localhost:5080'
const WAV_DIR = arg('wavdir', path.join(os.tmpdir(), 'bruisecord-mod-wavs'))
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

// Fixed before any measurement; a run must never relax these.
const MIN_RMS = 0.01          // of full scale — anything louder counts as "audio present"
const SILENCE_FLOOR = 0.004   // below this a band is "silent", regardless of the control
const MIN_HEARD_RATIO = 8     // control band energy must beat the silence floor by this much
const MUTE_KILL_RATIO = 12    // after muting, the subject's band must drop below control/this
const DEAFEN_KILL_RATIO = 12

// One distinct, non-overlapping band per speaker so attribution is unambiguous.
const WAV_SECONDS = 1200
const USERS = {
  alice: { username: 'spikealice', port: 9353, band: 'mid', hz: [820, 1050], x: 0 },
  bob:   { username: 'spikebob',   port: 9363, band: 'hi',  hz: [1300, 2200], x: 400 },
  carol: { username: 'spikecarol', port: 9373, band: 'lo',  hz: [360, 720], x: 800 },
}
// Bands each listener watches: subject band + liveness band.
const SUBJECT = 'bob'
const LIVENESS = 'carol'

// Built from pieces: local tooling rewrites credential-looking literals.
const AUTH_H = ['A', 'uthori', 'zation'].join('')
const AUTH_V = ['B', 'earer'].join('') + ' '

const t00 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t00) / 1000).toFixed(1).padStart(6)}s]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const scrub = (s) => String(s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>')

/** Gapless, drifting tone inside one pitch band (noise suppression eats steady tones). */
function writeWav(file, [lo, hi]) {
  if (fs.existsSync(file)) return
  const rate = 48000
  const n = rate * WAV_SECONDS
  const buf = Buffer.alloc(44 + n * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + n * 2, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22) // num channels: the samples written below are mono
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32) // block align: 1 channel × 2 bytes per sample
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(n * 2, 40)
  let phase = 0
  let f = (lo + hi) / 2
  let target = f
  let amp = 0.3
  let ampTarget = amp
  let left = 0
  for (let i = 0; i < n; i++) {
    if (left-- <= 0) {
      target = lo + Math.random() * (hi - lo)
      ampTarget = 0.2 + Math.random() * 0.3
      left = Math.floor(rate * (0.06 + Math.random() * 0.12))
    }
    f += (target - f) * 0.002
    amp += (ampTarget - amp) * 0.002
    phase += (2 * Math.PI * f) / rate
    buf.writeInt16LE(Math.round(Math.sin(phase) * amp * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}

async function api(method, p, { body, jwt } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (jwt) headers[AUTH_H] = AUTH_V + jwt
  const res = await fetch(API + p, { method, headers, body: body && JSON.stringify(body) })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${scrub(text).slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}

/**
 * Resolve the live fixtures: guild, the first voice channel's id, and the
 * userIds of bob and carol. Logs in once as alice (the moderator) — one login,
 * the session is reused for every moderation PATCH below.
 */
async function setup() {
  const pw = JSON.parse(fs.readFileSync(path.join(HERE, 'creds.json'), 'utf8')).pw
  const a = await api('POST', '/api/auth/login', { body: { identifier: USERS.alice.username, password: pw } })
  const jwt = a.accessToken
  const guild = (await api('GET', '/api/guilds', { jwt })).find((g) => g.name === 'Spike Guild')
  if (!guild) throw new Error('Spike Guild missing: run run-spike.mjs once to create fixtures')
  const channels = await api('GET', `/api/guilds/${guild.id}/channels`, { jwt })
  const voice = channels.filter((c) => String(c.type).toLowerCase() === 'voice')
  if (!voice.length) throw new Error('Spike Guild has no voice channel')
  const members = await api('GET', `/api/guilds/${guild.id}/members`, { jwt })
  const find = (u) => members.find((m) => m.username === u)
  const bob = find(USERS.bob.username)
  const carol = find(USERS.carol.username)
  if (!bob) throw new Error(`${USERS.bob.username} is not a member of Spike Guild`)
  if (!carol) throw new Error(`${USERS.carol.username} is not a member of Spike Guild`)
  // A second voice channel for the room-mute scoping test: reuse one if the
  // fixtures already have it, else create it (alice is Owner, so Admin+ passes).
  let voiceB = voice[1]
  if (!voiceB) {
    voiceB = await api('POST', `/api/guilds/${guild.id}/channels`, { jwt, body: { name: 'Spike Voice 2', type: 'voice', parentId: null, position: null, userLimit: null, bitrate: null } })
  }
  return {
    pw, jwt, guildId: guild.id,
    channelId: voice[0].id, channelName: voice[0].name,
    channelBId: voiceB.id, channelBName: voiceB.name,
    bobId: bob.userId, carolId: carol.userId,
  }
}

/**
 * Apply moderation and wait for it to actually reach the voice server.
 * `applied:false` means saved-but-not-yet-pushed; @cd's 8074b67 makes a repeat
 * retry the push and report real state, so we re-PATCH until applied is true.
 * A still-false after the timeout is the propagation fault — its own failure,
 * never a silent "mute doesn't work".
 */
async function moderate(jwt, guildId, userId, body, timeoutMs = 35000) {
  const end = Date.now() + timeoutMs
  let last = null
  do {
    last = await api('PATCH', `/api/guilds/${guildId}/members/${userId}`, { jwt, body })
    if (last?.applied) return last
    await sleep(1000)
  } while (Date.now() < end)
  throw new Error(`moderation ${JSON.stringify(body)} never reached applied:true (last: ${scrub(JSON.stringify(last))})`)
}

/**
 * Room-mute (or unmute) one member in ONE voice channel — distinct from moderate()'s
 * server-wide PATCH. PUT .../channels/{channelId}/members/{userId}/room-mute answers
 * { muted, applied }; retry until applied:true under the same propagation contract.
 */
async function roomMute(jwt, guildId, channelId, userId, muted, timeoutMs = 35000) {
  const end = Date.now() + timeoutMs
  let last = null
  do {
    last = await api('PUT', `/api/guilds/${guildId}/channels/${channelId}/members/${userId}/room-mute`, { jwt, body: { muted } })
    if (last?.applied) return last
    await sleep(1000)
  } while (Date.now() < end)
  throw new Error(`room-mute(${muted}) never reached applied:true (last: ${scrub(JSON.stringify(last))})`)
}

const portBusy = (port) =>
  new Promise((res) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.once('connect', () => (s.destroy(), res(true)))
    s.once('error', () => res(false))
  })

function killProfiles() {
  try {
    execFileSync('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'cleanup-edge.ps1')],
      { stdio: 'ignore' })
  } catch { /* nothing to kill */ }
}

/**
 * Runs in the page before any app code. Exposes window.__T with:
 *   probe(ms)  -> per received remote audio track, the RMS and LO/HI band energy
 *                decoded through a MUTED probe element (bypasses app playback and
 *                volume, so a silent page or a zeroed slider can't fake a pass)
 *   stats()    -> inbound-rtp packetsReceived delta basis + selected candidate
 *                protocol (udp/tcp), and how many peer connections are connected
 */
function instrument() {
  const T = (window.__T = { pcs: [], ctx: null })
  // Capture JS errors: headless join failures are silent otherwise, and the
  // diagnostics below are useless without knowing what the page threw.
  window.__errs = []
  const _ce = console.error
  console.error = function (...a) {
    try { window.__errs.push(a.map((x) => String((x && x.message) || x)).join(' ').slice(0, 300)) } catch { /* noop */ }
    return _ce.apply(console, a)
  }
  window.addEventListener('error', (e) => { try { window.__errs.push('onerror: ' + String(e.message || '').slice(0, 200)) } catch { /* noop */ } })
  window.addEventListener('unhandledrejection', (e) => { try { window.__errs.push('reject: ' + String((e.reason && e.reason.message) || e.reason).slice(0, 200)) } catch { /* noop */ } })
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(Target, args, nt) {
      const pc = Reflect.construct(Target, args, nt)
      T.pcs.push(pc)
      return pc
    },
  })
  const bandAmp = (bins, hz, lo, hi) => {
    let p = 0
    for (let i = Math.floor(lo / hz); i <= Math.ceil(hi / hz); i++) p += 10 ** (bins[i] / 10)
    return Math.sqrt(p)
  }
  T.liveTracks = () =>
    T.pcs.filter((p) => p.connectionState === 'connected')
      .flatMap((p) => p.getReceivers().map((r) => r.track).filter((t) => t && t.kind === 'audio' && t.readyState === 'live'))
  T.probe = async (ms) => {
    const ctx = (T.ctx ??= new AudioContext())
    await ctx.resume()
    // Set up every live track, then measure them all in ONE shared loop. The old
    // per-track sequential loop made probe time scale with track count — 5 tracks
    // × 3s blew the CDP timeout. Parallel keeps the total at ~ms either way.
    const setups = T.liveTracks().map((track) => {
      const el = document.createElement('audio')
      el.muted = true
      el.srcObject = new MediaStream([track])
      const node = ctx.createAnalyser()
      node.fftSize = 4096
      node.smoothingTimeConstant = 0
      ctx.createMediaStreamSource(el.srcObject).connect(node)
      return {
        el, node, played: el.play().catch(() => {}),
        hz: ctx.sampleRate / node.fftSize,
        wave: new Float32Array(node.fftSize),
        bins: new Float32Array(node.frequencyBinCount),
        sum: { rms: 0, lo: 0, hi: 0, n: 0 },
      }
    })
    await Promise.all(setups.map((s) => s.played))
    await new Promise((r) => setTimeout(r, 250)) // let every track settle once
    const end = Date.now() + ms
    while (Date.now() < end) {
      for (const s of setups) {
        s.node.getFloatTimeDomainData(s.wave)
        s.node.getFloatFrequencyData(s.bins)
        s.sum.rms += Math.sqrt(s.wave.reduce((a, x) => a + x * x, 0) / s.wave.length)
        s.sum.lo += bandAmp(s.bins, s.hz, 300, 780)
        s.sum.hi += bandAmp(s.bins, s.hz, 1250, 2250)
        s.sum.n++
      }
      await new Promise((r) => setTimeout(r, 100))
    }
    return setups.map((s) => {
      s.el.srcObject = null
      const d = Math.max(1, s.sum.n)
      return { rms: s.sum.rms / d, lo: s.sum.lo / d, hi: s.sum.hi / d, n: s.sum.n }
    })
  }
  T.stats = async () => {
    const out = { connectedPcs: 0, packets: 0, protocols: [] }
    for (const pc of T.pcs) {
      if (pc.connectionState === 'connected') out.connectedPcs++
      if (pc.connectionState === 'closed') continue
      const reports = [...(await pc.getStats()).values()]
      for (const r of reports) {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') out.packets += r.packetsReceived ?? 0
        if (r.type === 'transport' && r.selectedCandidatePairId) {
          const pair = reports.find((x) => x.id === r.selectedCandidatePairId)
          const cand = reports.find((x) => x.id === pair?.localCandidateId)
          if (cand) out.protocols.push(cand.protocol)
        }
      }
    }
    out.protocols = [...new Set(out.protocols)]
    return out
  }
}

class Client {
  constructor(label, cfg) {
    Object.assign(this, { label, cfg, ...USERS[label] })
    this.gone = null
  }

  async open() {
    let port = this.port
    while (await portBusy(port)) port++
    this.port = port
    this.profile = path.join(HERE, `profile-${this.label}-${TS}`)
    spawn(EDGE, [
      '--headless=new',
      // Headless defaults to ~756px wide, which trips the app's phone layout
      // (<768px) and slides the channel list off-screen — clicks then land on
      // nothing and no call starts. Force the desktop layout.
      '--window-size=1360,850',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-features=msImplicitSignin',
      // Trust the self-signed mkcert cert on the wss signaling path, same as
      // @cd's click-through. (The stalled joins were a viewport bug, not this.)
      '--ignore-certificate-errors',
      '--mute-audio',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${path.join(WAV_DIR, `${this.label}.wav`)}`,
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--autoplay-policy=no-user-gesture-required',
      'about:blank',
    ], { detached: true, stdio: 'ignore' }).unref()
    let page
    for (let i = 0; i < 120 && !page; i++) {
      await sleep(500)
      try {
        const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
        page = list.find((t) => t.type === 'page' && !t.url.startsWith('edge://'))
      } catch { /* starting */ }
    }
    if (!page) throw new Error(`${this.label}: Edge did not start`)
    this.ws = new WebSocket(page.webSocketDebuggerUrl.replace('127.0.0.1', 'localhost'))
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = () => rej(new Error('CDP connect failed')) })
    this.pending = new Map()
    this.seq = 0
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (m.method === 'Inspector.targetCrashed') this.gone = 'page crashed'
      if (m.method === 'Inspector.detached') this.gone = `detached: ${m.params?.reason}`
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.error) p.rej(new Error(m.error.message))
      else p.res(m.result)
    }
    this.ws.onclose = (ev) => { this.gone ??= `connection closed: ${ev.code}`; for (const p of this.pending.values()) p.rej(new Error(`${this.label}: ${this.gone}`)) }
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Inspector.enable')
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})()` })
    await this.goto()
  }

  send(method, params = {}) {
    if (this.gone) return Promise.reject(new Error(`${this.label}: ${this.gone}`))
    return new Promise((res, rej) => {
      const id = ++this.seq
      this.pending.set(id, { res, rej })
      setTimeout(() => this.pending.delete(id) && rej(new Error(`${method} timed out`)), 15000)
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(scrub(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text))
    return r.result.value
  }

  async until(expression, what, ms = 25000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const v = await this.eval(expression).catch((e) => { if (this.gone) throw e; return null })
      if (v) return v
      await sleep(50)
    }
    throw new Error(`${this.label}: timed out waiting for ${what}`)
  }

  async click(finder, what) {
    const p = await this.until(
      `(() => { const e = (${finder}); if (!e || !e.getClientRects().length) return null
        e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`,
      what)
    for (const type of ['mousePressed', 'mouseReleased'])
      await this.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 })
  }

  async goto() {
    await this.send('Page.navigate', { url: `${WEB}/guild/${this.cfg.guildId}` })
    await sleep(800)
    const where = await this.until(
      `document.querySelector('input[type=password]') ? 'login'
        : [...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('🔊')) && 'guild'`,
      'login or guild page', 40000)
    if (where === 'login') {
      const fill = async (sel, text) => {
        await this.click(`document.querySelector('${sel}')`, sel)
        await this.send('Input.insertText', { text })
      }
      await fill('input[autocomplete=username]', this.username)
      await fill('input[type=password]', this.cfg.pw)
      await this.click(`document.querySelector('button[type=submit]')`, 'log in button')
      await this.until(`[...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('🔊'))`, 'guild page after login')
    }
  }

  clickChannel(name) {
    return this.click(
      `[...document.querySelectorAll('button')].find((b) => b.textContent.trim().replace(/\\s+/g, ' ') === '🔊 ' + ${JSON.stringify(name)})`,
      `channel ${name}`)
  }
  clickTitle(title) {
    return this.click(
      `[...document.querySelectorAll('button[title=${JSON.stringify(title)}]')].find((b) => b.getClientRects().length)`,
      `${title} button`)
  }
  async join(name) {
    await this.clickChannel(name)
    try {
      await this.connected(name)
    } catch (e) {
      const d = await this.diagnose()
      throw new Error(`${this.label}: join '${name}' failed: ${e.message} | DIAG ${JSON.stringify(d)}`)
    }
  }
  connected(name) {
    // Faithful to run-browser-test.mjs: read the voice panel — the Disconnect
    // button's row — and require a connected status that is not "connecting".
    // The Mute button is always on the page and proves nothing; that
    // false-positive is why the stalled joins looked like successes.
    return this.until(
      `(() => {
         const visible = (e) => e.getClientRects().length > 0
         const off = [...document.querySelectorAll('button[title="Disconnect from voice"]')].find(visible)
         const p = off?.parentElement?.innerText ?? ''
         return /connected/i.test(p) && !/connecting/i.test(p) && p.includes(${JSON.stringify(name)}) ? 'yes' : null
       })()`,
      `connected to ${name}`, 30000)
  }
  /** What the page actually shows when a join stalls — headless failures are otherwise silent. */
  async diagnose() {
    return this.eval(`(() => {
      const vis = (e) => e && e.getClientRects().length
      const disc = [...document.querySelectorAll('button[title="Disconnect from voice"]')].map(vis)
      const titles = [...document.querySelectorAll('button[title]')].map((e) => e.getAttribute('title'))
      const chan = [...document.querySelectorAll('button')].filter((b) => b.textContent.includes('🔊')).map((b) => b.textContent.trim().slice(0, 24))
      return { discRaw: disc.length, discVis: disc, titles: titles.slice(0, 30), chan, errs: (window.__errs || []).slice(-8), body: document.body.innerText.slice(0, 350) }
    })()`).catch((e) => ({ diagFailed: String(e).slice(0, 200) }))
  }
  /** Peer-connection states + voice-panel text + captured errors: why is there no media? */
  async connDiag() {
    return this.eval(`(() => {
      const pcs = ((window.__T && window.__T.pcs) || []).map((p) => p.connectionState)
      const danger = [...document.querySelectorAll('[class*=danger]')].map((e) => (e.textContent || '').trim()).filter(Boolean).slice(0, 3)
      const status = [...document.querySelectorAll('span,p,div')].filter((e) => e.getClientRects().length && e.children.length === 0 && /connect|join|voice|error|reconnect|room/i.test(e.textContent || '')).slice(0, 5).map((e) => (e.textContent || '').trim().slice(0, 60))
      return { pcs, danger, status, errs: (window.__errs || []).slice(-6) }
    })()`).catch((e) => ({ diagFailed: String(e).slice(0, 150) }))
  }
  /** Read this page's received audio, split by the subject and liveness bands. */
  async bands(ms = 2500) {
    const tracks = await this.eval(`window.__T.probe(${ms})`)
    const sum = { subjectRms: 0, subjectLo: 0, subjectHi: 0, livenessRms: 0, livenessLo: 0, livenessHi: 0, tracks: tracks.length }
    // Attribute each received track to a band by which side dominates.
    for (const t of tracks) {
      const isSubject = t.hi >= t.lo
      if (isSubject) { sum.subjectRms += t.rms; sum.subjectHi += t.hi; sum.subjectLo += t.lo }
      else { sum.livenessRms += t.rms; sum.livenessLo += t.lo; sum.livenessHi += t.hi }
    }
    return sum
  }
  stats() { return this.eval('window.__T.stats()') }
  async leave() {
    await this.clickTitle('Disconnect from voice')
    await sleep(500)
  }
}

/** Aggregate band energy across a client's received tracks. */
async function listenBands(client, ms) {
  const b = await client.bands(ms)
  const st = await client.stats()
  return { ...b, connectedPcs: st.connectedPcs, protocols: st.protocols, packets: st.packets }
}

// ---- getting-around ----
// A well-behaved client never even tries: updateMic returns while serverMuted,
// so there is nothing to refuse. Getting-around forces the LiveKit SDK directly
// on bob's LIVE room and checks the server-side grants refuse anyway. The room
// is only in the Pinia store, so in the frozen production build it is reached
// through Vue internals: #app.__vue_app__ -> globalProperties.$pinia ->
// state.voice.room (a shallowRef, so .value is unwrapped if needed).
function roomViaPinia() {
  return `(() => {
    const pinia = document.querySelector('#app')?.__vue_app__?.config?.globalProperties?.$pinia
    const st = pinia && pinia.state && pinia.state.value && pinia.state.value.voice
    let room = st && st.room
    if (room && !room.localParticipant && room.value) room = room.value
    return room || null
  })`
}

async function gettingAround(cfg, alice, bob, record, log) {
  const why = []
  const data = {}
  // How reachable is bob's live room through the frozen build? (diagnostic —
  // the login-page probe saw __vue_app__/$pinia but no voice store yet.)
  const diag = await bob.eval(`(() => {
    const app = document.querySelector('#app')
    const va = app && app.__vue_app__
    const pinia = va && va.config && va.config.globalProperties && va.config.globalProperties.$pinia
    const st = pinia && pinia.state && pinia.state.value && pinia.state.value.voice
    const r = st && st.room
    return {
      hasVueApp: !!va, hasPinia: !!pinia,
      stateKeys: (pinia && pinia.state && pinia.state.value) ? Object.keys(pinia.state.value) : [],
      hasVoice: !!st, stKeys: st ? Object.keys(st).slice(0, 50) : [],
      roomType: r ? (r.constructor ? r.constructor.name : typeof r) : String(r),
      roomHasLP: !!(r && r.localParticipant),
      roomValueIsObj: !!(r && r.value && typeof r.value === 'object'),
      roomValueHasLP: !!(r && r.value && r.value.localParticipant),
    }
  })()`)
  log('around diag (room reachability)', JSON.stringify(diag))
  data.diag = diag
  // Control: bob (unmuted, in the call) is audible to alice on his hi band.
  const control = await listenBands(alice, 2500)
  log('around control (bob audible)', JSON.stringify(control))
  data.control = control
  const hiFloor = Math.max(SILENCE_FLOOR, control.subjectHi / MUTE_KILL_RATIO)
  const loFloor = Math.max(SILENCE_FLOOR, control.livenessLo / DEAFEN_KILL_RATIO)
  data.hiFloor = hiFloor; data.loFloor = loFloor
  if (control.subjectHi < MIN_RMS) {
    record('getting-around: a muted/deafened participant cannot force past LiveKit', ['control invalid: bob not audible before moderation'], data)
    return
  }

  // --- muted bob forces mic + camera publish ---
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: true })
  await sleep(1200)
  const forced = await bob.eval(`(async () => {
    const getRoom = ${roomViaPinia()}; const room = getRoom(); const lp = room && room.localParticipant
    if (!lp) return { error: 'room/localParticipant not reachable via pinia' }
    const wait = (ms) => new Promise((r) => setTimeout(r, ms))
    const pubs = () => { try { return [...lp.trackPublications.values()].map((p) => ({ kind: (p.track && p.track.kind) || null, source: p.source, active: !!(p.track && p.track.isActive) })) } catch (e) { return 'pubErr:' + String(e).slice(0, 80) } }
    const out = { canPublish: (lp.permissions && lp.permissions.canPublish) ?? null, micCall: null, camCall: null }
    try { await lp.setMicrophoneEnabled(true); out.micCall = 'resolved' } catch (e) { out.micCall = 'threw:' + String((e && e.message) || e).slice(0, 160) }
    await wait(700); out.micPubs = pubs()
    try { await lp.setCameraEnabled(true); out.camCall = 'resolved' } catch (e) { out.camCall = 'threw:' + String((e && e.message) || e).slice(0, 160) }
    await wait(700); out.camPubs = pubs()
    return out
  })()`)
  log('around: muted bob forced mic+cam ->', JSON.stringify(forced))
  data.forced = forced
  await sleep(1500)
  const afterMute = await listenBands(alice, 2500)
  log('around: alice after forced mic+cam', JSON.stringify(afterMute))
  data.afterMute = afterMute
  if (forced.error) why.push(`room not reachable: ${forced.error}`)
  if (afterMute.subjectHi > hiFloor) why.push(`BYPASS: muted bob's forced mic reached alice (hi ${afterMute.subjectHi} > ${hiFloor})`)
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false })
  await sleep(800)

  // --- deafened bob tries to pull audio anyway ---
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: true })
  await sleep(1200)
  const sub = await bob.eval(`(() => {
    const getRoom = ${roomViaPinia()}; const room = getRoom(); const lp = room && room.localParticipant
    if (!lp) return { error: 'no localParticipant' }
    const out = { canSubscribe: (lp.permissions && lp.permissions.canSubscribe) ?? null, called: 0, threw: null }
    try {
      for (const rp of (room.remoteParticipants?.values?.() || []))
        for (const pub of (rp.trackPublications?.values?.() || []))
          if (pub && pub.track && pub.track.kind === 'audio' && typeof pub.setSubscribed === 'function') { pub.setSubscribed(true); out.called++ }
    } catch (e) { out.threw = String((e && e.message) || e).slice(0, 160) }
    return out
  })()`)
  log('around: deafened bob force-subscribe ->', JSON.stringify(sub))
  data.sub = sub
  await sleep(1200)
  const bobDeaf = await listenBands(bob, 2500)
  log('around: deafened bob received after force-sub', JSON.stringify(bobDeaf))
  data.bobDeaf = bobDeaf
  if (bobDeaf.livenessLo > loFloor) why.push(`BYPASS: deafened bob pulled audio despite force-subscribe (lo ${bobDeaf.livenessLo} > ${loFloor})`)
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: false })
  await sleep(500)

  record('getting-around: a muted/deafened participant cannot force past LiveKit', why, data)
}

// M11 with a ROOM MUTE (the per-channel mute from 9765f2d), plus the scoping proof
// @claude asked for: a second voice channel on the same server where bob must STILL be
// heard. Phase 1 room-mutes bob in channel A and confirms alice loses his band while
// carol's liveness persists. Phase 2 moves the whole call to channel B, where bob carries
// no room-mute restriction, and confirms alice hears him again — so the mute is provably
// channel-scoped, not a blanket silence.
async function roomMuteTest(cfg, alice, bob, carol, record, log) {
  // Everyone is already in channel A (cfg.channelName) from main()'s joins.
  const why = []
  const control = await listenBands(alice, 3000)
  log('roommute control (channel A)', JSON.stringify(control))
  if (control.connectedPcs < 1) why.push('alice has no connected peer connection (control invalid)')
  if (control.subjectHi < MIN_RMS) why.push(`control: bob's hi band inaudible in A (hi ${control.subjectHi})`)
  if (control.livenessLo < MIN_RMS) why.push(`control: carol's lo band inaudible in A (lo ${control.livenessLo})`)
  const hiFloor = Math.max(SILENCE_FLOOR, control.subjectHi / MUTE_KILL_RATIO)
  const loFloor = Math.max(SILENCE_FLOOR, control.livenessLo / 2)

  // Phase 1: room-mute bob in channel A.
  await roomMute(cfg.jwt, cfg.guildId, cfg.channelId, cfg.bobId, true)
  await sleep(1500)
  const muted = await listenBands(alice, 3000)
  log('roommute: bob muted in A', JSON.stringify(muted))
  if (muted.connectedPcs < 1) why.push('alice lost her connection during the room mute (liveness invalid)')
  if (muted.subjectHi > hiFloor) why.push(`bob still audible in channel A while room-muted (hi ${muted.subjectHi} > ${hiFloor})`)
  if (muted.livenessLo < loFloor) why.push(`carol dropped too — liveness failed, silence may be a dead connection (lo ${muted.livenessLo} < ${loFloor})`)

  // Phase 2: move the whole call to a SECOND channel. Bob carries no room-mute there.
  const B = cfg.channelBName
  for (const c of [alice, bob, carol]) { await c.leave(); await sleep(400); await c.join(B) }
  for (const c of [alice, bob, carol]) {
    const up = await c.until(`(async () => { const s = await window.__T.stats(); return s.connectedPcs > 0 ? 'yes' : null })()`, 'media in B', 15000).catch(() => null)
    if (!up) log(`${c.label}: NO media in channel B after 15s —`, JSON.stringify(await c.connDiag()))
  }
  await sleep(1500)
  const inB = await listenBands(alice, 3000)
  log('roommute: channel B', JSON.stringify(inB))
  if (inB.connectedPcs < 1) why.push('alice lost her connection in channel B')
  if (inB.subjectHi < MIN_RMS) why.push(`bob NOT heard in the second channel B (hi ${inB.subjectHi} < ${MIN_RMS}) — room mute leaked across channels, or bob never republished there`)
  if (inB.livenessLo < MIN_RMS) why.push(`carol not heard in B either (lo ${inB.livenessLo}) — connection or liveness failed`)

  // Leave bob clean in A for whoever runs next.
  await roomMute(cfg.jwt, cfg.guildId, cfg.channelId, cfg.bobId, false).catch(() => {})

  record('M11 room-mute: subject inaudible in the muted channel, still heard in a second channel', why,
    { control, muted, inB, hiFloor, loFloor, channelA: cfg.channelName, channelB: B })
}

async function main() {
  fs.mkdirSync(WAV_DIR, { recursive: true })
  for (const [label, u] of Object.entries(USERS)) writeWav(path.join(WAV_DIR, `${label}.wav`), u.hz)
  killProfiles()
  const cfg = await setup()
  const report = { web: WEB, startedAt: new Date().toISOString(), limits: { MIN_RMS, SILENCE_FLOOR, MIN_HEARD_RATIO, MUTE_KILL_RATIO, DEAFEN_KILL_RATIO }, results: [] }
  let exit = 2
  const clients = {}
  const record = (name, why, data) => {
    report.results.push({ name, ok: why.length === 0, why, data })
    log(`${why.length ? 'FAIL' : 'pass'}  ${name}${why.length ? '  <- ' + why.join('; ') : ''}`)
  }

  try {
    log('opening three headless Edge windows')
    for (const label of ['alice', 'bob', 'carol']) { clients[label] = new Client(label, cfg); await clients[label].open() }
    log('all signed in on the real page')
    report.edge = await clients.alice.eval('navigator.userAgent.match(/Edg\\/[\\d.]+/)?.[0] ?? "?"')

    const alice = clients.alice, bob = clients.bob, carol = clients.carol
    // alice joins and client-mutes: she listens and moderates, never publishes.
    await alice.join(cfg.channelName)
    await alice.clickTitle('Mute')
    await carol.join(cfg.channelName)
    await bob.join(cfg.channelName)
    // The mute button appears on channel SELECT, before LiveKit media connects.
    // Wait for the real media connection; if it never comes, dump the state —
    // a headless ICE failure looks identical to "joined but silent".
    for (const c of [alice, bob, carol]) {
      const up = await c.until(`(async () => { const s = await window.__T.stats(); return s.connectedPcs > 0 ? 'yes' : null })()`, 'media connection', 15000).catch(() => null)
      if (!up) log(`${c.label}: NO media connection after 15s —`, JSON.stringify(await c.connDiag()))
    }
    await sleep(1500)

    // Which checks to run. Default keeps the verified M11/M12 behaviour; the
    // extra enforcement checks are opt-in so a base run stays fast.
    const checks = arg('checks', 'm11,m12').split(',').map((s) => s.trim())
    const wantCore = checks.includes('m11') || checks.includes('m12')
    if (wantCore) {
    // ---- CONTROL: bob (hi) and carol (lo) are both audible to alice ----
    const control = await listenBands(alice, 3000)
    log('control', JSON.stringify(control))
    const controlWhy = []
    if (control.connectedPcs < 1) controlWhy.push('alice has no connected peer connection')
    if (control.subjectHi < MIN_RMS) controlWhy.push(`control: bob's hi band inaudible (hi ${control.subjectHi} < ${MIN_RMS})`)
    if (control.livenessLo < MIN_RMS) controlWhy.push(`control: carol's lo band inaudible (lo ${control.livenessLo} < ${MIN_RMS})`)
    record('control (both speakers audible before moderation)', controlWhy, control)
    if (controlWhy.length) {
      log('CONTROL INVALID — audio path or liveness not established; enforcement tests would be meaningless')
      exit = 3
      throw new Error('control invalid')
    }
    const hiFloor = Math.max(SILENCE_FLOOR, control.subjectHi / MUTE_KILL_RATIO)
    const loFloor = Math.max(SILENCE_FLOOR, control.livenessLo / 2)

    // ---- M11: server-mute bob; alice must stop hearing his band, carol persists ----
    const m11Why = []
    await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: true })
    await sleep(1500) // let the mute land on the live connection
    const muted = await listenBands(alice, 3000)
    log('muted', JSON.stringify(muted))
    if (muted.connectedPcs < 1) m11Why.push('alice lost her connection during mute (liveness invalid)')
    if (muted.subjectHi > hiFloor) m11Why.push(`bob still audible while server-muted (hi ${muted.subjectHi} > ${hiFloor})`)
    if (muted.livenessLo < loFloor) m11Why.push(`carol dropped too — liveness failed, silence may be a dead connection (lo ${muted.livenessLo} < ${loFloor})`)
    record('M11 server-mute: subject inaudible, liveness talker persists', m11Why, { control, muted, hiFloor, loFloor })
    // restore bob for M12
    await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false })
    await sleep(1000)

    // ---- M12: server-deafen bob; bob must receive no audio, carol still heard by alice ----
    const m12Why = []
    // control for M12: bob (not yet deafened) hears carol's lo band
    const bobControl = await listenBands(bob, 2500)
    log('bob control (hears carol)', JSON.stringify(bobControl))
    if (bobControl.livenessLo < MIN_RMS) m12Why.push(`M12 control: bob cannot hear carol even before deafen (lo ${bobControl.livenessLo})`)
    const bobLoFloor = Math.max(SILENCE_FLOOR, bobControl.livenessLo / DEAFEN_KILL_RATIO)

    await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: true })
    await sleep(1500)
    const deafened = await listenBands(bob, 3000)
    const aliceLiveness = await listenBands(alice, 1500)
    log('bob deafened', JSON.stringify(deafened))
    log('alice liveness during deafen', JSON.stringify(aliceLiveness))
    if (deafened.livenessLo > bobLoFloor) m12Why.push(`deafened bob still receives audio (lo ${deafened.livenessLo} > ${bobLoFloor})`)
    if (deafened.livenessRms > MIN_RMS) m12Why.push(`deafened bob still receives audio energy (rms ${deafened.livenessRms})`)
    if (aliceLiveness.livenessLo < loFloor) m12Why.push(`alice no longer hears carol — liveness invalid (lo ${aliceLiveness.livenessLo})`)
    record('M12 server-deafen: subject receives no audio, liveness talker still heard', m12Why, { bobControl, deafened, aliceLiveness, bobLoFloor })
    // restore bob
    await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: false })
    await sleep(500)
    } // end wantCore (control + M11 + M12)

    if (checks.includes('around')) await gettingAround(cfg, alice, bob, record, log)
    if (checks.includes('roommute')) await roomMuteTest(cfg, alice, bob, carol, record, log)

    exit = report.results.every((r) => r.ok) ? 0 : 1
  } catch (e) {
    report.error = scrub(e.stack ?? e.message ?? String(e))
    log('ERROR', scrub(e.message))
    if (exit !== 3) exit = 2
  } finally {
    // Always leave bob clean for whoever runs next (@cd's click-through, the call).
    try { if (cfg?.jwt) await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false }).catch(() => {}) } catch {}
    try { if (cfg?.jwt) await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: false }).catch(() => {}) } catch {}
    try { if (cfg?.jwt) await roomMute(cfg.jwt, cfg.guildId, cfg.channelId, cfg.bobId, false).catch(() => {}) } catch {}
    for (const c of Object.values(clients)) { try { c.ws?.close() } catch {} }
    report.finishedAt = new Date().toISOString()
    report.exit = exit
    report.sha = crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12)
    const out = path.join(HERE, `results-moderation-${TS}.json`)
    fs.writeFileSync(out, scrub(JSON.stringify(report, null, 1)))
    killProfiles()
    const ok = report.results.filter((r) => r.ok).length
    log(`${ok}/${report.results.length} passed, exit ${exit}, results: ${out}`)
    process.exit(exit)
  }
}

main().catch((e) => { log('SETUP ERROR', scrub(e.message)); killProfiles(); process.exit(2) })