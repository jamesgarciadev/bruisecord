// Checks that a running web server does not hand out project files (secrets, notes, source).
//
//   node tests/e2e/check-no-file-leak.mjs https://127.0.0.1:5173 [more URLs...]
//
// Vite's DEV server serves any file in the workspace through /@fs/. Run this against every
// address other people can reach before sharing it. Compares responses with the real files on
// this machine and never prints their contents. Exit 0 = nothing leaked, 1 = leak, 2 = error.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FILES = [
  'src/Brucecord.Api/appsettings.Local.json',
  'src/Brucecord.Api/appsettings.Development.json',
  'src/Brucecord.Api/Program.cs',
  'src/bruisecord-web/vite.config.ts',
  'tests/voice-harness/creds.json',
  'docs/CHECKPOINT.md',
  'deploy/.env.local',
  'deploy/.env.call-accounts',
  'deploy/seed_dev_users.py',
  'deploy/certs/dev-key.pem',
  '.git/config',
]

// Raw request: fetch() would tidy up "../" before sending it.
function get(base, rawPath) {
  const u = new URL(base)
  const lib = u.protocol === 'https:' ? https : http
  const opts = { host: u.hostname, port: u.port || undefined, path: rawPath, rejectUnauthorized: false }
  return new Promise((resolve, reject) => {
    const req = lib.get(opts, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      res.on('error', reject)
    })
    req.setTimeout(20_000, () => req.destroy(new Error('timed out')))
    req.on('error', reject)
  })
}

/** Distinctive strings from the file; any of them in a response means it was served. */
function markers(text) {
  const words = [...new Set(text.match(/[A-Za-z0-9_+/=-]{10,}/g) ?? [])]
  return words.sort((a, b) => b.length - a.length).slice(0, 5)
}

const bases = process.argv.slice(2)
if (!bases.length) {
  console.error('usage: node check-no-file-leak.mjs <base-url> [...]')
  process.exit(2)
}

let leaks = 0
try {
  for (const base of bases) {
    const home = await get(base, '/')
    if (!/<div id="app">/.test(home)) throw new Error(`${base}/ is not the Bruisecord page`)
    let requests = 0
    for (const rel of FILES) {
      const abs = path.join(REPO, rel)
      if (!fs.existsSync(abs)) {
        console.log(`  skip  ${rel} (not on this machine)`)
        continue
      }
      const wanted = markers(fs.readFileSync(abs, 'utf8'))
      if (!wanted.length) throw new Error(`no markers in ${rel}`)
      const fsPath = '/@fs/' + abs.replaceAll('\\', '/')
      const up = rel.startsWith('src/bruisecord-web/') ? rel.slice(19) : '../../' + rel
      const tries = [
        ...['', '?raw', '?import&raw', '?raw??', '?url', '?inline', '?.svg?.wasm?init'].map((q) => fsPath + q),
        '/' + rel,
        '/' + up,
        '/' + up.replaceAll('../', '%2e%2e%2f'),
        '/' + up.replaceAll('../', '..%5c'),
        '/@fs/' + encodeURIComponent(abs.replaceAll('\\', '/')),
      ]
      const hit = []
      for (const t of tries) {
        requests++
        const body = await get(base, t)
        if (wanted.some((m) => body.includes(m))) hit.push(t.replace(abs.replaceAll('\\', '/'), '<path>'))
      }
      if (hit.length) leaks++
      console.log(`  ${hit.length ? 'LEAK' : 'ok  '}  ${rel}${hit.length ? `  via ${hit[0]} (+${hit.length - 1})` : ''}`)
    }
    console.log(`${base}: ${requests} requests`)
  }
} catch (e) {
  console.error('ERROR', e.message)
  process.exit(2)
}
console.log(leaks ? `${leaks} file(s) LEAKED` : 'nothing leaked')
process.exit(leaks ? 1 : 0)
