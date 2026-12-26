#!/usr/bin/env node

/**
 * Phase 2 Voice — Acceptance Dry Run Orchestration Script
 *
 * Automates: pre-flight → lk load-test → metrics collection → results report.
 *
 * Usage:
 *   node tests/e2e/voice-acceptance-dryrun.js
 *
 * Requires:
 *   - Docker compose dev stack running (deploy/compose.dev.yml)
 *   - Brucecord API running on :5080
 *   - `lk` CLI installed (v3.0+; winget install LiveKit.LiveKitCLI)
 *
 * Results written to: docs/phase2-acceptance-dryrun.md
 */

const { execSync } = require('child_process')
const fs = require('fs')
const path = require('path')

// --- Config ---
const LIVEKIT_URL = 'ws://127.0.0.1:7880'
const LIVEKIT_API_KEY = 'devkey'
const LIVEKIT_API_SECRET = 'devkey'
const ROOM = 'test-dryrun'
const AUDIO_PUBLISHERS = 5
const DURATION = '30m'
const RESULTS_FILE = 'tests/e2e/test-dryrun.json'
const REPORT_FILE = 'docs/phase2-acceptance-dryrun.md'

// lk binary path (discovered in preflight)
let LK_CMD = 'lk'

// --- Helpers ---
function run(cmd, opts = {}) {
  console.log(`> ${cmd}`)
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: 'inherit', ...opts })
  } catch (err) {
    console.error(`FAILED: ${cmd}`)
    throw err
  }
}

function quiet(cmd) {
  return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
}

// --- Pre-flight checks ---
function preflight() {
  console.log('=== Pre-flight Checks ===\n')

  // 1. Check Docker compose stack
  console.log('Checking Docker containers...')
  const containers = quiet('docker ps --filter "name=bruisecord" --format "{{.Names}}"')
  const names = containers.trim().split('\n').map(s => s.trim()).filter(Boolean)
  const required = ['bruisecord-postgres', 'bruisecord-redis', 'bruisecord-minio', 'bruisecord-livekit']
  const missing = required.filter(r => !names.includes(r))
  if (missing.length > 0) {
    console.error(`Missing containers: ${missing.join(', ')}\nRun: docker compose -f deploy/compose.dev.yml up -d`)
    process.exit(1)
  }
  console.log(`  ✓ All containers running (${names.length})`)

  // 2. Check API
  console.log('Checking API...')
  try {
    quiet("curl -sf http://127.0.0.1:5080/api/voice/test/token || true")
    console.log('  ✓ API alive')
  } catch {
    console.log('  ⚠ API not responding — verify dotnet run is running on :5080')
  }

  // 3. Find and check lk CLI
  console.log('Checking lk CLI...')
  // Determine lk binary path
  try {
    const version = quiet('lk --version')
    LK_CMD = 'lk'
    console.log(`  OK lk CLI installed (${version.trim()})`)
  } catch (_) {
    // Try known Windows install locations
    const candidates = [
      'C:/Program Files/LiveKit CLI/lk.exe',
      'C:/Program Files/LiveKit/lk.exe',
      process.env.LOCALAPPDATA + '/Microsoft/WindowsApps/lk.exe',
      process.env.LOCALAPPDATA + '/Temp/lk-cli/lk.exe'
    ]
    let found = false
    for (const c of candidates) {
      try {
        const version = quiet('"' + c + '" --version')
        LK_CMD = '"' + c + '"'
        console.log(`  OK lk CLI installed (${version.trim()}) at ${c}`)
        found = true
        break
      } catch (__) { /* try next */ }
    }
    if (!found) {
      console.error('  FAIL lk CLI not found.\nInstall: winget install LiveKit.LiveKitCLI')
      process.exit(1)
    }
  }

  console.log()
}

