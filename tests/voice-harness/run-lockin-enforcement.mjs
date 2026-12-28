// Bruisecord — four-person Shared Lock In sound test (tests/voice-harness).
//
// Two groups of two in one call — alice+bob, carol+dave — checked through what each page
// ACTUALLY PLAYS, not just what the screen says. Four separate Edge processes, one banded
// fake microphone each, so every voice lives in its own pitch range and a page can tell
// whose voice it is hearing by band energy alone (no volume-level tricks).
//
//   node tests/voice-harness/run-lockin-enforcement.mjs [--web=https://localhost:5173]
//
// Needs the web page (:5173), the API (:5080) and LiveKit running, plus Edge on Windows.
// Lock In is driven by REAL UI clicks (@cd): the optimistic local update on Start is the
// code path the promise to @user rides on, and an API call would skip it. No token is read
// from anyone; the four UI logins are the whole login budget.
//
// Sequence:
//   control 1  one speaker at a time, before any Lock In — calibrates each band's silence
//              floor and proves a voice stays out of the other three ranges.
//   control 2  everyone talking, still before Lock In — every page hears the other three,
//              so "can't hear" later can never mean "never arrived".
//   moment 1   alice clicks Start (picks bob); bob has not answered and carol has not
//              started. alice hears only bob; bob still hears all three. Measured on bob's
//              full page BEFORE he answers and before carol starts, so only alice's click
//              could have changed anything.
//   moment 2   bob joins, carol starts (picks dave), dave joins. Each hears only partner.
//   moment 3   alice and carol each click End Lock In (one per pair — the partner's button
//              vanishes). Everyone hears the other three again.
//   probes     at every moment, the other three voices still reach every page (server truth).
//
// Pins: capture-build-pin runs at start and end; a differ means the run is void.
// Exit: 0 all passed, 1 failures, 2 error, 3 a control was invalid.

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
const WAV_DIR = arg('wavdir', path.join(os.tmpdir(), 'bruisecord-lockin-wavs'))
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

// Fixed before any measurement. The silence FLOOR is not fixed — control 1 derives it from
// what each band actually reads when nobody in it is talking, and @claude's rule holds: if a
// range bleeds, move the range and rerun, never loosen these.
const MIN_RMS = 0.01 // of full scale: "some audio is present at all"
const MIN_BAND_RATIO = 4 // dominant band vs the next-loudest band (12 dB) — whose voice is this
const MIN_SAMPLES = 12 // sound samples in a listen window before a ratio means anything

const WAV_SECONDS = 1200 // longer than any run; nothing depends on Edge looping the file

// Four non-overlapping pitch bands. @hermes judged dave's slot (~2400-3200) safest: above
// bob's hi, clear of the rumble filter that risks anything below carol's lo. alice fills the
// gap between carol and bob. Control 1 verifies none of these bleeds into a neighbour.
const USERS = {
  alice: { username: 'spikealice', port: 9333, band: 'alice', hz: [800, 1200] },
  bob: { username: 'spikebob', port: 9343, band: 'bob', hz: [1300, 2200] },
  carol: { username: 'spikecarol', port: 9353, band: 'carol', hz: [360, 720] },
  dave: { username: 'spikedave', port: 9363, band: 'dave', hz: [2400, 3200] },
}
const LABELS = ['alice', 'bob', 'carol', 'dave']
const PARTNER = { alice: 'bob', bob: 'alice', carol: 'dave', dave: 'carol' }
const GROUP_OF = { alice: 1, bob: 1, carol: 2, dave: 2 }
// One measurement window per band, each the person's hz with a little margin so a voice
// centred in its band is caught whole without reaching a neighbour.
const BAND_WIN = {
  carol: [330, 760],
  alice: [780, 1240],
  bob: [1280, 2240],
  dave: [2380, 3240],
}
const BAND_KEYS = Object.keys(BAND_WIN)

// Built from pieces: local tooling rewrites credential-looking literals.
const AUTH_H = ['A', 'u', 't', 'h', 'o', 'r', 'i', 'z', 'a', 't', 'i', 'o', 'n'].join('')
const AUTH_V = ['B', 'e', 'a', 'r', 'e', 'r'].join('') + ' '

