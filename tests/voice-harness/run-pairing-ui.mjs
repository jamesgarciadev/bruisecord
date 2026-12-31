// Clicks through first-time setup, codes and the Owner's page: Olga sets up the server, Fred connects with her code.
//
//   bash deploy/test-env.sh down && bash deploy/test-env.sh up <commit>     (needs an EMPTY database, every time)
//   node tests/voice-harness/run-pairing-ui.mjs [screenshot-dir]
//
// Only against the separate test copy, never the live server: a setup code there would take it over. Opens no window
// and makes no sound: Edge (Windows) runs headless and muted with a throwaway profile, and nobody joins a call.
// The test copy's certificate is accepted by that browser only. Codes are never printed, also when something fails.
// Exit 0 = all passed, 1 = something failed.
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const base = 'https://mist-test.localhost:15443' // fixed on purpose
const API_CONTAINER = 'bruisecord-test-api-1'
const shots = process.argv[2]
if (shots) fs.mkdirSync(shots, { recursive: true })
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hide = (text) => String(text).replace(/\b\d{6}\b/g, '<code>').replace(/\b[A-Z2-9]{4}(-?[A-Z2-9]{4}){3}\b/gi, '<setup code>')

let failed = 0
function check(name, passed, detail = '') {
  if (!passed) failed++
  console.log(passed ? 'ok  ' : 'FAIL', name, passed ? '' : hide(detail))
}

// ---- browser ----
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bruisecord-pairui-'))
let edge, ws
let nextId = 0
const waiting = new Map()
const asked = [] // the questions pages asked with confirm(); all are answered with yes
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
    '--ignore-certificate-errors', 'about:blank',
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
    else if (m.method === 'Page.javascriptDialogOpening') {
      asked.push(m.params.message)
      send('Page.handleJavaScriptDialog', { accept: true }, m.sessionId).catch(() => undefined)
    } else if (m.method === 'Runtime.exceptionThrown')
      check('no script errors on the page', false, m.params.exceptionDetails.exception?.description?.slice(0, 300))
  }
}

/** Someone with a browser of their own: separate cookies, so a separate device. */
class Person {
  constructor(name) {
    this.name = name
    this.user = { username: `${name.toLowerCase()}_${crypto.randomBytes(3).toString('hex')}`, pass: crypto.randomBytes(12).toString('base64url') + 'aA1!' }
  }
  async open(url) {
    const { browserContextId } = await send('Target.createBrowserContext')
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId, width: 1360, height: 850 })
    this.session = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId
    await send('Runtime.enable', {}, this.session)
    await send('Page.enable', {}, this.session)
    await this.goto(url)
  }
  /** A real page load, not a click inside the app. */
  async goto(url) {
    await this.js('window.__old = true')
    await send('Page.navigate', { url: base + url }, this.session)
    for (let i = 0; i < 100; i++) {
      await sleep(100)
      if (await this.js(`!window.__old && !!document.querySelector('#app')?.children.length`).catch(() => false)) return
    }
    throw new Error(`${this.name}: ${url} did not load`)
  }
  async js(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.session)
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description ?? 'script failed'}`)
    return r.result.value
  }
  async sees(name, expression, ms = 15_000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100))
      if (await this.js(`!!(${expression})`)) return check(name, true)
    check(name, false, `at ${await this.js('location.pathname')}: ${(await this.js('document.body.innerText')).slice(0, 400).replace(/\n/g, ' | ')}`)
    throw new Error(`stopped at: ${name}`) // everything after builds on it
  }
  async click(element) {
    const at = await this.js(`(() => { const e = ${element}; if (!e || e.disabled) return null; e.scrollIntoView({ block: 'nearest' })
      const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] })()`)
    if (!at) throw new Error(`${this.name} has nothing to click: ${element}`)
    for (const type of ['mousePressed', 'mouseReleased'])
      await send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: 'left', clickCount: 1 }, this.session)
    await sleep(150)
  }
  /** Replaces what is there. */
  async type(selector, text) {
    await this.js(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select() })()`)
    await send('Input.insertText', { text }, this.session)
  }
  async shot(name) {
    if (!shots) return
    const { data } = await send('Page.captureScreenshot', {}, this.session)
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'))
  }
  async phoneShot(name) {
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }, this.session)
    await sleep(300)
    await this.shot(name)
    check(`${name}: fits a phone's width`, await this.js('document.documentElement.scrollWidth <= innerWidth'))
    await send('Emulation.clearDeviceMetricsOverride', {}, this.session)
    await sleep(300)
  }
  async enterCode(code, device) {
    await this.type('input[name=code]', code)
    if (device) await this.type('input[name=device]', device)
    await this.click(submit)
  }
  async register() {
    await this.type('input[type=email]', `${this.user.username}@example.com`)
    await this.type('input[autocomplete=username]', this.user.username)
    await this.type('input[type=password]', this.user.pass)
    await this.js(`(() => { const e = document.querySelector('input[type=date]'); e.value = '1990-01-01'; e.dispatchEvent(new Event('input')) })()`)
    await this.click(`document.querySelector('input[type=checkbox]')`)
    await this.click(submit)
  }
  async logIn() {
    await this.type('input[autocomplete=username]', this.user.username)
    await this.type('input[type=password]', this.user.pass)
    await this.click(submit)
  }
  async settings(page) {
    await this.click(titled('User settings'))
    await this.sees(`${this.name}: settings open`, dialog)
    if (page) await this.click(exact('nav button', page))
  }
  closeSettings() { return this.click(titled('Close settings (Esc)')) }
}

