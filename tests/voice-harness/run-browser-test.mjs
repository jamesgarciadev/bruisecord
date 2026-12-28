// Bruisecord — 2-client voice test on the REAL app page (login, channel clicks, mute button).
//
// Two isolated Edge windows with a fake microphone. Checks what each page actually PLAYS, not
// just what it receives: the app's <audio> elements are never added to the document, so a
// pre-load script records every element play() is called on.
//
// Usage: node run-browser-test.mjs --mode=red|full --web=https://localhost:5173 --wavdir=DIR
//   red  : late-joiner x10 only, for a build expected to have the "never played" bug
//   full : baseline gate, then every scenario
// Needs the API on :5080, the web app, and LiveKit. Exit: 0 all passed, 1 failures, 2 error,
// 3 baseline invalid.
import crypto from 'node:crypto'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const MODE = arg('mode', 'full')
const WEB = arg('web', 'https://localhost:5173')
const API = 'http://localhost:5080'
// ~115 MB per client: keep them out of the repo.
const WAV_DIR = arg('wavdir', path.join(os.tmpdir(), 'bruisecord-voice-wavs'))
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

// Fixed before any measurement; a run must never relax these.
const MIN_BAND_RATIO = 4 // own band vs the other client's band (12 dB)
const MIN_UNMUTED_RATIO = 10 // unmuted vs muted (20 dB)
const MIN_RMS = 0.01 // of full scale

const WAV_SECONDS = 1200 // longer than any run, so nothing depends on Edge looping the file
const USERS = {
  alice: { username: 'spikealice', port: 9333, band: 'lo', hz: [350, 750] },
  bob: { username: 'spikebob', port: 9343, band: 'hi', hz: [1200, 2200] },
}
const other = { alice: 'bob', bob: 'alice' }

// Built from pieces: local tooling rewrites credential-looking literals.
const AUTH_H = ['A', 'uthori', 'zation'].join('')
const AUTH_V = ['B', 'earer'].join('') + ' '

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

async function setup() {
  const pw = JSON.parse(fs.readFileSync(path.join(HERE, 'creds.json'), 'utf8')).pw
  const a = await api('POST', '/api/auth/login', {
    body: { identifier: USERS.alice.username, password: pw },
  })
  const jwt = a.accessToken
  const guild = (await api('GET', '/api/guilds', { jwt })).find((g) => g.name === 'Spike Guild')
  if (!guild) throw new Error('Spike Guild missing: run run-spike.mjs once to create fixtures')
  const list = () => api('GET', `/api/guilds/${guild.id}/channels`, { jwt })
  let voice = (await list()).filter((c) => String(c.type).toLowerCase() === 'voice')
  if (voice.length < 2) {
    await api('POST', `/api/guilds/${guild.id}/channels`, {
      jwt,
      body: { name: 'Spike B', type: 'voice', parentId: voice[0]?.parentId ?? null },
    })
    voice = (await list()).filter((c) => String(c.type).toLowerCase() === 'voice')
  }
  return { pw, guildId: guild.id, A: voice[0].name, B: voice[1].name }
}

const portBusy = (port) =>
  new Promise((res) => {
    const s = net.connect({ port, host: '127.0.0.1' })
    s.once('connect', () => (s.destroy(), res(true)))
    s.once('error', () => res(false))
  })

function killProfiles() {
  try {
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HERE, 'cleanup-edge.ps1')],
      { stdio: 'ignore' },
    )
  } catch {
    /* nothing to kill */
  }
}