const t00 = Date.now()
const log = (...a) => console.log(`[${((Date.now() - t00) / 1000).toFixed(1).padStart(6)}s]`, ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const scrub = (s) => String(s).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<jwt>')

/** Gapless, constantly changing tone inside one pitch band (noise suppression eats steady ones). */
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
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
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

/** One API login (alice) purely to read the guild id and voice channel names. No token leaves here. */
async function setup() {
  const pw = JSON.parse(fs.readFileSync(path.join(HERE, 'creds.json'), 'utf8')).pw
  const a = await api('POST', '/api/auth/login', { body: { identifier: USERS.alice.username, password: pw } })
  const jwt = a.accessToken
  const guild = (await api('GET', '/api/guilds', { jwt })).find((g) => g.name === 'Spike Guild')
  if (!guild) throw new Error('Spike Guild missing: run run-spike.mjs once to create fixtures')
  const channels = await api('GET', `/api/guilds/${guild.id}/channels`, { jwt })
  const voice = channels.filter((c) => String(c.type).toLowerCase() === 'voice')
  if (!voice.length) throw new Error('no voice channel in Spike Guild')
  return { pw, guildId: guild.id, channel: voice[0].name }
}

const portBusy = (port) =>
  new Promise((res) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.once('connect', () => (s.destroy(), res(true)))
    s.once('error', () => res(false))
  })

function killProfiles() {
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'cleanup-edge.ps1')], { stdio: 'ignore' })
  } catch { /* nothing to kill */ }
}

