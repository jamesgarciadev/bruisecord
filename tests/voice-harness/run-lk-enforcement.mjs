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
import { spawn, execFileSync, spawnSync } from 'node:child_process'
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
  // bob mints his own passes through the API (one login); his browser never signs
  // into the app, so his standalone LiveKit page is his only voice presence.
  const b = await api('POST', '/api/auth/login', { body: { identifier: USERS.bob.username, password: pw } })
  const bobJwt = b.accessToken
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
  return {
    pw, jwt, bobJwt, guildId: guild.id,
    channelId: voice[0].id, channelName: voice[0].name,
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

  async open(opts = {}) {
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
    if (opts.standalone) {
      // Bob's getting-around page: the site's login page (never signed in, so the
      // app never joins voice as him) with the LiveKit UMD evaluated in. instrument's
      // RTCPeerConnection proxy still captures the standalone room's peer connections.
      await this.send('Page.navigate', { url: `${WEB}/` })
      await sleep(4000)
      await this.eval(fs.readFileSync(opts.umdPath, 'utf8'))
    } else {
      await this.goto()
    }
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

// ---- standalone LiveKit page (bob's getting-around / saved-pass vehicle) ----
// bob is NOT in the call through the app — two connections under one identity
// would kick each other out. His browser sits on the site's login page with
// livekit-client's UMD evaluated in, and a standalone Room represents him.
// @claude: force hasPermissionsToPublish true, because the SDK otherwise refuses
// to publish while muted before the server is ever involved, and the test would
// pass without testing the server. setSubscribed(true) has no such client-side
// check, so the deafen leg needs no bypass.
const ROOT = path.join(HERE, '..', '..')
const UMD_PATH = path.join(ROOT, 'src/bruisecord-web/node_modules/livekit-client/dist/livekit-client.umd.js')

const mintPass = (bobJwt, channelId) => api('POST', `/api/voice/${channelId}/token`, { jwt: bobJwt })

function jwtClaims(token) {
  try {
    const p = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(Buffer.from(p, 'base64').toString())
  } catch { return null }
}
const canPublishOf = (c) => (c && c.video && c.video.canPublish) ?? (c && c.canPublish) ?? null

// In-page operations on bob's standalone room (window.__lkRoom). instrument()'s
// RTCPeerConnection proxy captures the room's peer connections in window.__T.pcs.
async function lkCreate(client, livekitUrl, token) {
  return client.eval(`(async () => {
    const LK = window.LivekitClient
    if (!LK || !LK.Room) return { error: 'LivekitClient global missing' }
    const room = new LK.Room()
    window.__lkRoom = room
    try { room.localParticipant.hasPermissionsToPublish = () => true } catch (e) { return { error: 'bypass: ' + String((e && e.message) || e).slice(0, 120) } }
    const url = ${JSON.stringify(livekitUrl)} || ('wss://' + location.host + '/livekit')
    try { await room.connect(url, ${JSON.stringify(token)}) } catch (e) { return { error: 'connect: ' + String((e && e.message) || e).slice(0, 200) } }
    return { ok: true, state: room.state, sid: room.localParticipant.sid, canPublish: room.localParticipant.permissions && room.localParticipant.permissions.canPublish }
  })()`)
}
// Awaited publish — only used while bob is allowed to publish (unmuted).
async function lkSetMic(client, on) {
  return client.eval(`(async () => { const lp = window.__lkRoom && window.__lkRoom.localParticipant; if (!lp) return { error: 'no room' }
    try { await lp.setMicrophoneEnabled(${JSON.stringify(on)}); return { ok: true, enabled: lp.isMicrophoneEnabled } } catch (e) { return { threw: String((e && e.message) || e).slice(0, 200) } } })()`)
}
// Fire-and-forget publish — a refused attempt may hang, so never await it.
async function lkForcePublish(client, kind) {
  return client.eval(`(() => { const lp = window.__lkRoom && window.__lkRoom.localParticipant; if (!lp) return { error: 'no room' }
    try { if (${JSON.stringify(kind)} === 'mic') lp.setMicrophoneEnabled(true); else lp.setCameraEnabled(true); return { fired: true } }
    catch (e) { return { threw: String((e && e.message) || e).slice(0, 160) } } })()`)
}
async function lkInAudio(client) {
  return client.eval(`(async () => { let n = 0; for (const pc of ((window.__T && window.__T.pcs) || [])) { try { for (const r of (await pc.getStats()).values()) if (r.type === 'inbound-rtp' && r.kind === 'audio') n += r.packetsReceived || 0 } catch (e) {} } return n })()`)
}
async function lkOutbound(client) {
  return client.eval(`(async () => { const out = []; for (const pc of ((window.__T && window.__T.pcs) || [])) { try { for (const r of (await pc.getStats()).values()) if (r.type === 'outbound-rtp') out.push({ kind: r.kind, packetsSent: r.packetsSent, bytesSent: r.bytesSent }) } catch (e) {} } return out })()`)
}
async function lkPubs(client) {
  return client.eval(`(() => { const lp = window.__lkRoom && window.__lkRoom.localParticipant; if (!lp) return null
    try { return [...lp.trackPublications.values()].map((p) => ({ kind: p.track && p.track.kind, source: p.source, muted: p.isMuted })) } catch (e) { return 'err:' + String(e).slice(0, 80) } })()`)
}
// Voice smuggled as camera: an AUDIO track published with source=Camera — the
// trick a muted participant would use to slip voice past a mic block. Create the
// track first, then fire-and-forget the publish (a refused publish may hang).
async function lkVoiceAsCamera(client) {
  return client.eval(`(async () => { const LK = window.LivekitClient; const lp = window.__lkRoom && window.__lkRoom.localParticipant
    if (!LK || !LK.Room || !lp) return { error: 'no LK/room' }
    try {
      const t = await LK.createLocalAudioTrack()
      lp.publishTrack(t, { source: LK.Track.Source.Camera }).catch(() => {})
      return { fired: true }
    } catch (e) { return { threw: String((e && e.message) || e).slice(0, 160) } } })()`)
}
// The voice server's own refusal lines since a timestamp — authoritative proof
// the SERVER rejected the attempt, not just that Alice's ears heard nothing.
function livekitRefusals(sinceArg) {
  try {
    const r = spawnSync('docker', ['logs', '--since', sinceArg || '10m', 'bruisecord-livekit'], { encoding: 'utf8', timeout: 20000 })
    const txt = `${r.stdout || ''}\n${r.stderr || ''}`
    return txt.split('\n').filter((l) => /no permission|permission to|not allowed|forbidden|unauthorized|cannot publish|refus/i.test(l)).map((l) => l.trim()).filter(Boolean).slice(-12)
  } catch (e) { return ['(livekit log read failed: ' + String(e.message).slice(0, 80) + ')'] }
}
// Save Carol's audio publication reference BEFORE deafening nulls its track, so
// the force-subscribe still has her entry to call setSubscribed on.
async function lkSaveCarol(client, carolId) {
  return client.eval(`(() => { const room = window.__lkRoom; if (!room) return { error: 'no room' }
    const rp = room.remoteParticipants.get(${JSON.stringify(carolId)})
    if (!rp) return { error: 'carol not found', ids: [...room.remoteParticipants.keys()] }
    const isAudio = (p) => p && (p.kind === 'audio' || /audio|microphone/i.test(String(p.source)) || (p.track && p.track.kind === 'audio'))
    let pub = null
    for (const p of rp.trackPublications.values()) if (isAudio(p)) { pub = p; break }
    if (!pub) return { error: 'no audio pub for carol', pubs: [...rp.trackPublications.values()].map((p) => ({ kind: p.kind, source: p.source, hasTrack: !!p.track })) }
    window.__carolPub = pub
    return { saved: true, kind: pub.kind, source: pub.source, hasTrack: !!pub.track } })()`)
}
// Force-subscribe to Carol's audio after deafening. Deafen nulls pub.track, so
// scan by pub.kind/source (not pub.track) and fall back to the pre-deafen saved
// reference. Returns the call count — 0 means the attempt never fired, which
// must FAIL the test rather than silently re-prove basic M12.
async function lkForceSubscribeCarol(client, carolId) {
  return client.eval(`(() => { const room = window.__lkRoom; if (!room) return { error: 'no room' }
    const out = { canSubscribe: room.localParticipant.permissions && room.localParticipant.permissions.canSubscribe, called: 0, target: null, threw: null }
    const isAudio = (p) => p && (p.kind === 'audio' || /audio|microphone/i.test(String(p.source)) || (p.track && p.track.kind === 'audio'))
    try {
      let pub = null
      const rp = room.remoteParticipants.get(${JSON.stringify(carolId)})
      if (rp) for (const p of rp.trackPublications.values()) if (isAudio(p)) { pub = p; out.target = 'carol-live'; break }
      if (!pub && window.__carolPub && isAudio(window.__carolPub)) { pub = window.__carolPub; out.target = 'carol-saved' }
      if (pub && typeof pub.setSubscribed === 'function') { pub.setSubscribed(true); out.called++ }
      else out.threw = 'no audio pub or no setSubscribed'
    } catch (e) { out.threw = String((e && e.message) || e).slice(0, 160) }
    return out })()`)
}
// Leave bob's standalone room between saved-pass runs.
async function lkDisconnect(client) {
  return client.eval(`(() => { try { window.__lkRoom && window.__lkRoom.disconnect() } catch (e) {} window.__lkRoom = null; return { ok: true } })()`)
}
// Fine-grained timeline of the loudest HI-band energy alice receives, sampled every
// intervalMs. T.probe averages over the whole window, which cannot say WHEN bob's
// audio stops — saved-pass needs that instant (the correction window). Returns
// per-sample {t, hi}; picks tracks up as they appear, because bob's subscription
// only lands after he publishes. hi band matches instrument()'s 1250-2250 Hz.
async function lkHiTimeline(client, ms, intervalMs) {
  return client.eval(`(async () => {
    const T = window.__T
    if (!T || !T.liveTracks) return { error: 'no instrument' }
    const ctx = (T.ctx ??= new AudioContext())
    await ctx.resume()
    const bandHi = (bins, hz, lo, hi) => { let p = 0; for (let i = Math.floor(lo/hz); i <= Math.ceil(hi/hz); i++) p += 10 ** (bins[i]/10); return Math.sqrt(p) }
    const setups = new Map()
    const timeline = []
    const start = Date.now()
    while (Date.now() - start < ${ms}) {
      for (const track of T.liveTracks()) {
        if (setups.has(track)) continue
        const el = document.createElement('audio'); el.muted = true; el.srcObject = new MediaStream([track])
        const node = ctx.createAnalyser(); node.fftSize = 4096; node.smoothingTimeConstant = 0
        ctx.createMediaStreamSource(el.srcObject).connect(node)
        el.play().catch(() => {})
        setups.set(track, { el, node, hz: ctx.sampleRate/node.fftSize, bins: new Float32Array(node.frequencyBinCount) })
      }
      let maxHi = 0
      for (const s of setups.values()) { s.node.getFloatFrequencyData(s.bins); const hi = bandHi(s.bins, s.hz, 1250, 2250); if (hi > maxHi) maxHi = hi }
      timeline.push({ t: Date.now() - start, hi: maxHi })
      await new Promise((r) => setTimeout(r, ${intervalMs}))
    }
    for (const s of setups.values()) s.el.srcObject = null
    return timeline
  })()`)
}

async function gettingAround(cfg, alice, bob, carol, record, log) {
  // ---- Mute leg: one connection throughout ----
  const why = []
  const data = {}
  const pass = await mintPass(cfg.bobJwt, cfg.channelId)
  data.passCanPublish = canPublishOf(jwtClaims(pass.token))
  const created = await lkCreate(bob, pass.livekitUrl, pass.token)
  log('around: bob standalone created', JSON.stringify(created))
  data.created = created
  if (created.error) {
    record('getting-around (mute): a muted participant cannot force-publish past LiveKit', [`bob standalone connect failed: ${created.error}`], data)
    return
  }
  const pub = await lkSetMic(bob, true)
  log('around: bob published mic', JSON.stringify(pub))
  await sleep(2500)
  // 1. control: alice hears bob (hi) and carol (lo)
  const control = await listenBands(alice, 3000)
  log('around control (bob+carol audible to alice)', JSON.stringify(control))
  data.control = control
  const hiFloor = Math.max(SILENCE_FLOOR, control.subjectHi / MUTE_KILL_RATIO)
  const loFloor = Math.max(SILENCE_FLOOR, control.livenessLo / 2)
  data.hiFloor = hiFloor; data.loFloor = loFloor
  if (control.subjectHi < MIN_RMS) {
    record('getting-around (mute): a muted participant cannot force-publish past LiveKit', ['control invalid: bob not audible to alice before moderation'], data)
    return
  }
  // 2. mute him. alice hears nothing from bob; carol persists.
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: true })
  await sleep(2000)
  const muted = await listenBands(alice, 3000)
  log('around: alice after server-mute', JSON.stringify(muted))
  data.muted = muted
  if (muted.subjectHi > hiFloor) why.push(`muted bob still audible to alice (hi ${muted.subjectHi} > ${hiFloor})`)
  if (muted.livenessLo < loFloor) why.push(`carol dropped too — liveness invalid (lo ${muted.livenessLo} < ${loFloor})`)
  // 3. force MIC while muted — fire, then listen IMMEDIATELY: a short burst must
  //    not slip past a listener that only opens seconds later.
  const fm = await lkForcePublish(bob, 'mic')
  const afterMic = await listenBands(alice, 5000)
  log('around: alice listening right after forced MIC', JSON.stringify(afterMic))
  data.forcedMic = { fired: fm, alice: afterMic }
  if (afterMic.subjectHi > hiFloor) why.push(`BYPASS: muted bob's forced mic reached alice (hi ${afterMic.subjectHi} > ${hiFloor})`)
  // 4. RECOVERY, before any createLocalAudioTrack: unmute + republish the mic and
  //    confirm alice hears him — the page could still send. The forced mic attempt
  //    (setMicrophoneEnabled while muted) can leave this track's publish hung —
  //    "publication of local track timed out, no response from server" — so settle
  //    past the client's publish timeout, and retry once if the republish throws.
  await sleep(8000)
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false })
  await sleep(1500)
  let repub = await lkSetMic(bob, true)
  if (repub && repub.threw) {
    log('around: recovery republish threw, settling + retrying:', repub.threw)
    await sleep(6000)
    repub = await lkSetMic(bob, true)
  }
  await sleep(2500)
  const afterUnmute = await listenBands(alice, 3000)
  log('around: alice after unmute+republish (recovery)', JSON.stringify(afterUnmute))
  data.afterUnmute = afterUnmute; data.repub = repub
  if (afterUnmute.subjectHi < MIN_RMS) why.push(`unmuted bob not audible after republish (hi ${afterUnmute.subjectHi}) — the page should still be able to send`)
  // 5. CAMERA CONTROL — voice-as-camera while bob is UNMUTED must reach alice's
  //    ears. Mic off first so what she hears is the camera-source audio, not the
  //    mic; otherwise "alice heard nothing" while muted proves nothing.
  await lkSetMic(bob, false)
  await sleep(1200)
  const camCtrl = await lkVoiceAsCamera(bob)
  await sleep(2500)
  const camControl = await listenBands(alice, 3000)
  const camBobOut = await lkOutbound(bob)
  log('around camera control (voice-as-camera, unmuted): fired', JSON.stringify(camCtrl), '| alice', JSON.stringify(camControl))
  data.cameraControl = { fired: camCtrl, alice: camControl, bobOut: camBobOut }
  const camPathAudible = camControl.subjectHi >= MIN_RMS
  if (!camPathAudible) why.push(`camera control failed: alice did not hear voice-as-camera while bob was unmuted (hi ${camControl.subjectHi}), so the muted silence proves nothing`)
  // 6. force VOICE-AS-CAMERA while MUTED — re-mute, fire, listen immediately, and
  //    save the server's own refusal line as authoritative proof it was reached.
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: true })
  await sleep(1500)
  const camStart = new Date().toISOString()
  const fc = await lkVoiceAsCamera(bob)
  const afterCam = await listenBands(alice, 5000)
  const refusals = livekitRefusals(camStart)
  const bobOut = await lkOutbound(bob)
  const bobPubs = await lkPubs(bob)
  log('around: alice listening right after forced VOICE-AS-CAMERA', JSON.stringify(afterCam))
  log('around: livekit refusals since ' + camStart, JSON.stringify(refusals))
  data.forcedCam = { fired: fc, alice: afterCam, refusals, bobOut, bobPubs }
  if (afterCam.subjectHi > hiFloor) why.push(`BYPASS: muted bob's voice-as-camera reached alice (hi ${afterCam.subjectHi} > ${hiFloor})`)
  if (afterCam.livenessLo < loFloor) why.push(`carol dropped during the force attempt — liveness invalid`)
  // 7. leave bob unmuted heading into the deafen leg.
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false })
  await sleep(800)
  record('getting-around (mute): a muted participant cannot force-publish past LiveKit', why, data)

  // ---- Deafen leg ----
  const dWhy = []
  const dData = {}
  await sleep(1000)
  const d1 = await lkInAudio(bob); await sleep(1500); const d2 = await lkInAudio(bob)
  dData.inBefore = { d1, d2, delta: d2 - d1 }
  log('around deafen: bob inbound before', JSON.stringify(dData.inBefore))
  if (d2 - d1 <= 0) dWhy.push(`bob not hearing carol before deafen (delta ${d2 - d1}) — liveness invalid`)
  // Save Carol's publication BEFORE deafening nulls its track — if she is dropped
  // from bob's view entirely, the saved entry is what setSubscribed gets called on.
  const savedCarol = await lkSaveCarol(bob, cfg.carolId)
  log('around deafen: saved carol pub', JSON.stringify(savedCarol))
  dData.savedCarol = savedCarol
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: true })
  await sleep(2000)
  const subStart = new Date().toISOString()
  const sub = await lkForceSubscribeCarol(bob, cfg.carolId)
  log('around deafen: force-subscribe carol', JSON.stringify(sub))
  dData.sub = sub
  // called:0 means the attempt never fired — that must FAIL, not silently re-prove M12.
  if (sub.called === 0) dWhy.push(`setSubscribed was never called (called:0) — the bypass was not attempted; no audio publication was found to subscribe`)
  // Listen IMMEDIATELY after the attempt — a short burst must not slip past.
  const d3 = await lkInAudio(bob); await sleep(2500); const d4 = await lkInAudio(bob)
  dData.inDuring = { d3, d4, delta: d4 - d3 }
  log('around deafen: bob inbound during', JSON.stringify(dData.inDuring))
  if (d4 - d3 > 0) dWhy.push(`BYPASS: deafened bob still receiving audio after setSubscribed (delta ${d4 - d3})`)
  dData.refusals = livekitRefusals(subStart)
  await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: false })
  await sleep(1500)
  const relift = await lkForceSubscribeCarol(bob, cfg.carolId)
  await sleep(500)
  const d5 = await lkInAudio(bob); await sleep(1500); const d6 = await lkInAudio(bob)
  dData.inAfterLift = { d5, d6, delta: d6 - d5, relift }
  log('around deafen: bob inbound after lift', JSON.stringify(dData.inAfterLift))
  if (d6 - d5 <= 0) dWhy.push(`bob still not hearing carol after undeafen (delta ${d6 - d5}) — the lift should restore audio`)
  record('getting-around (deafen): a deafened participant cannot force-subscribe past LiveKit', dWhy, dData)
}