// ---- where things are ----
const exact = (selector, text) =>
  `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`
const titled = (title) => `document.querySelector('button[title=${JSON.stringify(title)}]')`
const says = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`
const at = (pathname) => `location.pathname === ${JSON.stringify(pathname)}`
const submit = `document.querySelector('button[type=submit]')`
const alert = `document.querySelector('[role=alert]')`
const dialog = `document.querySelector('[role=dialog][aria-label="User settings"]')`
const shownCode = `(document.querySelector('[data-code]')?.textContent.trim() ?? '')`
const row = (person) => `document.querySelector('[data-account=${JSON.stringify(person.user.username)}]')`
const inRow = (person, text) => `[...(${row(person)}?.querySelectorAll('button') ?? [])].find((e) => e.textContent.trim() === ${JSON.stringify(text)})`

function setupCode() {
  const printed = execFileSync('docker', ['exec', API_CONTAINER, 'dotnet', 'Brucecord.Api.dll', 'setup-code'], { encoding: 'utf8', stdio: 'pipe' })
  const code = printed.match(/\b[A-Z2-9]{4}(?:-[A-Z2-9]{4}){3}\b/)?.[0]
  if (!code) throw new Error('setup-code printed no code')
  return code
}

async function flow(olga, fred) {
  // ---- the block itself: without a code there is only the page asking for one ----
  await olga.open('/')
  await olga.sees('block: a new browser is asked to set up the server', `${at('/connect')} && ${says('Set up Mist')}`)
  for (const url of ['/login', '/register', '/guild/00000000-0000-0000-0000-000000000000']) {
    await olga.goto(url)
    await olga.sees(`block: ${url.split('/')[1]} goes back to the code page`, `${at('/connect')} && !document.querySelector('input[type=password]')`)
  }
  check('block: the server refuses it too', (await olga.js(`fetch('/api/guilds').then(async (r) => r.status + ' ' + (await r.json()).code)`)) === '403 device_required')
  await olga.shot('setup')
  await olga.phoneShot('setup-phone')

  // ---- first-time setup ----
  await olga.goto('/') // the page remembers where she was going, and that was a server that doesn't exist
  check('setup: Connect waits for a whole code', await olga.js(`${submit}.disabled`))
  await olga.enterCode('AAAA-BBBB-CCCC-DDDD')
  await olga.sees('setup: a wrong code is refused', `${alert}?.textContent.includes('wrong')`)
  await olga.enterCode(setupCode(), "Olga's PC")
  await olga.sees('setup: connected', `${says('This device is connected')} && ${says('becomes the owner')}`)
  await olga.click(exact('a', 'Create an account'))
  await olga.sees('sign-up: says what the owner can see', `${at('/register')} && ${says('internet addresses you connect from')} && !${says('Invite code')}`)
  await olga.register()
  await olga.sees('sign-up: she is in', `${at('/')} && ${says('No friends yet')}`)

  // ---- making codes, before there is any server ----
  await olga.settings('Connect a friend')
  await olga.click(exact('button', 'Make a code'))
  await olga.sees('code: six digits with a countdown', `/^\\d{6}$/.test(${shownCode}) && /Runs out in [23]:\\d\\d/.test(document.body.innerText)`)
  const first = await olga.js(shownCode)
  const clock = `document.body.innerText.match(/Runs out in (\\d:\\d\\d)/)?.[1]`
  const before = await olga.js(clock)
  await olga.sees('code: it counts down', `${clock} && ${clock} !== '${before}'`, 5000)
  await olga.goto('/')
  await olga.settings('Connect a friend')
  await olga.sees('code: still there after a reload', `!!${shownCode}`)
  check('code: and it is the same one', (await olga.js(shownCode)) === first)
  await olga.click(exact('button', 'Make a new code'))
  await sleep(1000)
  const second = await olga.js(shownCode)
  check('code: a new one replaces it', /^\d{6}$/.test(second) && second !== first) // equal by chance once in a million runs
  await olga.closeSettings()

  // ---- a server to be invited to ----
  await olga.click(titled('Add a server'))
  await olga.type('input[placeholder="Server name"]', 'Pairing check')
  await olga.click(exact('button', 'Create'))
  await olga.sees('Olga makes a server', `location.pathname.startsWith('/guild/')`)
  const invite = await olga.js(`(async () => {
    const { accessToken } = await (await fetch('/api/auth/refresh', { method: 'POST' })).json()
    const headers = { 'Content-Type': 'application/json', [['Author', 'ization'].join('')]: ['Bearer', accessToken].join(' ') }
    const r = await fetch('/api/guilds/' + location.pathname.split('/')[2] + '/invites', { method: 'POST', headers, body: '{}' })
    return (await r.json()).code
  })()`)
  await olga.settings('Connect a friend')
  await olga.sees('code: also from inside a server', `${shownCode} === '${second}'`)

  // ---- a friend ----
  await fred.open(`/invite/${invite}`)
  await fred.sees('friend: asked for a 6-digit code', `${at('/connect')} && ${says('Connect to Mist')}`)
  await fred.shot('connect')
  await fred.enterCode(first)
  await fred.sees('friend: the replaced code is refused', `${alert}?.textContent.includes('wrong')`)
  await fred.enterCode(second, "Fred's laptop")
  await fred.sees('friend: connected', says('This device is connected'))
  await olga.sees('code: Olga sees that it was used', says('The code was used: the device is connected.'))
  await olga.shot('code-used')
  await olga.click(exact('nav button', 'People & devices'))
  await olga.sees('owner page: his device is there before he has an account', `document.querySelector('[data-unused]')?.innerText.includes("Fred's laptop")`)
  await fred.click(exact('a', 'Create an account'))
  await fred.sees('friend: sign-up page', at('/register'))
  await fred.register()
  await fred.sees('friend: carries on to the invite', exact('button', 'Join server'), 20_000)
  await fred.click(exact('button', 'Join server'))
  await fred.sees('friend: is in the server', `location.pathname.startsWith('/guild/')`)
  await fred.settings()
  check('friend: no pages of the owner', !(await fred.js(`${says('Connect a friend')} || ${says('People & devices')}`)))

  // ---- the Owner's page ----
  const people = async () => {
    await olga.goto('/')
    await olga.settings('People & devices')
    await olga.sees('owner page: open', `${row(olga)} && ${row(fred)}`)
  }
  await people()
  check('owner page: her own device is marked', await olga.js(`${row(olga)}.innerText.includes('this device') && !${row(fred)}.innerText.includes('this device')`))
  check('owner page: his device, and whose code it was', await olga.js(`${row(fred)}.innerText.includes("Fred's laptop") && ${row(fred)}.innerText.includes('code from')`))
  check('owner page: an address for each', await olga.js(`[${row(olga)}, ${row(fred)}].every((e) => /Addresses \\([1-9]/.test(e.textContent))`))
  check('owner page: nobody is waiting any more', !(await olga.js(`!!document.querySelector('[data-unused]')`)))
  await olga.shot('people')
  await olga.phoneShot('people-phone')

  const setRole = (role) => olga.js(`(() => { const e = ${row(fred)}.querySelector('select'); e.value = '${role}'; e.dispatchEvent(new Event('change')) })()`)
  const saved = (role) => olga.sees(`roles: ${role} is saved`, `(() => { const e = ${row(fred)}?.querySelector('select'); return e?.value === '${role}' && !e.disabled })()`)
  await setRole('Admin')
  await sleep(300)
  await saved('Admin')
  await fred.goto('/')
  await fred.settings()
  await fred.sees('roles: an admin can make codes', exact('nav button', 'Connect a friend'))
  check('roles: but not see the owner page', !(await fred.js(`!!${exact('nav button', 'People & devices')}`)))
  await setRole('Member')
  await sleep(300)
  await saved('Member')

  await olga.click(inRow(olga, 'Remove'))
  await olga.sees('devices: her only one stays', `${alert}?.textContent.includes('only device')`)
  check('devices: and she was warned that it is this one', asked.at(-1)?.includes('the device you are using now'))

  await olga.click(inRow(fred, 'Disable'))
  await olga.sees('disable: shown', inRow(fred, 'Enable'))
  check('disable: she was asked first', asked.at(-1)?.startsWith('Disable '))
  await fred.goto('/')
  await fred.sees('disable: he is signed out', at('/login'))
  await fred.logIn()
  await fred.sees('disable: and can not log in', `${alert}?.textContent.includes('disabled')`)
  await olga.click(inRow(fred, 'Enable'))
  await olga.sees('enable: shown', inRow(fred, 'Disable'))
  await fred.logIn()
  await fred.sees('enable: he can log in again', `${at('/')} && ${says('Pairing check')}`)

  await sleep(1500) // lets his live connection open
  await olga.click(inRow(fred, 'Remove'))
  await fred.sees('remove: his page leaves without a click', `${at('/connect')} && ${says('This device was removed')}`)
  check('remove: she was told whom it affects', asked.at(-1)?.includes("Fred's laptop"))
  await olga.sees('remove: gone from the list', `${row(fred)}?.innerText.includes('No connected devices.')`)
  await fred.shot('removed')
  await fred.goto('/login')
  await fred.sees('remove: the login page is closed to him', at('/connect'))
  await fred.enterCode(second)
  await fred.sees('remove: his old code does not help', `${alert}?.textContent.includes('wrong')`)
}

try {
  await startBrowser()
  await flow(new Person('Olga'), new Person('Fred'))
} catch (e) {
  check('finished', false, e.message)
} finally {
  if (ws) await send('Browser.close').catch(() => undefined)
  edge?.kill()
  await sleep(1000)
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 }) } catch { /* Edge may still hold a file */ }
}
console.log(failed ? `${failed} FAILED` : 'ALL PASSED')
process.exit(failed ? 1 : 0)