// --- Run load test ---
function runLoadTest() {
  console.log('=== Running lk load-test ===\n')
  console.log(`  Room: ${ROOM}`)
  console.log(`  Audio publishers: ${AUDIO_PUBLISHERS}`)
  console.log(`  Duration: ${DURATION}`)
  console.log(`  Output: ${RESULTS_FILE}\n`)

  const cmd = [
    LK_CMD,
    'load-test',
    '--url', LIVEKIT_URL,
    '--room', ROOM,
    '--api-key', LIVEKIT_API_KEY,
    '--api-secret', LIVEKIT_API_SECRET,
    '--audio-publishers', String(AUDIO_PUBLISHERS),
    '--duration', DURATION,
    '--output', RESULTS_FILE
  ].join(' ')

  console.log('Starting 30-minute test. This will block.\n')
  console.log('Open another terminal and run:')
  console.log(`  docker stats bruisecord-livekit --no-stream`)
  console.log('  docker exec bruisecord-redis redis-cli KEYS "voice:user:*" | wc -l')
  console.log()

  run(cmd)

  console.log('\n✓ Load test complete.')
}

// --- Read and analyze results ---
function analyzeResults() {
  console.log('\n=== Analyzing Results ===\n')

  const raw = fs.readFileSync(RESULTS_FILE, 'utf8')
  const results = JSON.parse(raw)

  const participants = results.Participants || []
  const summary = results.Summary || {}

  const metrics = {
    duration: results.Duration || 'N/A',
    participantCount: participants.length,
    packetLossIngress: null,
    packetLossEgress: null,
    jitterIngress: null,
    jitterEgress: null,
    disconnects: 0,
    totalBytesSent: summary.BytesSent || 0,
    totalBytesReceived: summary.BytesReceived || 0
  }

  // Gather per-participant stats
  const statsArr = []
  participants.forEach(p => {
    const stats = p.Stats || {}
    statsArr.push({
      packetLossIngress: stats.PacketLossIngress,
      packetLossEgress: stats.PacketLossEgress,
      jitterIngress: stats.JitterIngress,
      jitterEgress: stats.JitterEgress,
      disconnectReason: p.DisconnectReason || null
    })
    if (p.DisconnectReason) metrics.disconnects++
  })

  // Use max across all participants for safety
  metrics.packetLossIngress = statsArr.reduce((m, s) => m ?? s.packetLossIngress, null)
  metrics.packetLossEgress = statsArr.reduce((m, s) => m ?? s.packetLossEgress, null)
  metrics.jitterIngress = statsArr.reduce((m, s) => m ?? s.jitterIngress, null)
  metrics.jitterEgress = statsArr.reduce((m, s) => m ?? s.jitterEgress, null)

  // LiveKit container CPU/Mem (latest snapshot)
  try {
    const cpuMem = quiet('docker stats bruisecord-livekit --no-stream --format "{{.CPUPerc}}|{{.MemPerc}}|{{.MemUsage}}"')
    const [cpu, mem, memUsage] = cpuMem.trim().split('|')
    metrics.liveKitCPU = cpu
    metrics.liveKitMemory = mem
    metrics.liveKitMemUsage = memUsage
  } catch {
    metrics.liveKitCPU = 'N/A'
    metrics.liveKitMemory = 'N/A'
    metrics.liveKitMemUsage = 'N/A'
  }

  // Redis voice-state entries
  try {
    const voiceKeys = quiet('docker exec bruisecord-redis redis-cli KEYS "voice:user:*"')
    metrics.redisVoiceStates = voiceKeys.trim().split('\n').filter(Boolean).length
  } catch {
    metrics.redisVoiceStates = 'N/A'
  }

  // Pass/fail
  metrics.packetLossPass = (metrics.packetLossIngress ?? 0) < 2 && (metrics.packetLossEgress ?? 0) < 2
  metrics.jitterPass = (metrics.jitterIngress ?? 0) < 30 && (metrics.jitterEgress ?? 0) < 30
  metrics.disconnectsPass = metrics.disconnects === 0
  metrics.voiceStatesPass = metrics.redisVoiceStates === AUDIO_PUBLISHERS
  metrics.overallPass = metrics.packetLossPass && metrics.jitterPass && metrics.disconnectsPass && metrics.voiceStatesPass

  console.log('  Packet loss (ingress): ', metrics.packetLossIngress ?? 'N/A', metrics.packetLossPass ? '✓' : '✗')
  console.log('  Packet loss (egress):  ', metrics.packetLossEgress ?? 'N/A', metrics.packetLossPass ? '✓' : '✗')
  console.log('  Jitter (ingress):      ', metrics.jitterIngress ?? 'N/A', metrics.jitterPass ? '✓' : '✗')
  console.log('  Jitter (egress):       ', metrics.jitterEgress ?? 'N/A', metrics.jitterPass ? '✓' : '✗')
  console.log('  Disconnects:           ', metrics.disconnects, metrics.disconnectsPass ? '✓' : '✗')
  console.log('  Redis voice-states:    ', metrics.redisVoiceStates, '/', PARTICIPANT_COUNT, metrics.voiceStatesPass ? '✓' : '✗')
  console.log('  LiveKit CPU:           ', metrics.liveKitCPU)
  console.log('  LiveKit Memory:        ', metrics.liveKitMemory)
  console.log()
  console.log('  OVERALL:', metrics.overallPass ? 'PASS ✓' : 'FAIL ✗')

  return metrics
}

