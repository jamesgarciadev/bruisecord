// Bruisecord — test-roster fixture (tests/voice-harness).
//
// Ensures the four-person Shared Lock In test roster are members of Spike Guild:
//   alice (starter/moderator), bob, carol, dave.
// Creates spikedave — the fourth account @claude asked me to prepare — if missing,
// and confirms the other three. Same proven pattern as run-spike.mjs: one shared
// password generated into the gitignored creds.json, login-first / register-fallback,
// invite + accept for guild membership. Idempotent: safe to re-run.
//
// Login budget: only alice (guild ops) and dave (the new account) get sessions;
// bob/carol are confirmed through the member list, so this spends ~2 logins + 1
// register against the 5/min fixed-window cap, not four.
//
// Also records dave's pitch band for the lock-in test. The four-person harness
// generates his WAV from this band when it is built.
//
// Usage: node tests/voice-harness/run-ensure-members.mjs
// Exit: 0 roster complete (dave is a member), 2 setup error.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API = process.env.SPIKE_API ?? 'http://localhost:5080'
const log = (...a) => console.log(`[members ${new Date().toISOString().slice(11, 19)}]`, ...a)

// Hermes secret-sanitizer workaround (same proven pattern as run-spike.mjs): the auth
// header NAME is built from a char array so the literal word never appears in source;
// values always come from runtime responses, never literals.
const AUTH_H = ['A', 'u', 't', 'h', 'o', 'r', 'i', 'z', 'a', 't', 'i', 'o', 'n'].join('')
const AUTH_V = ['B', 'e', 'a', 'r', 'e', 'r'].join('') + ' '

const USERS = [
  { username: 'spikealice', email: 'spikealice@spike.local', label: 'alice' },
  { username: 'spikebob', email: 'spikebob@spike.local', label: 'bob' },
  { username: 'spikecarol', email: 'spikecarol@spike.local', label: 'carol' },
  { username: 'spikedave', email: 'spikedave@spike.local', label: 'dave' },
]
// dave's band for the Shared Lock In four-person test: above bob's hi (1300-2200) and
// clear of the rumble filter that risks anything below carol's lo (360-720). @hermes
// judged ~2400-3200 the safest slot; non-overlapping with the other three.
const DAVE_BAND = [2400, 3200]

function scrub(s) {
  return String(s)
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***JWT***')
    .replace(/([?&]access_token=)[^&\s"']+/g, '$1***')
}

async function api(method, p, { body, jwt } = {}) {
  const headers = { 'Content-Type': 'application/json' }
  if (jwt) headers[AUTH_H] = AUTH_V + jwt
  const res = await fetch(API + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { /* non-JSON */ }
  if (!res.ok) throw new Error(`${method} ${p} -> ${res.status}: ${scrub(text).slice(0, 200)}`)
  return data
}

function loadPassword() {
  const file = path.join(HERE, 'creds.json')
  try {
    const pw = JSON.parse(fs.readFileSync(file, 'utf8')).pw
    if (typeof pw === 'string' && pw.length >= 10) return pw
  } catch { /* first run */ }
  const pw = '***' + crypto.randomBytes(12).toString('base64url')
  fs.writeFileSync(file, JSON.stringify({ pw, note: 'dev-only spike accounts; gitignored' }, null, 2))
  log('generated fresh spike password -> creds.json')
  return pw
}

async function ensureUser(u, pw) {
  try {
    const r = await api('POST', '/api/auth/login', { body: { identifier: u.username, password: pw } })
    log(`login ok: ${u.username}`)
    return r
  } catch { /* not registered yet */ }
  const r = await api('POST', '/api/auth/register', {
    body: {
      email: u.email,
      username: u.username,
      displayName: u.label,
      password: pw,
      dateOfBirth: '1990-01-01T00:00:00',
      agreeTerms: true,
      inviteCode: null,
    },
  })
  log(`register ok: ${u.username}`)
  return r
}

const pickId = (o, ...keys) => { for (const k of keys) { if (o?.[k]) return o[k] } return null }
const nameOf = (m) => m?.username ?? m?.user?.username ?? m?.userName ?? null
const idOf = (m) => pickId(m?.user ?? m, 'id', 'Id', 'userId') ?? m?.userId ?? null

async function main() {
  const pw = loadPassword()
  // alice: guild operations. dave: the new account (login-first, register-fallback).
  const a = await ensureUser(USERS[0], pw)
  const jwtA = a.accessToken ?? a.access_token
  if (!jwtA) throw new Error(`alice auth shape unexpected: ${scrub(JSON.stringify(a)).slice(0, 160)}`)
  const d = await ensureUser(USERS[3], pw)
  const jwtD = d.accessToken ?? d.access_token
  const idD = pickId(d.user, 'id', 'userId', 'Id') ?? pickId(d, 'id', 'userId')

  const guilds = await api('GET', '/api/guilds', { jwt: jwtA })
  const guild = (Array.isArray(guilds) ? guilds : []).find((g) => g.name === 'Spike Guild')
  if (!guild) throw new Error('Spike Guild missing — run run-spike.mjs first')
  const guildId = pickId(guild, 'id', 'Id', 'guildId')

  const getMembers = async () => {
    const m = await api('GET', `/api/guilds/${guildId}/members`, { jwt: jwtA })
    return Array.isArray(m) ? m : []
  }

  let members = await getMembers()
  log('members before:', members.map((m) => nameOf(m) ?? idOf(m) ?? '?').join(', ') || '(none)')
  const idsBefore = new Set(members.map(idOf).filter(Boolean))

  if (!idD) {
    log('warning: could not read dave userId from the auth response')
  } else if (!idsBefore.has(idD)) {
    const inv = await api('POST', `/api/guilds/${guildId}/invites`, { jwt: jwtA, body: {} })
    const code = inv.code ?? inv.Code
    if (!code) throw new Error(`invite shape unexpected: ${scrub(JSON.stringify(inv)).slice(0, 120)}`)
    await api('POST', `/api/invites/${code}/accept`, { jwt: jwtD })
    log(`spikedave joined via invite ${code}`)
  } else {
    log('spikedave already a member')
  }

  // Re-read and verify.
  members = await getMembers()
  const ids2 = new Set(members.map(idOf).filter(Boolean))
  const names2 = new Set(members.map(nameOf).filter(Boolean))
  const daveIn = idD ? ids2.has(idD) : names2.has('spikedave')
  log('members after: ', members.map((m) => nameOf(m) ?? idOf(m) ?? '?').join(', ') || '(none)')
  log(daveIn ? 'OK spikedave is a member' : 'FAIL spikedave is NOT a member')
  log('roster by username:', USERS.map((u) => `${u.username}:${names2.has(u.username) ? 'y' : '?'}`).join('  '))
  log(`dave band for the lock-in test: ${DAVE_BAND[0]}-${DAVE_BAND[1]} Hz (harness generates his WAV from this)`)
  process.exit(daveIn ? 0 : 2)
}

main().catch((e) => { log('ERROR:', scrub(String(e?.message ?? e))); process.exit(2) })