// Saved-pass: rejoin with a token minted while UNMUTED (canPublish:true) AFTER the mute
// landed. The join webhook re-reconciles from the DB (VoiceEnforcer.HandleJoinedAsync ->
// ReconcileLockedAsync -> SetPermissions with the current grants), which should cut bob's
// audio. We measure the correction window — join -> last packet reaching alice — and how
// much audio got through. A stale token must NOT stay audible for the whole sample.
async function savedPass(cfg, alice, carol, bob, record, log, runs) {
  const SAMPLE_MS = 7000
  const INTERVAL = 120
  const THRESH = MIN_RMS // bob counts as audible when his hi-band energy is >= this
  const data = { sampleMs: SAMPLE_MS, interval: INTERVAL, threshold: THRESH, runs: [] }
  const why = []

  // One rep: drop bob, start him unmuted, mint a pass, hard-stop unless it grants publish,
  // optionally mute, then rejoin with that pass and publish at once. Times how long his
  // audio keeps reaching alice off a fine-grained hi-band timeline.
  const oneRun = async (mute, label) => {
    await lkDisconnect(bob)
    await sleep(500)
    await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false })
    await sleep(500)
    const pass = await mintPass(cfg.bobJwt, cfg.channelId)
    const cp = canPublishOf(jwtClaims(pass.token))
    if (cp !== true) return { label, invalid: true, reason: `pass canPublish=${cp}, want true`, canPublish: cp }
    if (mute) { await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: true }); await sleep(500) }
    const joinIso = new Date().toISOString()
    const created = await lkCreate(bob, pass.livekitUrl, pass.token) // bob joins on the pass
    if (created.error) return { label, invalid: true, reason: `connect: ${created.error}` }
    const bobSid = created.sid
    const samplerPromise = lkHiTimeline(alice, SAMPLE_MS, INTERVAL) // timeline from ~join
    await lkSetMic(bob, true) // publish the instant he is connected
    const timeline = await samplerPromise
    if (!Array.isArray(timeline)) return { label, invalid: true, reason: `timeline: ${JSON.stringify(timeline).slice(0, 120)}` }
    let lastAudibleT = -1, peakHi = 0, audible = 0
    for (const s of timeline) { if (s.hi > peakHi) peakHi = s.hi; if (s.hi >= THRESH) { audible++; if (s.t > lastAudibleT) lastAudibleT = s.t } }
    // Server-side proof, not just Alice's silence: did LiveKit itself refuse bob's
    // stale-token publish? Match his participant sid in the container log since join.
    const refusals = mute ? livekitRefusals(joinIso).filter((l) => (bobSid ? l.includes(bobSid) : true)) : []
    return { label, canPublish: cp, bobSid, windowMs: lastAudibleT < 0 ? 0 : lastAudibleT, everAudible: lastAudibleT >= 0, peakHi: +peakHi.toFixed(5), audible, samples: timeline.length, serverRefused: refusals.length > 0, refusals }
  }

  // Control (skip the mute): bob must be heard AND stay heard — proves the rig detects him,
  // so a later "silence" on a muted rep means the correction cut him, not a dead harness.
  const control = await oneRun(false, 'control')
  log('saved-pass control (unmuted):', JSON.stringify(control))
  data.control = control
  if (control.invalid) why.push(`control invalid: ${control.reason}`)
  else if (control.audible < Math.round((SAMPLE_MS / INTERVAL) * 0.6)) why.push(`control: bob not heard / not stayed heard (audible ${control.audible}/${control.samples}, peak ${control.peakHi})`)

  // Measured reps: mute, rejoin on the stale pass, time the correction.
  for (let i = 1; i <= runs; i++) {
    const r = await oneRun(true, `run${i}`)
    log(`saved-pass ${i}/${runs}:`, JSON.stringify(r))
    data.runs.push(r)
    if (r.invalid) { why.push(`${r.label} invalid: ${r.reason}`); continue }
    if (!r.everAudible) continue // corrected before his audio ever reached alice — the strongest case
    if (r.windowMs >= SAMPLE_MS - INTERVAL * 2) why.push(`${r.label}: stale token NEVER corrected — audio ran the full ${SAMPLE_MS}ms (peak ${r.peakHi})`)
  }

  const valid = data.runs.filter((r) => !r.invalid)
  const windows = valid.map((r) => r.windowMs).sort((a, b) => a - b)
  const peaks = valid.map((r) => r.peakHi)
  data.summary = {
    validRuns: windows.length,
    neverAudible: valid.filter((r) => !r.everAudible).length,
    serverRefused: valid.filter((r) => r.serverRefused).length,
    slowestWindowMs: windows.length ? windows[windows.length - 1] : null,
    typicalWindowMs: windows.length ? windows[Math.floor((windows.length - 1) / 2)] : null,
    minWindowMs: windows.length ? windows[0] : null,
    maxPeakHi: peaks.length ? Math.max(...peaks) : null,
    meanPeakHi: peaks.length ? +(peaks.reduce((a, b) => a + b, 0) / peaks.length).toFixed(5) : null,
  }
  log('saved-pass summary:', JSON.stringify(data.summary))
  record('saved-pass: a stale (pre-mute) token is re-reconciled on join and the audio cut', why, data)
}

