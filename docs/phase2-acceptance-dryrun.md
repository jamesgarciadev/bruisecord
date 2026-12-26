# Phase 2 Voice — Acceptance Dry Run Plan

> Synthetic 5-person, 30-minute voice room test.

## Pass Criteria

| Metric | Threshold |
|--------|-----------|
| Packet loss (ingress or egress) | **< 2%** |
| Jitter (ingress or egress) | **< 30 ms** |
| Disconnects | **Zero** |
| CPU (LiveKit container) | Stable over 30 min (no unbounded growth) |
| Memory (LiveKit container) | Stable over 30 min (no unbounded growth) |
| Redis voice-state entries | Match room membership at end (5 entries for 5 participants) |

**Note:** Packet loss and jitter require browser-based test clients with WebRTC stats. The `lk perf load-test` v3.0 CLI does not output per-packet metrics. The structural checks below verify the core load test behavior.

## Pre-flight Checklist

### 1. Docker compose dev stack must be running

```bash
cd C:/Users/james/Desktop/devprojects/Portfolio/bruisecord2
docker compose -f deploy/compose.dev.yml up -d
```

### 2. API must be running

The API serves voice tokens at `http://127.0.0.1:5080`.

### 3. Install `lk` CLI

```bash
# Windows (WinGet — preferred):
winget install LiveKit.LiveKitCLI

# Verify:
lk --version
# Should show: lk version 3.0.x
```

### 4. Know your LiveKit credentials (dev mode)

In dev mode, LiveKit uses public credentials:
- **API Key (PublicKey):** `devkey`
- **API Secret:** `devkey`

These are the built-in dev credentials for `livekit-server --dev`.

### 5. Know your LiveKit signaling URL

In dev mode, this is `ws://127.0.0.1:7880`.

---

## The Dry Run

### Step 1: Create a voice channel and mint tokens

Create a voice channel and get its GUID. Then mint 5 tokens:

```bash
# Find a voice channel GUID:
# curl -s http://127.0.0.1:5080/api/guilds/{guildId}/channels | jq '.[] | select(.type == "Voice") | .id'

# Mint a token:
# curl -s -X POST http://127.0.0.1:5080/api/voice/{channelId}/token \
#   -H "Authorization: Bearer <jwt>"
```

The `lk load-test` command below uses auto-generated synthetic participants (no tokens needed).

### Step 2: Run `lk perf load-test`

```bash
# Run the load test — 5 participants, audio-only, 30 minutes:
# `lk` v3.0 uses `lk perf load-test` with --dev flag (uses built-in dev creds).

lk perf load-test \
  --dev \
  --url ws://127.0.0.1:7880 \
  --room test-dryrun \
  --audio-publishers 5 \
  --duration 30m
```

**What this does:**
- Connects 5 participants to the `test-dryrun` room
- Each publishes an audio track and subscribes to all others (full mesh)
- Runs for 30 minutes
- Participants disconnect automatically when the duration ends

### Step 3: Watch metrics during the run

In a separate terminal:

```bash
# LiveKit container CPU/Mem:
docker stats bruisecord-livekit --no-stream

# Participant count:
lk room participants --dev --room test-dryrun

# Redis voice-state entries:
docker exec bruisecord-redis redis-cli KEYS "voice:user:*"
```

### Step 4: Use the orchestration script (recommended)

The script automates everything:

```bash
node tests/e2e/voice-acceptance-dryrun.js
```

This runs:
1. Pre-flight checks (docker stack, API, lk CLI)
2. `lk perf load-test --audio-publishers 5 --duration 30m`
3. Post-test metrics collection (LiveKit /debug/vars, docker stats, lk participants, Redis)
4. Writes structured results to `docs/phase2-acceptance-dryrun-results.md`

---

## Results

The results from the 30-minute test are in `docs/phase2-acceptance-dryrun-results.md`.