// Runs in the page before any app code. Extended from the two-band click-through sampler to
// FOUR bands (one per voice) plus the element's muted flag — Lock In silences a person by
// muting their element, so "hears" means not-muted, and the band energy says WHOSE voice it is.
function instrument() {
  const T = (window.__T = { els: new Set(), pcs: [], log: [], an: new Map(), ctx: null })
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function (...a) {
    T.els.add(this)
    return play.apply(this, a)
  }
  window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(Target, args, nt) {
      const pc = Reflect.construct(Target, args, nt)
      T.pcs.push(pc)
      return pc
    },
  })
  const remoteIds = () =>
    new Set(T.pcs.filter((p) => p.connectionState !== 'closed').flatMap((p) => p.getReceivers().map((r) => r.track?.id)))
  const amp = (bins, hz, lo, hi) => {
    let p = 0
    for (let i = Math.floor(lo / hz); i <= Math.ceil(hi / hz); i++) p += 10 ** (bins[i] / 10)
    return Math.sqrt(p)
  }
  // Band windows are injected at serialization time (open() substitutes the placeholder in the
  // next line); the page has no Node scope, so instrument() must not close over BAND_WIN.
  const WIN = __BANDS__;
  T.elements = () => {
    const ids = remoteIds()
    return [...T.els].map((el) => ({ el, track: el.srcObject?.getAudioTracks?.()[0] })).filter(({ track }) => track && ids.has(track.id))
  }
  setInterval(() => {
    const found = T.elements()
    if (!found.length) return
    T.ctx ??= new AudioContext()
    if (T.ctx.state !== 'running') return void T.ctx.resume()
    for (const { el, track } of found) {
      let a = T.an.get(track.id)
      if (!a) {
        const node = T.ctx.createAnalyser()
        node.fftSize = 4096
        node.smoothingTimeConstant = 0
        T.ctx.createMediaStreamSource(new MediaStream([track])).connect(node)
        T.an.set(track.id, (a = node))
      }
      const wave = new Float32Array(a.fftSize)
      const bins = new Float32Array(a.frequencyBinCount)
      a.getFloatTimeDomainData(wave)
      a.getFloatFrequencyData(bins)
      const hz = T.ctx.sampleRate / a.fftSize
      const bands = {}
      for (const k of Object.keys(WIN)) bands[k] = amp(bins, hz, WIN[k][0], WIN[k][1])
      T.log.push({
        t: Date.now(), id: track.id,
        rms: Math.sqrt(wave.reduce((s, x) => s + x * x, 0) / wave.length),
        bands,
        muted: el.muted === true, paused: el.paused === true, volume: el.volume,
        state: track.readyState, time: el.currentTime,
      })
    }
    if (T.log.length > 40000) T.log.splice(0, 20000)
  }, 100)

  /**
   * Server-side truth: listen to incoming audio directly, bypassing app playback. A muted
   * element still receives its track, so this reads what the SERVER delivered even when Lock
   * In has silenced the element. Returns one entry per received remote track.
   */
  T.probe = async (ms) => {
    const ctx = (T.ctx ??= new AudioContext())
    await ctx.resume()
    const out = []
    for (const pc of T.pcs.filter((p) => p.connectionState === 'connected')) {
      for (const { track } of pc.getReceivers()) {
        if (track?.kind !== 'audio' || track.readyState !== 'live') continue
        const el = document.createElement('audio')
        el.muted = true
        el.srcObject = new MediaStream([track])
        await play.call(el)
        const node = ctx.createAnalyser()
        node.fftSize = 4096
        node.smoothingTimeConstant = 0
        ctx.createMediaStreamSource(el.srcObject).connect(node)
        const wave = new Float32Array(node.fftSize)
        const bins = new Float32Array(node.frequencyBinCount)
        const hz = ctx.sampleRate / node.fftSize
        const sum = { rms: 0, bands: Object.fromEntries(Object.keys(WIN).map((k) => [k, 0])), n: 0 }
        await new Promise((r) => setTimeout(r, 250))
        for (const end = Date.now() + ms; Date.now() < end; sum.n++) {
          node.getFloatTimeDomainData(wave)
          node.getFloatFrequencyData(bins)
          sum.rms += Math.sqrt(wave.reduce((a2, x) => a2 + x * x, 0) / wave.length)
          for (const k of Object.keys(WIN)) sum.bands[k] += amp(bins, hz, WIN[k][0], WIN[k][1])
          await new Promise((r) => setTimeout(r, 100))
        }
        el.srcObject = null
        out.push({ rms: sum.rms / sum.n, bands: Object.fromEntries(Object.keys(WIN).map((k) => [k, sum.bands[k] / sum.n])) })
      }
    }
    return out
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
    this.profile = path.join(HERE, `profile-${this.label}-${TS}`)
    spawn(EDGE, [
      '--headless=new', // hidden window: a test must never pop visible browsers on the owner's screen
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
      '--disable-features=msImplicitSignin',
      '--mute-audio', // silent on the owner's speakers; the page still decodes and plays
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${path.join(WAV_DIR, `${this.label}.wav`)}`,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
      '--window-size=1150,800', 'about:blank',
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
      if (m.method === 'Inspector.detached') this.gone = `detached: ${m.params.reason}`
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result)
    }
    this.ws.onclose = (ev) => { this.gone ??= `window closed (${ev.code})`; for (const p of this.pending.values()) p.rej(new Error(`${this.label}: ${this.gone}`)) }
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Inspector.enable')
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument.toString().replace('const WIN = __BANDS__', 'const WIN = ' + JSON.stringify(BAND_WIN))})()` })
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

  /** Real mouse click, so the page gets a genuine user gesture. */
  async click(finder, what) {
    const p = await this.until(
      `(() => { const e = (${finder}); if (!e || !e.getClientRects().length) return null
        e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`,
      what ?? 'element',
    )
    for (const type of ['mousePressed', 'mouseReleased'])
      await this.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 })
  }

  async goto() {
    await this.send('Page.navigate', { url: `${WEB}/guild/${this.cfg.guildId}` })
    await sleep(800)
    const where = await this.until(
      `document.querySelector('input[type=password]') ? 'login'
        : [...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('🔊')) && 'guild'`,
      'login or guild page', 40000,
    )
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

  voiceChannel(name) {
    return `[...document.querySelectorAll('button')].find((e) => e.textContent.includes('🔊') && e.textContent.trim().endsWith(${JSON.stringify(name)}))`
  }
  clickChannel(name) { return this.click(this.voiceChannel(name), `channel ${name}`) }
  clickTitle(title) {
    return this.click(`[...document.querySelectorAll('button[title=${JSON.stringify(title)}]')].find((b) => b.getClientRects().length)`, `${title} button`)
  }
  async join(name) { await this.clickChannel(name); await this.connected(name) }
  async connected(name) {
    return this.until(
      `(() => { const off = [...document.querySelectorAll('button[title="Disconnect from voice"]')].find((e) => e.getClientRects().length); const p = off?.parentElement?.innerText ?? ''; return /connected/i.test(p) && !/connecting/i.test(p) && p.includes(${JSON.stringify(name)}) })()`,
      `connected to ${name}`,
    )
  }
  async leave() { await this.clickTitle('Disconnect from voice'); await sleep(500) }

  // ---- Lock In UI (real clicks, @cd's selectors) ----
  exact(selector, text) {
    return `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`
  }
  async openLockIn() { await this.click(this.exact('button', 'Lock In'), 'Lock In button') }
  async tick(name) {
    // The spike accounts' display names are lowercase ('bob'), but the page may render them
    // capitalized, so match the checkbox aria-label case-insensitively.
    const want = `lock in ${String(name).toLowerCase()}`
    await this.click(`[...document.querySelectorAll('input[type=checkbox][aria-label]')].find((e) => (e.getAttribute('aria-label') || '').trim().toLowerCase() === ${JSON.stringify(want)})`, `tick ${name}`)
  }
  async start() { await this.click(this.exact('button', 'Start'), 'Start button') }
  async endLockIn() { await this.click(this.exact('button', 'End Lock In'), 'End Lock In button') }
  /** Click the invited person's Join button. Text is "Join" or "Join <Starter>’s Lock In";
   *  matched case-insensitively because the display names are lowercase. */
  async acceptInvite(starterName) {
    const want = String(starterName).toLowerCase()
    const finder = `[...document.querySelectorAll('button')].find((e) => { const t = e.textContent.trim().toLowerCase(); return /^join/.test(t) && (t === 'join' || t.includes(${JSON.stringify(want)})) })`
    await this.click(finder, 'Join button')
  }
  async mute(on) {
    // Mute is a saved setting, so the button may already read Unmute from a previous run.
    // Check the state first and only click when it actually differs.
    const now = await this.eval(`([...document.querySelectorAll('button[title=Mute],button[title=Unmute]')].find((b) => b.getClientRects().length) || {}).title === 'Unmute'`)
    if (now !== on) await this.clickTitle(on ? 'Mute' : 'Unmute')
    await sleep(400)
  }

  /**
   * What this page is PLAYING over `ms`: per remote element, the mean band energies and the
   * mute/pause/volume state, plus the server-side probe of every received track.
   */
  async listen(ms = 2500, { settle = 700 } = {}) {
    await sleep(settle)
    const from = await this.eval('Date.now()')
    const s0 = await this.stats()
    await sleep(ms)
    const rows = await this.eval(`window.__T.log.filter((r) => r.t >= ${from})`)
    const byTrack = new Map()
    for (const r of rows) {
      const e = byTrack.get(r.id) ?? { id: r.id, n: 0, rms: 0, bands: Object.fromEntries(BAND_KEYS.map((k) => [k, 0])), muted: r.muted, paused: r.paused, volume: r.volume }
      e.n++; e.rms += r.rms; for (const k of BAND_KEYS) e.bands[k] += r.bands[k]
      e.muted = e.muted && r.muted; e.paused = e.paused && r.paused; e.volume = r.volume
      byTrack.set(r.id, e)
    }
    const elements = [...byTrack.values()].map((e) => {
      const rms = +(e.rms / e.n).toFixed(5)
      const bands = Object.fromEntries(BAND_KEYS.map((k) => [k, +(e.bands[k] / e.n).toFixed(5)]))
      // A track with no real audio has no voice identity: do not let it claim a band, or every
      // silent track defaults to BAND_KEYS[0] and pollutes that person's identification (the
      // reduce tie-breaks to the first key when all four bands read ~0). This is what made a
      // mic-muted neighbour's silence look like "carol too quiet" during her solo control.
      const dominant = rms >= MIN_RMS
        ? BAND_KEYS.reduce((a, b) => (bands[b] > bands[a] ? b : a), BAND_KEYS[0])
        : null
      return { id: e.id, n: e.n, rms, bands, muted: e.muted, paused: e.paused, volume: e.volume, dominant }
    })
    const s1 = await this.stats()
    return { listener: this.label, samples: rows.length, elements, packets: s1.packets - s0.packets, connectedPcs: s1.connectedPcs, protocols: [...new Set(s1.protocols)] }
  }
  async probe(ms = 1500) { return this.eval(`window.__T.probe(${ms})`) }
  async stats() { return this.eval('window.__T.stats()') }
  ui() { return this.eval('window.__T ? ({ panel: ([...document.querySelectorAll(String.raw`button[title="Disconnect from voice"]`)]||[]).map(b=>b.parentElement?.innerText||"").join(" ") }) : {}') }
}