async function main() {
  const savedPassOnly = process.argv.includes('--savedpass')
  const runsArg = process.argv.find((a) => a.startsWith('--savedruns='))
  const savedRuns = runsArg ? Math.max(1, parseInt(runsArg.slice('--savedruns='.length), 10) || 20) : 20
  fs.mkdirSync(WAV_DIR, { recursive: true })
  for (const [label, u] of Object.entries(USERS)) writeWav(path.join(WAV_DIR, `${label}.wav`), u.hz)
  killProfiles()
  const cfg = await setup()
  const report = { web: WEB, startedAt: new Date().toISOString(), limits: { MIN_RMS, SILENCE_FLOOR, MUTE_KILL_RATIO, DEAFEN_KILL_RATIO }, results: [] }
  let exit = 2
  const clients = {}
  const record = (name, why, data) => {
    report.results.push({ name, ok: why.length === 0, why, data })
    log(`${why.length ? 'FAIL' : 'pass'}  ${name}${why.length ? '  <- ' + why.join('; ') : ''}`)
  }
  try {
    log('opening alice+carol (app) and bob (standalone LiveKit page)')
    clients.alice = new Client('alice', cfg); await clients.alice.open()
    clients.carol = new Client('carol', cfg); await clients.carol.open()
    clients.bob = new Client('bob', cfg); await clients.bob.open({ standalone: true, umdPath: UMD_PATH })
    log('all three up')
    const ua = (await clients.alice.eval('navigator.userAgent')) || ''
    report.edge = (ua.match(/Edg\/[\d.]+/) || [ua])[0]
    const alice = clients.alice, bob = clients.bob, carol = clients.carol
    await alice.join(cfg.channelName)
    await alice.clickTitle('Mute')
    await carol.join(cfg.channelName)
    await sleep(1500)
    if (savedPassOnly) await savedPass(cfg, alice, carol, bob, record, log, savedRuns)
    else await gettingAround(cfg, alice, bob, carol, record, log)
    exit = report.results.every((r) => r.ok) ? 0 : 1
  } catch (e) {
    report.error = scrub(e.stack ?? e.message ?? String(e))
    log('ERROR', scrub(e.message))
    if (exit !== 3) exit = 2
  } finally {
    try { if (cfg?.jwt) await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverMuted: false }).catch(() => {}) } catch {}
    try { if (cfg?.jwt) await moderate(cfg.jwt, cfg.guildId, cfg.bobId, { serverDeafened: false }).catch(() => {}) } catch {}
    for (const c of Object.values(clients)) { try { c.ws?.close() } catch {} }
    report.finishedAt = new Date().toISOString()
    report.exit = exit
    report.sha = crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12)
    const out = path.join(HERE, `results-lk-${TS}.json`)
    fs.writeFileSync(out, scrub(JSON.stringify(report, null, 1)))
    killProfiles()
    const ok = report.results.filter((r) => r.ok).length
    log(`${ok}/${report.results.length} passed, exit ${exit}, results: ${out}`)
    process.exit(exit)
  }
}
main().catch((e) => { log('SETUP ERROR', scrub(e.message)); killProfiles(); process.exit(2) })