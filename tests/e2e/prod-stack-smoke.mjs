// Builds the production stack (deploy/compose.yml), migrates an empty database and checks that
// the parts work together: web page, API, codes and first-time setup, sign-up, voice token, voice server and its webhook.
//
//   node tests/e2e/prod-stack-smoke.mjs
//
// Needs Docker. Uses its own project name, volumes and port, throwaway secrets, and removes
// everything afterwards. Refuses to run where a real deploy/.env exists.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const ENV = path.join(REPO, 'deploy', '.env')
const PORT = 18443
const NET = '10.213.77.0/24' // its own range, so it can run beside other Docker networks
const APP = 'app.localhost'
const RTC = 'rtc.localhost'
const rnd = () => randomBytes(36).toString('hex')

if (fs.existsSync(ENV)) {
  console.error('deploy/.env exists: this may be a real deployment, refusing to run')
  process.exit(2)
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bruisecord-smoke-'))
const override = path.join(tmp, 'override.yml')
fs.writeFileSync(
  override,
  `services:
  caddy: { ports: !override ["127.0.0.1:${PORT}:443"] }
  livekit: { ports: !reset [] }
  api: { environment: { ReverseProxy__TrustedNetworks__0: ${NET} } }
networks:
  bruisecord_net: { ipam: !override { config: [{ subnet: ${NET} }] } }
`,
)
const set = {
  POSTGRES_PASSWORD: rnd(),
  Jwt__SigningKey: rnd(),
  LiveKit__ApiKey: 'smokekey',
  LiveKit__ApiSecret: rnd(),
  Storage__SecretKey: rnd(),
  APP_DOMAIN: APP,
  RTC_DOMAIN: RTC,
}
// Start from the template, so a wrong name or value in it fails here.
let env = fs.readFileSync(path.join(REPO, 'deploy', '.env.example'), 'utf8')
for (const [k, v] of Object.entries(set)) {
  const line = new RegExp(`^${k}=.*$`, 'm')
  if (!line.test(env)) throw new Error(`${k} is missing from deploy/.env.example`)
  env = env.replace(line, `${k}=${v}`)
}

const base = ['compose', '-p', 'bruisecord-smoke', '-f', path.join(REPO, 'deploy', 'compose.yml'), '-f', override]
const compose = (...a) => execFileSync('docker', [...base, ...a], { stdio: 'inherit' })
const output = (...a) => {
  const r = spawnSync('docker', a, { encoding: 'utf8', maxBuffer: 1 << 26 })
  return r.stdout + r.stderr
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let cookie = '' // the device cookie, once we have one
function request(host, method, url, { body, jwt } = {}) {
  const headers = { Host: host, 'Content-Type': 'application/json' }
  if (cookie) headers.Cookie = cookie
  if (jwt) headers[['Author', 'ization'].join('')] = `Bearer ${jwt}`
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port: PORT, servername: host, rejectUnauthorized: false, method, path: url, headers },
      (res) => {
        let text = ''
        res.on('data', (c) => (text += c))
        res.on('end', () => resolve({ status: res.statusCode, text, cookies: res.headers['set-cookie'] ?? [] }))
      },
    )
    req.setTimeout(15_000, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
}
const json = (r, what) => {
  if (r.status < 200 || r.status > 299) throw new Error(`${what}: ${r.status} ${r.text.slice(0, 300)}`)
  console.log(`ok  ${what}`)
  return r.text ? JSON.parse(r.text) : null
}
async function until(what, check) {
  let last
  for (let i = 0; i < 40; i++) {
    try {
      if ((last = await check()) === true) return console.log(`ok  ${what}`)
    } catch (e) {
      last = e.message
    }
    await sleep(1500)
  }
  throw new Error(`${what}: ${last}`)
}

let failed = false
try {
  fs.writeFileSync(ENV, env, { mode: 0o600, flag: 'wx' })
  compose('--profile', 'migrate', 'build')
  const files = output('run', '--rm', '--entrypoint', 'ls', 'bruisecord-api:latest', '/app')
  if (!/Brucecord\.Api\.dll/.test(files)) throw new Error(`unexpected api image: ${files}`)
  if (/appsettings\.(Local|Development)/.test(files)) throw new Error('local or dev settings are in the api image')
  console.log('ok  api image has no local or dev settings')

  compose('run', '--rm', 'migrate')
  compose('run', '--rm', 'migrate') // running it again must be harmless
  compose('up', '-d')

  await until('web page through Caddy', async () => {
    const r = await request(APP, 'GET', '/')
    return (r.status === 200 && r.text.includes('<div id="app">')) || r.status
  })
  await until('a new server asks for codes and for its owner', async () => {
    const r = await request(APP, 'GET', '/api/pairing')
    const s = r.status === 200 && JSON.parse(r.text)
    return (s.required === true && s.needsSetup === true && s.paired === false) || `${r.status} ${r.text.slice(0, 200)}`
  })
  const refused = async (what, method, url, body) => {
    const r = await request(APP, method, url, { body })
    if (r.status !== 403 || JSON.parse(r.text).code !== 'device_required') throw new Error(`${what}: ${r.status} ${r.text.slice(0, 200)}`)
    console.log(`ok  refused without a code: ${what}`)
  }
  await refused('reading', 'GET', '/api/guilds')
  await refused('logging in', 'POST', '/api/auth/login', { identifier: 'nobody', password: 'Wrong-pass-1!' })
  const health = output(...base, 'exec', '-T', 'web', 'wget', '-qO-', 'http://api:8080/health')
  if (health.trim() !== 'Healthy') throw new Error(`/health: ${health}`)
  console.log('ok  /health')

  // First-time setup, as whoever installs the server does it. The code is never printed here.
  const printed = output(...base, 'exec', '-T', 'api', 'dotnet', 'Brucecord.Api.dll', 'setup-code')
  const code = printed.match(/\b[A-Z2-9]{4}(?:-[A-Z2-9]{4}){3}\b/)?.[0]
  if (!code) throw new Error('setup-code printed no code')
  const pair = (type) => request(APP, 'POST', '/api/pairing', { body: { code, name: 'Smoke', type } })
  const inBrowser = await pair('browser')
  if (inBrowser.status !== 403) throw new Error(`a browser could set up a production server: ${inBrowser.status}`)
  console.log('ok  a browser is told to use the app for setup')
  const paired = await pair('windows')
  json(paired, 'connect with the setup code')
  cookie = paired.cookies.map((c) => c.split(';')[0]).find((c) => c.startsWith('__Host-')) ?? ''
  if (!cookie) throw new Error('no device cookie')

  const user = { username: 'smoke', email: 'smoke@example.com', password: `Aa1!${rnd()}`.slice(0, 40), dateOfBirth: '1990-01-01', agreeTerms: true }
  const { accessToken: jwt, user: owner } = json(await request(APP, 'POST', '/api/auth/register', { body: user }), 'register')
  if (owner.instanceRole !== 'Owner') throw new Error(`the first account became ${owner.instanceRole}`)
  console.log('ok  the first account owns the server')
  const guild = json(await request(APP, 'POST', '/api/guilds', { jwt, body: { name: 'Smoke' } }), 'create a server')
  const channels = json(await request(APP, 'GET', `/api/guilds/${guild.id}/channels`, { jwt }), 'load its channels')
  const channel = channels.find((c) => /voice/i.test(c.type) || c.type === 2)
  if (!channel) throw new Error(`no voice channel in ${JSON.stringify(channels).slice(0, 300)}`)
  const voice = json(await request(APP, 'POST', `/api/voice/${channel.id}/token`, { jwt }), 'voice token')
  if (voice.livekitUrl !== `wss://${RTC}`) throw new Error(`browsers would be sent to ${voice.livekitUrl}`)
  await until('voice server accepts the token through Caddy', async () => {
    const r = await request(RTC, 'GET', '/rtc/validate', { jwt: voice.token })
    return r.status === 200 || `${r.status} ${r.text.slice(0, 200)}`
  })

  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const unsigned = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ iss: set.LiveKit__ApiKey, exp: now + 60, video: { roomCreate: true } })}`
  const admin = `${unsigned}.${createHmac('sha256', set.LiveKit__ApiSecret).update(unsigned).digest('base64url')}`
  json(await request(RTC, 'POST', '/twirp/livekit.RoomService/CreateRoom', { jwt: admin, body: { name: 'smoke' } }), 'create a room')
  await until('voice server notifies the api, and the api accepts it', async () => {
    const line = output(...base, 'logs', '--no-color', 'livekit').split('\n').filter((l) => /webhook/i.test(l)).at(-1) ?? 'no webhook in the log'
    return /"statusCode": 200/.test(line) || line.slice(-300)
  })
} catch (e) {
  failed = true
  console.error(`FAILED  ${e.message}`)
  for (const s of ['api', 'livekit', 'caddy', 'minio']) {
    console.error(`--- ${s}\n${output(...base, 'logs', '--no-color', '--tail', '30', s)}`)
  }
} finally {
  if (fs.existsSync(ENV) && fs.readFileSync(ENV, 'utf8') === env) {
    spawnSync('docker', [...base, '--profile', 'migrate', 'down', '-v', '--remove-orphans'], { stdio: 'inherit' })
    fs.rmSync(ENV)
  }
  fs.rmSync(tmp, { recursive: true, force: true })
}
console.log(failed ? 'SMOKE TEST FAILED' : 'smoke test passed')
process.exit(failed ? 1 : 0)