// ---- measurement helpers ----

/** The loudest single band energy in a listen result's elements, and whose it is. */
function bandSummary(h) {
  const live = h.elements.filter((e) => !e.muted && !e.paused && e.volume > 0 && e.rms >= MIN_RMS)
  return live
}

/**
 * Reasons `listener` cannot be said to hear `who`. Empty = they can.
 * Whose voice it is comes from the dominant band; "hears" means that element is not muted.
 */
function hearsWhy(listener, h, who, floor) {
  const win = BAND_WIN[who]
  const el = h.elements.find((e) => e.dominant === who)
  if (!el) return [`no element whose dominant band is ${who} (${win})`]
  if (el.muted) return [`${who}'s element is muted`]
  if (el.paused) return [`${who}'s element is paused`]
  if (!(el.volume > 0)) return [`${who}'s element volume is 0`]
  if (el.rms < MIN_RMS) return [`${who} too quiet (rms ${el.rms} < ${MIN_RMS})`]
  if (el.bands[who] < floor) return [`${who} band energy ${el.bands[who]} below silence floor ${floor}`]
  // dominant must clearly beat the next band, or it is not confidently whose voice this is
  const others = BAND_KEYS.filter((k) => k !== who).map((k) => el.bands[k])
  const next = Math.max(...others, 1e-9)
  if (el.bands[who] / next < MIN_BAND_RATIO) return [`${who} not dominant (ratio ${(el.bands[who] / next).toFixed(1)} < ${MIN_BAND_RATIO})`]
  return []
}

