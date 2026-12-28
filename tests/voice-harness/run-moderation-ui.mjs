// Clicks through the moderation screens: Alice owns a server, Bob is a member. Carol and Dave join for Lock In.
//
//   node tests/voice-harness/run-moderation-ui.mjs https://localhost:5173 [screenshot-dir]
//
// Needs the web page, API and LiveKit running, and Edge (Windows). Opens no window and makes no sound: Edge runs headless, muted,
// with a fake microphone. The first run signs up four accounts and keeps them in creds-ui.json (git-ignored);
// each run makes a new server and deletes it. Uses all 5 logins a minute the API allows, so leave a minute
// between runs. It checks what each person sees, NOT whether anyone can hear anything (that is M11/M12).
// Exit 0 = all passed, 1 = something failed.
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0' // local certificate
const base = (process.argv[2] ?? 'https://localhost:5173').replace(/\/$/, '')
if (!['localhost', '127.0.0.1'].includes(new URL(base).hostname)) throw new Error('Only against this machine.')
const shots = process.argv[3]
if (shots) fs.mkdirSync(shots, { recursive: true })
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const ACCOUNTS = path.join(import.meta.dirname, 'creds-ui.json')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
function check(name, passed, detail = '') {
  if (!passed) failed++
  console.log(passed ? 'ok  ' : 'FAIL', name, passed ? '' : detail)
}

// ---- accounts ----
const run = crypto.randomBytes(3).toString('hex')
async function api(method, url, body, as) {
  const headers = { 'Content-Type': 'application/json' }
  if (as) headers[['Author', 'ization'].join('')] = ['Bearer', as.access].join(' ')
  const res = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : null
}
/** Signs up once and logs in after that: the API allows 3 sign-ups an hour, shared with the other harnesses. */
async function account(name, needsToken = true) {
  const saved = fs.existsSync(ACCOUNTS) ? JSON.parse(fs.readFileSync(ACCOUNTS, 'utf8')) : {}
  const known = saved[name]
  if (known && !needsToken) return known
  const user = known ?? { username: `ui${name}_${run}`.toLowerCase(), pass: crypto.randomBytes(12).toString('base64url') + 'aA1!' }
  const body = known
    ? { identifier: user.username }
    : { email: `${user.username}@example.com`, username: user.username, displayName: name, dateOfBirth: '1990-01-01', agreeTerms: true }
  body['password'] = user.pass
  const { accessToken } = await api('POST', known ? '/api/auth/login' : '/api/auth/register', body)
  if (!known) fs.writeFileSync(ACCOUNTS, JSON.stringify({ ...saved, [name]: user }, null, 2))
  return { ...user, access: accessToken }
}

// ---- browser ----
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bruisecord-modui-'))
let edge, ws
let nextId = 0
const waiting = new Map()
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result)))
    ws.send(JSON.stringify({ id, method, params, sessionId }))
  })
}
async function startBrowser() {
  edge = spawn(EDGE, [
    '--headless=new', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
    '--ignore-certificate-errors', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', 'about:blank',
  ], { stdio: 'ignore' })
  let port
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100)
    try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n') } catch { /* not yet */ }
  }
  if (!port) throw new Error('Edge did not start.')
  ws = new WebSocket(`ws://127.0.0.1:${port[0]}${port[1]}`)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data)
    if (m.id) { waiting.get(m.id)?.(m); waiting.delete(m.id) }
    else if (m.method === 'Runtime.exceptionThrown')
      check('no script errors on the page', false, m.params.exceptionDetails.exception?.description?.slice(0, 300))
  }
}