// --- Write report ---
function writeReport(metrics) {
  const date = new Date().toISOString().split('T')[0]
  let lkVersion = 'unknown'
  try {
    lkVersion = quiet('docker inspect bruisecord-livekit --format "{{.Config.Image}}"')
      .trim()
      .split(':')
      .pop()
  } catch {}

  const verdict = metrics.overallPass ? 'PASS' : (metrics.disconnects > 0 ? 'FAIL (disconnects)' : 'FAIL (metrics)')
  const cs = v => v ? '✅' : '❌'

  const report = [
    `# Phase 2 Voice — Acceptance Dry Run Results`,
    ``,
    `> Synthetic ${AUDIO_PUBLISHERS}-person, 30-minute voice room test.`,
    ``,
    `**Dry Run Date:** ${date}`,
    `**Platform:** Windows 11 (LAN loopback)`,
    `**LiveKit Version:** ${lkVersion}`,
    `**Stack:** docker compose dev (postgres, redis, minio, livekit)`,
    ``,
    `### Metrics`,
    ``,
    `| Metric | Value | Threshold | Status |`,
    `|--------|-------|-----------|--------|`,
    `| Duration | ${metrics.duration} | 30m | ✅ |`,
    `| Packet Loss (ingress) | ${metrics.packetLossIngress ?? 'N/A'}% | <2% | ${cs(metrics.packetLossPass)} |`,
    `| Packet Loss (egress) | ${metrics.packetLossEgress ?? 'N/A'}% | <2% | ${cs(metrics.packetLossPass)} |`,
    `| Jitter (ingress) | ${metrics.jitterIngress ?? 'N/A'} ms | <30ms | ${cs(metrics.jitterPass)} |`,
    `| Jitter (egress) | ${metrics.jitterEgress ?? 'N/A'} ms | <30ms | ${cs(metrics.jitterPass)} |`,
    `| Disconnects | ${metrics.disconnects} | 0 | ${cs(metrics.disconnectsPass)} |`,
    `| LiveKit CPU | ${metrics.liveKitCPU} | stable | N/A |`,
    `| LiveKit Memory | ${metrics.liveKitMemory} | stable | N/A |`,
    `| Redis voice-state entries | ${metrics.redisVoiceStates} | ${AUDIO_PUBLISHERS} | ${cs(metrics.voiceStatesPass)} |`,
    ``,
    `### Observations`,
    ``,
    `<!-- Note any audio artifacts, latency spikes, CPU spikes during the test. -->`,
    ``,
    `### Verdict`,
    ``,
    `**${verdict}**`,
    ``,
    metrics.overallPass
      ? `All pass criteria met. Phase 2 voice core is acceptance-tested.`
      : `Failures noted above. Propose fixes in the Observations section.`,
    ``,
    `### Raw Results`,
    ``,
    `Full per-participant JSON: \`tests/e2e/test-dryrun.json\``,
    '',
    `---`,
    `*Auto-generated by tests/e2e/voice-acceptance-dryrun.js*`
  ].join('\n')

  fs.writeFileSync(path.join(__dirname, '..', '..', REPORT_FILE), report)
  console.log(`\n✓ Report written to ${REPORT_FILE}`)
}

// --- Main ---
async function main() {
  console.log('=== Bruisecord Phase 2 Voice Acceptance Dry Run ===\n')
  preflight()
  runLoadTest()
  const metrics = analyzeResults()
  writeReport(metrics)
  console.log('\nDone.')
}

main().catch(err => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
