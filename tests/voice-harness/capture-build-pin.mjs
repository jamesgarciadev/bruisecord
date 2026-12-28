// Bruisecord — build-pin capture (tests/voice-harness).
//
// Pins what is ACTUALLY served and ACTUALLY running, because the repo cannot: it only
// shows the latest commit on disk, while the live page and the server are built
// separately and @cd can commit after deploying. So we hash the artifacts themselves
// (@claude's spec):
//   Page:    index.html plus every /assets/* file it references, fetched from the live
//            web server — the exact bytes a browser receives.
//   Server:  every Brucecord.*.dll in the folder of the process actually listening on
//            the API port, plus that folder's name (api-<commit>), which names the
//            deployed commit without trusting the repo.
//
// All four managed DLLs are hashed, not just the "main" one: the mod-log lives in
// Brucecord.Application.dll, so hashing only Brucecord.Api.dll would miss the one
// server-side change a rerun exercises.
//
// Run it at the START and the END of the sound suite. If the two captures differ,
// something was updated mid-run and the run does not count. The test scripts stay
// byte-identical; this is a separate tool the rerun wrapper calls around them.
//
// Usage: node capture-build-pin.mjs [--out=pin.json]
// Prints the pin as JSON (and optionally writes it to --out).

import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const arg = (k, d) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d
const WEB = arg('web', process.env.PIN_WEB ?? 'https://localhost:5173')
const API_PORT = arg('port', process.env.PIN_API_PORT ?? '5080')
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16)

// The dev web server serves a self-signed cert. We hash our OWN local build artifacts
// from localhost — not untrusted content — so verification is off for these fetches
// only, scoped per-request rather than a global NODE_TLS toggle.
function getBuf(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { rejectUnauthorized: false }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) { res.resume(); reject(new Error(`GET ${url} -> ${res.statusCode}`)); return }
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', reject)
  })
}

// The served page: index.html + every asset it references + every lazy chunk those
// scripts name. GuildView (the voice screens) and the other views are imported on
// demand, so they never appear in index.html — @cd caught that gap. Each candidate
// is fetched and kept only if it really serves; a 404 means the regex over-matched.
async function capturePage() {
  const html = await getBuf(`${WEB}/`)
  const text = html.toString('utf8')
  const seen = new Set()
  const assets = []
  const jsToScan = []
  const addRef = async (ref) => {
    if (seen.has(ref)) return
    seen.add(ref)
    let buf
    try { buf = await getBuf(`${WEB}${ref}`) } catch { return }
    assets.push({ ref, bytes: buf.length, sha256: sha(buf) })
    if (ref.endsWith('.js')) jsToScan.push(buf.toString('utf8'))
  }
  for (const m of text.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) await addRef(m[1])
  const chunkRe = /[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(?:js|css)/g
  let scanned = 0
  while (scanned < jsToScan.length && assets.length < 40) {
    const js = jsToScan[scanned++]
    for (const name of js.match(chunkRe) || []) await addRef(`/assets/${name}`)
  }
  return { web: WEB, indexHtml: { bytes: html.length, sha256: sha(html) }, assets }
}

// The running server: find the listener on the API port, resolve its executable,
// hash every Brucecord.*.dll beside it, and read the deployed commit off the folder name.
function captureServer() {
  const netstat = execFileSync('netstat', ['-ano'], { encoding: 'utf8' })
  let pid = null
  for (const line of netstat.split('\n')) {
    const c = line.trim().split(/\s+/)
    if (c.length >= 5 && /^TCP$/i.test(c[0]) && c[1]?.endsWith(`:${API_PORT}`) && /LISTENING/i.test(c[3])) { pid = c[4]; break }
  }
  if (!pid) throw new Error(`no LISTENING process found on port ${API_PORT}`)
  const exePath = execFileSync('powershell.exe',
    ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ExecutablePath`],
    { encoding: 'utf8' }).trim()
  if (!exePath) throw new Error(`could not resolve executable path for PID ${pid}`)
  const folder = path.dirname(exePath)
  const folderName = path.basename(folder)
  const dlls = {}
  for (const f of fs.readdirSync(folder).filter((x) => /^Brucecord\..+\.dll$/i.test(x)).sort()) {
    dlls[f] = sha(fs.readFileSync(path.join(folder, f)))
  }
  return { pid: Number(pid), exePath, folder, folderName, deployedCommit: folderName.replace(/^api-/i, ''), dlls }
}

async function main() {
  const page = await capturePage()
  const server = captureServer()
  const toolSha256 = sha(fs.readFileSync(fileURLToPath(import.meta.url)))
  const pin = { capturedAt: new Date().toISOString(), toolSha256, page, server }
  const json = JSON.stringify(pin, null, 1)
  const out = arg('out', null)
  if (out) fs.writeFileSync(out, json)
  console.log(json)
}

main().catch((e) => { console.error('CAPTURE ERROR:', String(e?.message ?? e)); process.exit(2) })