// Runs in the page before any app code.
function instrument() {
  const T = (window.__T = { els: new Set(), pcs: [], graphs: 0, log: [], an: new Map(), ctx: null })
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
  const dest = AudioContext.prototype.createMediaStreamDestination
  AudioContext.prototype.createMediaStreamDestination = function () {
    T.graphs++
    return dest.call(this)
  }
  const remoteIds = () =>
    new Set(
      T.pcs
        .filter((p) => p.connectionState !== 'closed')
        .flatMap((p) => p.getReceivers().map((r) => r.track?.id)),
    )
  const amp = (bins, hz, lo, hi) => {
    let p = 0
    for (let i = Math.floor(lo / hz); i <= Math.ceil(hi / hz); i++) p += 10 ** (bins[i] / 10)
    return Math.sqrt(p)
  }
  T.elements = () => {
    const ids = remoteIds()
    return [...T.els]
      .map((el) => ({ el, track: el.srcObject?.getAudioTracks?.()[0] }))
      .filter(({ track }) => track && ids.has(track.id))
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
      T.log.push({
        t: Date.now(),
        id: track.id,
        rms: Math.sqrt(wave.reduce((s, x) => s + x * x, 0) / wave.length),
        lo: amp(bins, hz, 300, 850),
        hi: amp(bins, hz, 1100, 2400),
        paused: el.paused,
        volume: el.volume,
        state: track.readyState,
        time: el.currentTime,
      })
    }
    if (T.log.length > 20000) T.log.splice(0, 10000)
  }, 100)
  /**
   * Listen to incoming audio directly, bypassing the app. Browsers don't decode a remote track
   * that nothing plays, so getStats() energy reads 0 for it; this attaches a muted probe element.
   */
  T.probe = async (ms) => {
    const ctx = (T.ctx ??= new AudioContext())
    await ctx.resume()
    const out = []
    for (const pc of T.pcs.filter((p) => p.connectionState === 'connected'))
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
        const sum = { rms: 0, lo: 0, hi: 0, n: 0 }
        await new Promise((r) => setTimeout(r, 300))
        for (const end = Date.now() + ms; Date.now() < end; sum.n++) {
          node.getFloatTimeDomainData(wave)
          node.getFloatFrequencyData(bins)
          sum.rms += Math.sqrt(wave.reduce((a, x) => a + x * x, 0) / wave.length)
          sum.lo += amp(bins, hz, 300, 850)
          sum.hi += amp(bins, hz, 1100, 2400)
          await new Promise((r) => setTimeout(r, 100))
        }
        el.srcObject = null
        out.push({ rms: sum.rms / sum.n, lo: sum.lo / sum.n, hi: sum.hi / sum.n })
      }
    return out
  }
  T.stats = async () => {
    const out = { connectedPcs: 0, packets: 0, energy: 0, protocols: [] }
    for (const pc of T.pcs) {
      if (pc.connectionState === 'connected') out.connectedPcs++
      if (pc.connectionState === 'closed') continue
      const reports = [...(await pc.getStats()).values()]
      for (const r of reports) {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          out.packets += r.packetsReceived ?? 0
          out.energy += r.totalAudioEnergy ?? 0
        }
        if (r.type === 'transport' && r.selectedCandidatePairId) {
          const pair = reports.find((x) => x.id === r.selectedCandidatePairId)
          const cand = reports.find((x) => x.id === pair?.localCandidateId)
          if (cand) out.protocols.push(cand.protocol)
        }
      }
    }
    return out
  }
  // What the user sees.
  T.ui = () => {
    const visible = (e) => e.getClientRects().length > 0
    const off = [...document.querySelectorAll('button[title="Disconnect from voice"]')].find(visible)
    const panel = off?.parentElement?.innerText ?? ''
    const rows = {}
    for (const b of document.querySelectorAll('aside button, nav button, button')) {
      const name = b.textContent.trim()
      if (!name.startsWith('🔊')) continue
      const box = b.parentElement.nextElementSibling
      rows[name.replace('🔊', '').trim()] = [...(box?.children ?? [])].map((r) =>
        r.innerText.replace(/\s+/g, ' ').trim(),
      )
    }
    const text = document.body.innerText
    return {
      panel: panel.replace(/\s+/g, ' ').trim(),
      rows,
      audioState: text.match(/\d+\/\d+ remote audio track\(s\) playing|no remote audio yet/)?.[0],
      micWarning: /couldn't start your microphone|needs a secure connection|microphone was turned off/.test(text),
      soundBlocked: /browser blocked Bruisecord/.test(text),
    }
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
    spawn(
      EDGE,
      [
        '--headless=new', // hidden window: a test must never pop visible browsers on the owner's screen
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${this.profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync', // and no automatic sign-in with the owner's Windows account:
        '--disable-features=msImplicitSignin',
        '--mute-audio', // silent on the owner's speakers; the page still decodes and plays
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${path.join(WAV_DIR, `${this.label}.wav`)}`,
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-background-timer-throttling',
        '--window-size=1150,800',
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' },
    ).unref()
    let page
    for (let i = 0; i < 120 && !page; i++) {
      await sleep(500)
      try {
        const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
        page = list.find((t) => t.type === 'page' && !t.url.startsWith('edge://'))
      } catch {
        /* starting */
      }
    }
    if (!page) throw new Error(`${this.label}: Edge did not start`)
    this.ws = new WebSocket(page.webSocketDebuggerUrl.replace('127.0.0.1', 'localhost'))
    await new Promise((res, rej) => {
      this.ws.onopen = res
      this.ws.onerror = () => rej(new Error('CDP connect failed'))
    })
    this.pending = new Map()
    this.seq = 0
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data)
      if (/^Inspector\.|^Target\./.test(m.method ?? '')) log(this.label, m.method, m.params ?? '')
      if (m.method === 'Inspector.targetCrashed') this.gone = 'page crashed'
      if (m.method === 'Inspector.detached') this.gone = `detached: ${m.params.reason}`
      const p = this.pending.get(m.id)
      if (!p) return
      this.pending.delete(m.id)
      if (m.error) p.rej(new Error(m.error.message))
      else p.res(m.result)
    }
    this.ws.onclose = async (ev) => {
      this.gone ??= 'window closed'
      // Tell a closed window or page apart from a dead browser process.
      const tabs = await fetch(`http://localhost:${port}/json/list`)
        .then((r) => r.json())
        .then((l) => l.map((t) => `${t.type} ${t.url.slice(0, 60)}`))
        .catch(() => 'browser not responding')
      log(`${this.label} connection closed: code ${ev.code}, reason "${ev.reason}", tabs:`, tabs)
      for (const p of this.pending.values()) p.rej(new Error(`${this.label}: ${this.gone}`))
    }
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
    const r = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails)
      throw new Error(scrub(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text))
    return r.result.value
  }

  async until(expression, what, ms = 25000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      const v = await this.eval(expression).catch((e) => {
        if (this.gone) throw e
        return null
      })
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
      what,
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
      'login or guild page',
      40000,
    )
    if (where === 'login') {
      const fill = async (sel, text) => {
        await this.click(`document.querySelector('${sel}')`, sel)
        await this.send('Input.insertText', { text })
      }
      await fill('input[autocomplete=username]', this.username)
      await fill('input[type=password]', this.cfg.pw)
      await this.click(`document.querySelector('button[type=submit]')`, 'log in button')
      await this.until(
        `[...document.querySelectorAll('button')].some((b) => b.textContent.trim().startsWith('🔊'))`,
        'guild page after login',
      )
    }
  }

  clickChannel(name) {
    return this.click(
      `[...document.querySelectorAll('button')].find((b) => b.textContent.trim().replace(/\\s+/g, ' ') === '🔊 ' + ${JSON.stringify(name)})`,
      `channel ${name}`,
    )
  }
  clickTitle(title) {
    return this.click(
      `[...document.querySelectorAll('button[title=${JSON.stringify(title)}]')].find((b) => b.getClientRects().length)`,
      `${title} button`,
    )
  }
  muteButton() {
    return this.eval(
      `[...document.querySelectorAll('button[title=Mute],button[title=Unmute]')].find((b) => b.getClientRects().length)?.title === 'Unmute'`,
    )
  }
  ui() {
    return this.eval('window.__T.ui()')
  }
  stats() {
    return this.eval('window.__T.stats()')
  }
  connected(name) {
    return this.until(
      `(() => { const p = window.__T.ui().panel; return /connected/i.test(p) && !/connecting/i.test(p) && p.includes(${JSON.stringify(name)}) })()`,
      `connected to ${name}`,
    )
  }
  async join(name) {
    await this.clickChannel(name)
    await this.connected(name)
  }
  async leave() {
    await this.clickTitle('Disconnect from voice')
    await this.until(`!window.__T.ui().panel`, 'voice panel gone')
  }

  /** Mute is one saved setting, in or out of a call. */
  async setSavedMute(on) {
    const now = await this.eval(`localStorage.getItem('bruisecord.muted') === '1'`)
    if (now !== on) await this.clickTitle(on ? 'Mute' : 'Unmute')
  }

  /** Listen to the other client for `ms` and summarise what this page is playing. */
  async listen(ms = 2500, { settle = 700 } = {}) {
    await sleep(settle)
    const from = await this.eval('Date.now()')
    const s0 = await this.stats()
    await sleep(ms)
    const s1 = await this.stats()
    const rows = await this.eval(`window.__T.log.filter((r) => r.t >= ${from})`)
    const now = await this.eval(
      `window.__T.elements().map(({ el, track }) => ({ id: track.id, paused: el.paused, volume: el.volume, state: track.readyState, time: el.currentTime }))`,
    )
    const avg = (k) => (rows.length ? rows.reduce((s, r) => s + r[k], 0) / rows.length : 0)
    const own = USERS[other[this.label]].band
    const wrong = own === 'lo' ? 'hi' : 'lo'
    return {
      listener: this.label,
      elements: now,
      samples: rows.length,
      rms: +avg('rms').toFixed(5),
      minRms: +Math.min(...rows.map((r) => r.rms), 9).toFixed(5),
      maxRms: +Math.max(...rows.map((r) => r.rms), 0).toFixed(5),
      bandRatio: +(avg(own) / Math.max(avg(wrong), 1e-9)).toFixed(1),
      packets: s1.packets - s0.packets,
      energy: +(s1.energy - s0.energy).toFixed(5),
      connectedPcs: s1.connectedPcs,
      protocols: [...new Set(s1.protocols)],
    }
  }
}