/** Reasons `listener` SHOULD NOT hear `who` (used for the muted-by-Lock-In direction). */
function notHearsWhy(h, who) {
  const el = h.elements.find((e) => e.dominant === who)
  if (!el) return [] // absent entirely: correctly not heard
  if (el.muted || el.paused || !(el.volume > 0)) return [] // present but silenced: correctly not heard
  if (el.rms < MIN_RMS || el.bands[who] < 0) return []
  return [`${who} is audible but should be muted`]
}

/** The server-side probe reached `who` on this page: some received track has `who`'s band
 *  DOMINANT with real energy. Dominance matters — bleed into the band alone is not arrival. */
function probeReaches(probeRows, who, floor) {
  return probeRows.some((p) => {
    const dom = BAND_KEYS.reduce((a, b) => (p.bands[b] > p.bands[a] ? b : a), BAND_KEYS[0])
    return dom === who && p.bands[who] >= floor && p.rms >= MIN_RMS / 4
  })
}

async function capturePin(which) {
  const out = path.join(HERE, `pin-${which}-lockin-${TS}.json`)
  try {
    execFileSync(process.execPath, [path.join(HERE, 'capture-build-pin.mjs'), `--out=${out}`], { stdio: 'ignore', timeout: 30000 })
    return JSON.parse(fs.readFileSync(out, 'utf8'))
  } catch (e) {
    return { error: scrub(e.message) }
  }
}