class Person {
  constructor(name, user) { this.name = name; this.user = user }
  async open() {
    const { browserContextId } = await send('Target.createBrowserContext')
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, width: 1360, height: 850 })
    this.session = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
    await send('Runtime.enable', {}, this.session)
    await send('Page.enable', {}, this.session)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      window.__played = []
      const play = HTMLAudioElement.prototype.play
      HTMLAudioElement.prototype.play = function () {
        if (!window.__played.includes(this)) window.__played.push(this)
        return play.call(this)
      }
      // Boosted people play through Web Audio instead: listen in on whatever reaches the speakers there.
      window.__taps = []
      const connect = AudioNode.prototype.connect
      AudioNode.prototype.connect = function (to, ...rest) {
        if (to instanceof AudioDestinationNode) {
          const tap = this.context.createAnalyser()
          connect.call(this, tap)
          window.__taps.push(tap)
        }
        return connect.call(this, to, ...rest)
      }` }, this.session)
    await send('Page.navigate', { url: `${base}/login` }, this.session)
  }
  async js(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.session)
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description ?? expression}`)
    return r.result.value
  }
  async sees(name, expression, ms = 15_000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100))
      if (await this.js(`!!(${expression})`)) return check(name, true)
    check(name, false, (await this.js('document.body.innerText')).slice(0, 400).replace(/\n/g, ' | '))
  }
  async click(element, button = 'left') {
    const at = await this.js(`(() => { const e = ${element}; if (!e) return null; e.scrollIntoView({ block: 'nearest' })
      const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
    if (!at) throw new Error(`${this.name} has nothing to click: ${element}`)
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button, clickCount: 1 }, this.session)
    await sleep(150)
  }
  async type(selector, text) {
    await this.js(`document.querySelector(${JSON.stringify(selector)}).focus()`)
    await send('Input.insertText', { text }, this.session)
  }
  async shot(name) {
    if (!shots) return
    const { data } = await send('Page.captureScreenshot', {}, this.session)
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'))
  }
  async login(invite) {
    await this.open()
    await this.sees(`${this.name}: login page`, `document.querySelector('input[type=password]')`)
    await this.type('input:not([type=password])', this.user.username)
    await this.type('input[type=password]', this.user.pass)
    await this.click(`document.querySelector('button[type=submit]')`)
    if (invite) { // joins through the screen, which saves an API login and opens the server
      await this.sees(`${this.name}: logged in`, `!document.querySelector('input[type=password]')`)
      await send('Page.navigate', { url: `${base}/invite/${invite}` }, this.session)
      await this.sees(`${this.name}: invited`, exact('button', 'Join server'))
      await this.click(exact('button', 'Join server'))
    } else {
      const server = `[...document.querySelectorAll('li button')].find((e) => e.textContent.includes(${JSON.stringify(SERVER)}))`
      await this.sees(`${this.name}: logged in and sees the server`, server)
      await this.click(server)
    }
    await this.sees(`${this.name}: member list`, member(this.name))
  }
}

// ---- where things are ----
const SERVER = `UI check ${run}`
const exact = (selector, text) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`
const member = (name) =>
  `[...document.querySelectorAll('aside[aria-label="Members"] li')].find((e) => e.textContent.includes(${JSON.stringify(name)}))`
const says = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`
const item = (text) => exact('[role^=menuitem]', text)
const button = (title) => `document.querySelector('button[title=${JSON.stringify(title)}]')`
const voiceChannel = (name) =>
  `[...document.querySelectorAll('button')].find((e) => e.textContent.includes('🔊') && e.textContent.trim().endsWith(${JSON.stringify(name)}))`
/** Every audio element the page has started, collected by the script added in Person.open(). */
const sound = `(window.__played ?? []).filter((e) => e.srcObject?.active)`
/**
 * The loudest moment in 2.5 s of what Web Audio plays, i.e. of boosted people. A tap still returns the old sound for
 * about 60 ms after it is disconnected, so wait first. While its context sleeps it returns the last sound forever, so
 * a wave only counts if it differs from the one before.
 */
const boostPeak = `(async () => {
  let peak = 0
  await new Promise((r) => setTimeout(r, 100))
  const last = new Map()
  for (let i = 0; i < 50; i++) {
    for (const tap of window.__taps) {
      const wave = new Float32Array(tap.fftSize)
      tap.getFloatTimeDomainData(wave)
      const before = last.get(tap)
      last.set(tap, wave)
      if (before && wave.some((x, n) => x !== before[n])) peak = wave.reduce((m, x) => Math.max(m, Math.abs(x)), peak)
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  return peak
})()`
const slide = (label, to) => `(() => { const e = document.querySelector('input[aria-label="Volume for ${label}"]')
  e.value = ${to}; e.dispatchEvent(new Event('input')); return e.value })()`
/** Bob's row under a voice channel in the sidebar. */
const inChannel = (name) =>
  `[...(${voiceChannel(name)}?.parentElement.nextElementSibling?.children ?? [])].find((e) => e.textContent.includes('Bob'))`

/**
 * Two groups of two in one call, checked on every page's real audio elements. Each person sets the others to a volume
 * of their own first, so that an element tells whose voice it is.
 */
async function sharedLockIn(alice, bob, carol, dave) {
  const everyone = [alice, bob, carol, dave]
  const LEVEL = { Alice: 90, Bob: 80, Carol: 70, Dave: 60 }
  const hears = `${sound}.filter((e) => !e.muted).map((e) => Math.round(e.volume * 100)).sort().join()`
  const onlyHears = (who, others, what) => {
    const want = others.map((p) => LEVEL[p.name]).sort().join()
    return who.sees(`shared: ${what}: ${who.name} hears ${others.map((p) => p.name).join(', ')}`, `${sound}.length === ${everyone.length - 1} && ${hears} === '${want}'`)
  }
  const rest = (who) => everyone.filter((p) => p !== who)
  const numbered = (n) => `document.querySelectorAll('main [aria-label="Lock In ${n}"], ul [aria-label="Lock In ${n}"]').length`

  await dave.click(voiceChannel('General'))
  await dave.sees('Dave joins voice', says('Voice Connected'), 25_000)
  for (const who of everyone) {
    await who.sees(`${who.name} gets all three voices`, `${sound}.length === 3`)
    for (const p of rest(who)) await who.js(slide(`${p.name} for you`, LEVEL[p.name]))
    await onlyHears(who, rest(who), 'before')
  }

  await alice.click(exact('button', 'Lock In'))
  await alice.sees('shared: Bob is ticked from last time', `document.querySelector('input[type=checkbox][aria-label="Lock in Bob"]')?.checked`)
  await alice.click(exact('button', 'Start'))
  await onlyHears(alice, [bob], 'started')
  await bob.sees('shared: Bob is asked', says('Alice wants to lock in with you.'))
  await onlyHears(bob, rest(bob), 'asked, not answered')
  await bob.shot('lock-in-invited')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }, bob.session)
  await sleep(300)
  await bob.shot('lock-in-invited-phone')
  await send('Emulation.clearDeviceMetricsOverride', {}, bob.session)
  await sleep(300)
  await alice.sees('shared: no answer yet', says('No answer yet'))
  await bob.click(exact('button', 'Not now'))
  await alice.sees('shared: not now', says('Not joined'))
  await onlyHears(bob, rest(bob), 'not now')
  await bob.click(exact('button', 'Join Alice’s Lock In'))
  await onlyHears(bob, [alice], 'joined later after all')

  await carol.click(exact('button', 'Lock In'))
  await carol.sees('shared: Alice and Bob can not be picked', `['Alice', 'Bob'].every((n) => document.querySelector(\`input[type=checkbox][aria-label="Lock in \${n}"]\`)?.disabled)`)
  await carol.shot('lock-in-choosing')
  await carol.click(`document.querySelector('input[type=checkbox][aria-label="Lock in Dave"]')`)
  await carol.click(exact('button', 'Start'))
  await dave.sees('shared: Dave is asked', says('Carol wants to lock in with you.'))
  await dave.click(exact('button', 'Join'))
  await onlyHears(dave, [carol], 'two groups')
  await onlyHears(carol, [dave], 'two groups')
  await onlyHears(alice, [bob], 'two groups')
  await onlyHears(bob, [alice], 'two groups')
  for (const who of everyone) await who.sees(`shared: ${who.name} sees both group numbers`, `${numbered(1)} >= 2 && ${numbered(2)} >= 2`)
  await alice.shot('lock-in-shared')

  await bob.js('window.__old = true')
  await send('Page.reload', {}, bob.session)
  await bob.sees('shared: Bob reloads the page', `!window.__old && ${voiceChannel('General')}`)
  await bob.click(voiceChannel('General'))
  await bob.sees('shared: and is back in the call', says('Voice Connected'), 25_000)
  await onlyHears(bob, [alice], 'back in the same group')
  await onlyHears(alice, [bob], 'after his reload')

  await dave.click(button('Disconnect from voice'))
  everyone.pop()
  await carol.sees('shared: Carol is told it ended', says('Your Lock In has ended. You can hear everyone again.'))
  await onlyHears(carol, [alice, bob], 'her group ended')
  await alice.click(exact('button', 'End Lock In'))
  await onlyHears(alice, [bob, carol], 'she ended it')
  await onlyHears(bob, [alice, carol], 'she ended it')
}

async function flow(alice, bob, carol, dave) {
  const act = async (label, on = member('Bob')) => {
    await alice.click(on, 'right')
    await alice.click(item(label))
  }
  await bob.click(member('Alice'), 'right')
  check('a member gets no menu on the owner', !(await bob.js(`!!document.querySelector('[role=menu][aria-label^=Actions]')`)))

  await bob.click(voiceChannel('General'))
  await bob.sees('Bob joins voice', says('Voice Connected'), 25_000)
  await bob.sees('his mic is on', button('Mute'))
  await alice.sees('Alice sees him there', inChannel('General'))
  await alice.click(member('Bob'), 'right')
  await alice.shot('menu')
  await alice.click(item('Server Mute'))
  await bob.sees('muted: he is told', says('A moderator muted you.'))
  await bob.sees('muted: button locked', `${button('Muted in this server by a moderator')}?.getAttribute('aria-disabled') === 'true'`)
  await bob.shot('muted')

  await act('Lounge', inChannel('General'))
  await bob.sees('moved: he is told', says('A moderator moved you to Lounge.'))
  await alice.sees('moved: Alice gets the result', says('Moved Bob to Lounge.'))
  await alice.sees('moved: he is in Lounge', inChannel('Lounge'))
  check('moved: and not in General', !(await alice.js(`!!${inChannel('General')}`)))
  await bob.sees('moved: still muted', button('Muted in this server by a moderator'))

  await act('Room Mute', inChannel('Lounge'))
  await act('Server Mute')
  await bob.sees('room mute on top: lifting the server mute says what is left', says("You're still muted in this room."))
  await bob.sees('room mute: button locked', `${button('Muted in this room by a moderator')}?.getAttribute('aria-disabled') === 'true'`)
  await bob.shot('room-muted')
  await act('Room Mute', inChannel('Lounge'))
  await bob.sees('unmuted: mic back on', says('A moderator unmuted you. Your microphone is on.'))
  await act('Server Deafen')
  await bob.sees('deafened: both buttons locked', `${button('Deafened by a moderator')} && ${button('Muted in this server by a moderator')}`)
  await act('Server Deafen')
  await bob.sees('undeafened', says('A moderator undeafened you.'))

  await act('Moderator')
  await alice.sees('made a moderator', `${member('Bob')}.textContent.includes('Moderator')`)
  await act('Member')
  await alice.sees('and back', `!${member('Bob')}.textContent.includes('Moderator')`)

  await act('Disconnect')
  await bob.sees('disconnected: he is told', says('A moderator disconnected you from voice. You can join again.'))
  await sleep(1500)
  check('disconnected: he stays out', !(await bob.js(says('Voice Connected'))))

  await bob.click(voiceChannel('General'))
  await bob.sees('he can rejoin', says('Voice Connected'), 25_000)

  // Lock In, checked on Alice's real audio elements and not only on what the screen says.
  await carol.click(voiceChannel('General'))
  await carol.sees('Carol joins voice', says('Voice Connected'), 25_000)
  await alice.click(voiceChannel('General'))
  await alice.sees('Alice joins too', says('Voice Connected'), 25_000)
  await alice.sees('and gets both voices', `${sound}.length === 2`)
  check('Lock In: he is audible before', await alice.js(`${sound}.every((e) => !e.muted)`))
  await alice.click(exact('button', 'Lock In'))
  await alice.click(`document.querySelector('input[type=checkbox][aria-label="Lock in Bob"]')`)
  await alice.click(exact('button', 'Start'))
  await alice.sees('Lock In: both bars', `${says('Locked in (1)')} && ${says('Everyone else (1)')}`)
  await alice.sees('Lock In: exactly one of the two is muted', `${sound}.filter((e) => e.muted).length === 1`)
  await alice.js(`window.__others = ${sound}.find((e) => e.muted); window.__picked = ${sound}.find((e) => !e.muted); 0`)
  await alice.js(`window.__others.muted = false`)
  await alice.sees('Lock In: muted again when LiveKit unmutes them, the chosen untouched', `window.__others.muted && !window.__picked.muted`)
  await alice.shot('lock-in')
  check('boost: nothing goes through Web Audio at 100', (await alice.js(boostPeak)) < 0.001)
  check('boost: the bar goes to 150', (await alice.js(slide('locked in', 150))) === '150')
  await alice.sees('boost: his element is muted', 'window.__picked.muted')
  const loud = await alice.js(boostPeak)
  check('boost: and he is heard through Web Audio', loud > 0.01, `peak ${loud}`)
  await alice.js(`window.__picked.muted = false`)
  await alice.sees('boost: not doubled when LiveKit unmutes him', 'window.__picked.muted')
  await alice.shot('boost')
  await alice.js(slide('locked in', 100))
  await alice.sees('boost: back on his element at 100', '!window.__picked.muted && window.__picked.volume === 1')
  const after = await alice.js(boostPeak)
  check('boost: and gone from Web Audio', after < 0.001, `peak ${after}`)
  const engine = `window.__taps.at(-1).context.state`
  await alice.sees('boost: the audio engine goes to sleep', `${engine} === 'suspended'`)
  await sleep(1500)
  check('boost: and stays asleep', (await alice.js(engine)) === 'suspended')
  await alice.js(slide('locked in', 150))
  await alice.sees('boost: it wakes up when needed', `${engine} === 'running' && window.__picked.muted`)
  const again = await alice.js(boostPeak)
  check('boost: and he is heard again', again > 0.01, `peak ${again}`)
  await alice.js(slide('locked in', 100))
  await alice.click(`document.querySelector('button[aria-label="Mute locked in"]')`)
  await alice.sees('Lock In: muting the bar mutes him', `${sound}.every((e) => e.muted)`)
  await alice.js(`${sound}.forEach((e) => { e.muted = false })`) // what LiveKit's startAudio() does
  await alice.sees('Lock In: muted again when LiveKit unmutes him', `${sound}.every((e) => e.muted)`)
  await alice.click(exact('button', 'End Lock In'))
  await alice.sees('Lock In: ending it brings him back', `${sound}.every((e) => !e.muted)`)
  await sharedLockIn(alice, bob, carol, dave)

  // The log is open during the kick, so its entry has to arrive live.
  check('mod-log: Bob has none', !(await bob.js(`!!${exact('button', 'mod-log')}`)))
  await alice.click(exact('button', 'mod-log'))
  const log = `(document.querySelector('section[aria-label=mod-log]')?.innerText ?? '')`
  await alice.sees('mod-log: the room mute', `${log}.includes('muted Bob in Lounge')`)
  await alice.sees('mod-log: the move', `${log}.includes('moved Bob from General to Lounge')`)
  await alice.sees('mod-log: the disconnect', `${log}.includes('disconnected Bob from Lounge')`)

  await act('Kick from Server')
  await alice.sees('kick asks first', `document.querySelector('[role=dialog][aria-label^=Kick]')`)
  await alice.type('[role=dialog] input', 'läuft 🎉')
  await alice.shot('kick')
  await alice.click(exact('[role=dialog] button', 'Kick'))
  await bob.sees('kicked: he is told', says(`You're no longer a member of ${SERVER}.`))
  check('kicked: out of the call', !(await bob.js(says('Voice Connected'))))
  await alice.sees('the voice still there is Carol\'s', `${sound}.length === 1 && Math.round(${sound}[0].volume * 100) === 70`)
  await alice.sees('kicked: gone from the list', `!${member('Bob')}`)
  await alice.sees('mod-log: the kick with its reason, live', `/kicked Bob[^]*läuft 🎉/.test(${log})`)
  await alice.shot('mod-log')
}

const users = []
let guild
try {
  users.push(await account('Alice'), await account('Bob', false), await account('Carol', false), await account('Dave', false))
  const [alice, bob, carol, dave] = users
  guild = await api('POST', '/api/guilds', { name: SERVER }, alice)
  await api('POST', `/api/guilds/${guild.id}/channels`, { name: 'Lounge', type: 'voice' }, alice)
  const invite = await api('POST', `/api/guilds/${guild.id}/invites`, {}, alice)
  await startBrowser()
  const people = [new Person('Alice', alice), new Person('Bob', bob), new Person('Carol', carol), new Person('Dave', dave)]
  for (const p of people) await p.login(p.name !== 'Alice' && invite.code)
  await flow(...people)
} catch (e) {
  check('finished', false, e.message)
} finally {
  await send('Browser.close').catch(() => undefined)
  edge?.kill()
  if (guild) await api('DELETE', `/api/guilds/${guild.id}`, undefined, users[0]).catch((e) => check('server deleted', false, e.message))
  await sleep(1000)
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }) } catch { /* Edge may still hold a file */ }
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED')
process.exit(failed ? 1 : 0)