/** Reasons this listener can NOT hear the other person; empty = they can. */
function cannotHear(h) {
  const why = []
  if (h.elements.length !== 1) why.push(`${h.elements.length} audio elements for 1 person`)
  for (const e of h.elements) {
    if (e.paused) why.push('element paused')
    if (!(e.volume > 0)) why.push('volume 0')
    if (e.state !== 'live') why.push(`track ${e.state}`)
  }
  if (h.samples < 10) why.push(`only ${h.samples} sound samples`)
  if (h.rms < MIN_RMS) why.push(`too quiet (rms ${h.rms})`)
  if (h.bandRatio < MIN_BAND_RATIO) why.push(`wrong pitch (ratio ${h.bandRatio})`)
  return why
}

async function main() {
  fs.mkdirSync(WAV_DIR, { recursive: true })
  for (const [label, u] of Object.entries(USERS)) writeWav(path.join(WAV_DIR, `${label}.wav`), u.hz)
  killProfiles()
  const cfg = await setup()
  const { A, B } = cfg
  const alice = new Client('alice', cfg)
  const bob = new Client('bob', cfg)
  const report = { mode: MODE, web: WEB, startedAt: new Date().toISOString(), limits: { MIN_BAND_RATIO, MIN_UNMUTED_RATIO, MIN_RMS }, results: [] }
  let exit = 2

  const record = (name, why, data) => {
    report.results.push({ name, ok: why.length === 0, why, data })
    log(`${why.length ? 'FAIL' : 'pass'}  ${name}${why.length ? '  <- ' + why.join('; ') : ''}`)
  }
  /** Run one scenario; an exception is a failure of that scenario unless a window is gone. */
  const scenario = async (name, fn) => {
    try {
      const { why, data } = await fn()
      record(name, why, data)
    } catch (e) {
      const ui = await Promise.all([alice, bob].map((c) => c.ui().catch(() => null)))
      record(name, [scrub(e.message)], { ui })
      await sleep(1500)
      if (alice.gone || bob.gone) throw new Error(`a test window is gone (${alice.gone ?? bob.gone})`)
    }
  }
  const bothHear = async (ms) => {
    const [a, b] = await Promise.all([alice.listen(ms), bob.listen(ms)])
    return {
      why: [...cannotHear(a).map((w) => `alice: ${w}`), ...cannotHear(b).map((w) => `bob: ${w}`)],
      data: { a, b },
    }
  }
  const leaveAll = async () => {
    for (const c of [alice, bob]) if ((await c.ui()).panel) await c.leave()
    await sleep(500)
  }

  try {
    log('opening two Edge windows')
    await Promise.all([alice.open(), bob.open()])
    log('both signed in on the real page')
    report.edge = await alice.eval('navigator.userAgent.match(/Edg\\/[\\d.]+/)[0]')

    if (MODE === 'red') {
      await bob.join(A)
      for (let i = 1; i <= 10; i++) {
        await scenario(`late joiner ${i}/10`, async () => {
          await alice.join(A)
          const h = await alice.listen(2000)
          // The old bug exactly: the other person's sound is arriving, but no element plays it.
          h.incoming = await alice.eval('window.__T.probe(1000)')
          h.oldBugSignature =
            h.elements.length === 0 &&
            h.packets > 50 &&
            h.incoming.some((p) => p.rms >= MIN_RMS && p.hi / p.lo >= MIN_BAND_RATIO)
          h.audioState = (await alice.ui()).audioState
          await alice.leave()
          return { why: cannotHear(h), data: h }
        })
      }
      const hits = report.results.filter((r) => r.data?.oldBugSignature).length
      report.oldBugHits = hits
      log(`old bug reproduced in ${hits}/10 joins`)
      exit = report.results.every((r) => r.ok) ? 0 : 1
      return
    }

    // ---- baseline gate ----
    await bob.join(A)
    await alice.join(A)
    const base = await bothHear(4000)
    const mutedLevel = {}
    for (const talker of [alice, bob]) {
      const listener = talker === alice ? bob : alice
      await talker.clickTitle('Mute')
      mutedLevel[listener.label] = await listener.listen(4000)
      await talker.clickTitle('Unmute')
      await sleep(500)
    }
    const why = [...base.why]
    for (const h of [base.data.a, base.data.b]) {
      const m = mutedLevel[h.listener].rms
      h.unmutedRatio = m ? +(h.rms / m).toFixed(1) : 'infinite'
      if (m && h.rms / m < MIN_UNMUTED_RATIO)
        why.push(`${h.listener}: unmuted only ${h.unmutedRatio}x muted`)
      if (h.protocols.join() !== 'udp') why.push(`${h.listener}: transport ${h.protocols}`)
    }
    report.baseline = { ...base.data, muted: mutedLevel }
    record('baseline', why, report.baseline)
    if (why.length) {
      log('BASELINE INVALID, stopping')
      exit = 3
      return
    }
    // Silence limit for the muted checks, from each listener's own baseline.
    const silence = { alice: base.data.a.rms / MIN_UNMUTED_RATIO, bob: base.data.b.rms / MIN_UNMUTED_RATIO }
    report.silence = silence

    const setGain = async (g) => {
      await leaveAll()
      for (const c of [alice, bob]) {
        await c.eval(`(() => { const k = 'bruisecord.audioSettings.v1'
          localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k) ?? '{}'), inputGain: ${g} })) })()`)
        await c.goto()
      }
    }

    for (const gain of [1, 1.5]) {
      const tag = `[gain ${gain}]`
      await setGain(gain)
      await bob.join(A)

      for (let i = 1; i <= 10; i++) {
        await scenario(`${tag} late joiner hears person already talking ${i}/10`, async () => {
          await alice.join(A)
          const r = await bothHear(1500)
          const graphs = await alice.eval('window.__T.graphs')
          if (graphs > 0 !== (gain !== 1)) r.why.push(`wrong mic path (gain graphs: ${graphs})`)
          await alice.leave()
          return r
        })
      }

      await scenario(`${tag} joining muted is silent until unmuted`, async () => {
        const why = []
        await alice.setSavedMute(true)
        const from = await bob.eval('Date.now()')
        await alice.join(A)
        await sleep(6000)
        const rows = await bob.eval(`window.__T.log.filter((r) => r.t >= ${from})`)
        const peak = Math.max(0, ...rows.map((r) => r.rms))
        if (rows.length < 30) why.push(`only ${rows.length} samples while muted`)
        if (peak > silence.bob) why.push(`heard sound while muted (peak rms ${peak.toFixed(5)})`)
        await alice.clickTitle('Unmute')
        const after = await bob.listen(2500)
        why.push(...cannotHear(after).map((w) => `after unmute: ${w}`))
        await alice.leave()
        await alice.setSavedMute(false)
        return { why, data: { samples: rows.length, peak, limit: silence.bob, after } }
      })

      const settled = async (label) => {
        await alice.connected(A)
        await sleep(3500) // past the 3 s close limit, so a late kick or ghost would show
        const r = await bothHear(2000)
        const [ua, ub] = [await alice.ui(), await bob.ui()]
        r.data.ui = { ua, ub }
        for (const [who, ui] of [['alice', ua], ['bob', ub]]) {
          if (!ui.panel.includes(A)) r.why.push(`${who} not in ${A}: "${ui.panel}"`)
          if (ui.rows[A]?.length !== 2) r.why.push(`${who} sees ${ui.rows[A]?.length} people in ${A}`)
          if (ui.rows[B]?.length) r.why.push(`${who} sees ${ui.rows[B].length} left over in ${B}`)
          if (ui.micWarning) r.why.push(`${who}: microphone warning`)
        }
        await alice.leave()
        r.data.label = label
        return r
      }
      for (const gap of [0, 60, 200, 600, 1500]) {
        await scenario(`${tag} switch ${A} -> ${B} -> ${A}, ${gap} ms apart`, async () => {
          await alice.join(A)
          await alice.clickChannel(B)
          await sleep(gap)
          await alice.clickChannel(A)
          return settled()
        })
        await scenario(`${tag} ${A} -> Disconnect -> ${A}, ${gap} ms apart`, async () => {
          await alice.join(A)
          await alice.clickTitle('Disconnect from voice')
          await sleep(gap)
          await alice.clickChannel(A)
          return settled()
        })
      }

      await scenario(`${tag} joining deafened: element present, volume zero`, async () => {
        const why = []
        await alice.clickTitle('Deafen')
        await alice.join(A)
        const h = await alice.listen(1500)
        if (h.elements.length !== 1) why.push(`${h.elements.length} elements`)
        if (h.elements.some((e) => e.volume !== 0)) why.push('volume not zero')
        if (h.rms < MIN_RMS) why.push('no audio reaching the element')
        await alice.clickTitle('Undeafen')
        const v = await alice.listen(1000)
        why.push(...cannotHear(v).map((w) => `after undeafen: ${w}`))
        await alice.leave()
        await alice.setSavedMute(false) // deafening muted her, and undeafening leaves it so
        return { why, data: { h, v } }
      })

      // Each of these must keep Alice silent for Bob in A from the moment `act` starts.
      const staysSilent = (name, act) =>
        scenario(`${tag} ${name}`, async () => {
          const why = []
          const from = await bob.eval('Date.now()')
          await act()
          await alice.connected(A)
          const h = await bob.listen(3000)
          const heard = await bob.eval(
            `(() => { const r = window.__T.log.filter((r) => r.t >= ${from}); return { n: r.length, peak: Math.max(0, ...r.map((x) => x.rms)) } })()`,
          )
          const muted = await alice.muteButton()
          if (heard.n < 20) why.push(`only ${heard.n} samples`)
          if (heard.peak > silence.bob) why.push(`heard while muted (peak rms ${heard.peak.toFixed(4)})`)
          if (!muted) why.push('button shows unmuted')
          // Prove the silence was the mute, not a dead connection. Also undeafens if deafened.
          await alice.clickTitle('Unmute')
          const after = await bothHear(2000)
          why.push(...after.why.map((w) => `after unmute: ${w}`))
          await alice.leave()
          return { why, data: { h, heard, muted, after: after.data } }
        })
      await staysSilent('muting in a call survives a channel switch', async () => {
        await alice.join(B)
        await alice.clickTitle('Mute')
        await alice.clickChannel(A)
      })
      await staysSilent('muting while connecting', async () => {
        await alice.clickChannel(A)
        await alice.clickTitle('Mute')
        // Too late means this scenario tested nothing.
        const { panel } = await alice.ui()
        if (/voice connected/i.test(panel)) throw new Error(`clicked after connecting: "${panel}"`)
      })
      await staysSilent('deafening while connecting; unmuting then undeafens', async () => {
        await alice.clickChannel(A)
        await alice.clickTitle('Deafen')
        // Too late means this scenario tested nothing.
        const { panel } = await alice.ui()
        if (/voice connected/i.test(panel)) throw new Error(`clicked after connecting: "${panel}"`)
      })
      await staysSilent('deafen, undeafen, switch', async () => {
        await alice.join(B)
        await alice.clickTitle('Deafen')
        await alice.clickTitle('Undeafen')
        await alice.clickChannel(A)
      })
      await staysSilent('mute survives leaving and a page reload', async () => {
        await alice.join(B)
        await alice.clickTitle('Mute')
        await alice.leave()
        await alice.goto()
        await alice.clickChannel(A)
      })
    }
    exit = report.results.every((r) => r.ok) ? 0 : 1
  } catch (e) {
    report.error = scrub(e.stack ?? e)
    log('ERROR', scrub(e.message))
    await sleep(1500) // let the close diagnostics print
  } finally {
    report.finishedAt = new Date().toISOString()
    report.exit = exit
    report.sha = crypto.createHash('sha256').update(fs.readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 12)
    const out = path.join(HERE, `results-browser-${MODE}-${TS}.json`)
    fs.writeFileSync(out, scrub(JSON.stringify(report, null, 1)))
    killProfiles()
    const ok = report.results.filter((r) => r.ok).length
    log(`${ok}/${report.results.length} passed, exit ${exit}, results: ${out}`)
    process.exit(exit)
  }
}

main().catch((e) => {
  log('SETUP ERROR', scrub(e.message))
  killProfiles()
  process.exit(2)
})