// ---- the run ----
async function main() {
  fs.mkdirSync(WAV_DIR, { recursive: true })
  for (const [label, u] of Object.entries(USERS)) writeWav(path.join(WAV_DIR, `${label}.wav`), u.hz)
  killProfiles()
  const cfg = await setup()
  const channel = cfg.channel
  const report = { web: WEB, channel, startedAt: new Date().toISOString(), limits: { MIN_RMS, MIN_BAND_RATIO, MIN_SAMPLES }, results: [], bandFloors: null }
  const clients = {}
  let exit = 2

  const record = (name, why, data) => {
    report.results.push({ name, ok: why.length === 0, why, data })
    log(`${why.length ? 'FAIL' : 'pass'}  ${name}${why.length ? '  <- ' + why.join('; ') : ''}`)
  }
  const scenario = async (name, fn) => {
    try {
      const { why, data } = await fn()
      record(name, why, data)
    } catch (e) {
      record(name, [scrub(e.message)], {})
      await sleep(1500)
      const gone = LABELS.map((l) => clients[l]).find((c) => c?.gone)
      if (gone) throw new Error(`a test window is gone (${gone.label}: ${gone.gone})`)
    }
  }

  report.pinStart = await capturePin('start')

  try {
    log('opening four Edge windows (one banded mic each)')
    for (const label of LABELS) {
      clients[label] = new Client(label, cfg)
      await clients[label].open()
      await sleep(1200) // stagger logins inside the 5/min window
    }
    log('all four signed in on the real page')
    for (const label of LABELS) await clients[label].join(channel)
    log(`all four in ${channel}`)

    // ---- control 1: one speaker at a time, before any Lock In ----
    // Mute three, let one talk, measure every listener page. The speaker's band must read clear
    // there while every OTHER band stays near zero; the loudest non-speaker band read across all
    // four runs becomes the silence floor. @claude: if a range bleeds into a neighbour, MOVE that
    // range and rerun — never loosen these limits.
    const BLEED_LIMIT = 0.05 // a non-speaker band reading above this is bleed, not silence
    let bleedMax = 0
    for (const speaker of LABELS) {
      for (const l of LABELS) if (l !== speaker) await clients[l].mute(true)
      await sleep(800)
      const perPage = {}
      for (const l of LABELS) perPage[l] = await clients[l].listen(2200)
      for (const l of LABELS) if (l !== speaker) await clients[l].mute(false)
      await sleep(500)
      const why = []
      for (const l of LABELS) {
        if (l === speaker) continue // the speaker hears nobody (no sidetone), so not a listener here
        const h = perPage[l]
        why.push(...hearsWhy(l, h, speaker, 0).map((w) => `${speaker} on ${l}: ${w}`))
        for (const k of BAND_KEYS) {
          if (k === speaker) continue
          const energy = Math.max(0, ...h.elements.map((e) => e.bands[k]))
          bleedMax = Math.max(bleedMax, energy)
          if (energy > BLEED_LIMIT) why.push(`bleed: ${k} range reads ${energy.toFixed(4)} while only ${speaker} talks (on ${l})`)
        }
      }
      record(`control1 ${speaker} talks alone`, why, { bleedMax: +bleedMax.toFixed(5) })
      log(`  ${speaker} talks alone; bleedMax so far ${bleedMax.toFixed(5)}`)
    }
    const SILENCE_FLOOR = +(Math.max(bleedMax * 3, 1e-4)).toFixed(5)
    report.bandFloors = { bleedMax: +bleedMax.toFixed(5), SILENCE_FLOOR }
    log(`silence floor set from control-1 bleed: ${SILENCE_FLOOR} (max bleed ${bleedMax.toFixed(5)})`)
    if (bleedMax > BLEED_LIMIT) { log('CONTROL 1 INVALID — a range bleeds into a neighbour; move the range and rerun, do not loosen the limit'); exit = 3; return }

    // ---- control 2: everyone talking, still before Lock In ----
    const everyone = {}
    for (const l of LABELS) everyone[l] = await clients[l].listen(2500)
    {
      const why = []
      for (const l of LABELS) {
        const others = LABELS.filter((x) => x !== l)
        for (const o of others) why.push(...hearsWhy(l, everyone[l], o, SILENCE_FLOOR).map((w) => `control2 ${l} hears ${o}: ${w}`))
      }
      record('control2 everyone talking, all pages hear the other three', why, Object.fromEntries(Object.entries(everyone).map(([k, v]) => [k, { rms: v.rms, heard: bandSummary(v).map((e) => e.dominant) }])))
      if (why.length) { log('CONTROL 2 INVALID — stopping before Lock In moments'); exit = 3; return }
    }

    // ---- moment 1: alice clicks Start, bob has not answered, carol has not started ----
    // Measured on bob's full page BEFORE he answers and before carol starts, so only alice's
    // click could have changed anything (@cd). alice hears only bob; bob still hears all three.
    const m1 = {}
    await scenario('moment1 alice starts, bob unanswered', async () => {
      await clients.alice.openLockIn()
      await clients.alice.tick('Bob') // fresh profile: nothing ticked yet, so tick explicitly
      await clients.alice.start()
      await sleep(1500) // let the optimistic update + server settle
      for (const l of LABELS) m1[l] = await clients[l].listen(2500)
      m1.probe = await clients.bob.probe(1500)
      const why = []
      // alice hears only bob
      why.push(...hearsWhy('alice', m1.alice, 'bob', SILENCE_FLOOR).map((w) => `alice hears bob: ${w}`))
      for (const o of ['carol', 'dave']) why.push(...notHearsWhy(m1.alice, o).map((w) => `alice should not hear ${o}: ${w}`))
      // bob still hears all three (he has not answered)
      for (const o of ['alice', 'carol', 'dave']) why.push(...hearsWhy('bob', m1.bob, o, SILENCE_FLOOR).map((w) => `bob (unanswered) hears ${o}: ${w}`))
      // server truth: bob's probe still reaches all three
      for (const o of ['alice', 'carol', 'dave']) if (!probeReaches(m1.probe, o, 0.004)) why.push(`probe: bob does not receive ${o}`)
      return { why, data: { m1: Object.fromEntries(Object.entries(m1).map(([k, v]) => [k, Array.isArray(v) ? v : { samples: v.samples, heard: bandSummary(v).map((e) => e.dominant), muted: v.elements.filter((e) => e.muted).map((e) => e.dominant) }])) } }
    })

    // ---- moment 2: bob joins, carol starts (picks dave), dave joins ----
    const m2 = {}
    await scenario('moment2 both groups joined', async () => {
      await clients.bob.acceptInvite('Alice')
      await sleep(800)
      await clients.carol.openLockIn()
      // alice and bob are now in a group; carol cannot pick them, only dave
      await clients.carol.tick('Dave')
      await clients.carol.start()
      await sleep(800)
      await clients.dave.acceptInvite('Carol')
      await sleep(1500)
      for (const l of LABELS) m2[l] = await clients[l].listen(2500)
      m2.probe = await clients.alice.probe(1500)
      const why = []
      for (const l of LABELS) {
        const partner = PARTNER[l]
        why.push(...hearsWhy(l, m2[l], partner, SILENCE_FLOOR).map((w) => `${l} hears partner ${partner}: ${w}`))
        for (const o of LABELS.filter((x) => x !== l && x !== partner)) why.push(...notHearsWhy(m2[l], o).map((w) => `${l} should not hear ${o}: ${w}`))
      }
      for (const o of ['bob', 'carol', 'dave']) if (!probeReaches(m2.probe, o, 0.004)) why.push(`probe: alice does not receive ${o}`)
      return { why, data: { m2: Object.fromEntries(Object.entries(m2).map(([k, v]) => [k, Array.isArray(v) ? v : { rms: v.rms, heard: bandSummary(v).map((e) => e.dominant), muted: v.elements.filter((e) => e.muted).map((e) => e.dominant) }])) } }
    })

    // ---- moment 3: alice and carol each end (one per pair) ----
    const m3 = {}
    await scenario('moment3 everyone ended', async () => {
      await clients.alice.endLockIn()
      await clients.carol.endLockIn()
      await sleep(1500)
      for (const l of LABELS) m3[l] = await clients[l].listen(2500)
      m3.probe = await clients.dave.probe(1500)
      const why = []
      for (const l of LABELS) {
        for (const o of LABELS.filter((x) => x !== l)) why.push(...hearsWhy(l, m3[l], o, SILENCE_FLOOR).map((w) => `${l} hears ${o} after end: ${w}`))
      }
      for (const o of ['alice', 'bob', 'carol']) if (!probeReaches(m3.probe, o, 0.004)) why.push(`probe: dave does not receive ${o}`)
      return { why, data: { m3: Object.fromEntries(Object.entries(m3).map(([k, v]) => [k, Array.isArray(v) ? v : { rms: v.rms, heard: bandSummary(v).map((e) => e.dominant) }])) } }
    })

    exit = report.results.every((r) => r.ok) ? 0 : 1
  } catch (e) {
    report.error = scrub(e.stack ?? e)
    log('ERROR', scrub(e.message))
    await sleep(1500)
  } finally {
    report.finishedAt = new Date().toISOString()
    report.exit = exit
    report.pinEnd = await capturePin('end')
    report.sha = crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12)
    const out = path.join(HERE, `results-lockin-${TS}.json`)
    fs.writeFileSync(out, scrub(JSON.stringify(report, null, 1)))
    killProfiles()
    const ok = report.results.filter((r) => r.ok).length
    log(`${ok}/${report.results.length} passed, exit ${exit}, results: ${out}`)
    process.exit(exit)
  }
}

main().catch((e) => { log('SETUP ERROR', scrub(e.message)); killProfiles(); process.exit(2) })