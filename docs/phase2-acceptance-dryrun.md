# Phase 2 Voice — Acceptance Dry Run

> Synthetic 5-person, 30-minute voice room test using `lk load-test` against the LiveKit dev stack.

## Pass Criteria

| Metric | Threshold |
|--------|-----------|
| Packet loss (ingress or egress) | **< 2%** |
| Jitter (ingress or egress) | **< 30 ms** |
| Disconnects | **Zero** |
| CPU (LiveKit container) | Stable over 30 min (no unbounded growth) |
| Memory (LiveKit container) | Stable over 30 min (no unbounded growth) |
| Redis voice-state entries | Match room membership at end (5 entries for 5 participants) |

## Pre-flight Checklist

### 1. Docker compose dev stack must be running

```bash
cd C:/Users/james/Desktop/devprojects/Portfolio/bruisecord2
docker compose -f deploy/compose.dev.yml up -d
```

Verify containers:

```bash
docker ps --filter "name=bruisecord"
# Should show: bruisecord-postgres, bruisecord-redis, bruisecord-minio, bruisecord-livekit
```

### 2. API must be running

The API serves voice tokens at `http://127.0.0.1:5080`. Verify:

```bash
curl -s http://127.0.0.1:5080/api/voice/test/token
# Should return 401 (not a voice channel) — proves the API is alive
```

### 3. Install `lk` CLI

```bash
npm install -g @livekit/cli
# or via Scoop: scoop install livekit
# Verify: lk --version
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
# First, create a voice channel (via API or UI). For the dry run,
# use an existing voice channel GUID. You can find one via:
#   curl -s http://127.0.0.1:5080/api/guilds/{guildId}/channels | jq '.[] | select(.type == "Voice") | .id'

# Then mint a token for a test user:
# curl -s -X POST http://127.0.0.1:5080/api/voice/{channelId}/token \
#   -H "Authorization: Bearer <jwt>"
# Returns: { "livekitUrl": null, "token": "..." }
```

The `lk load-test` command below accepts raw tokens, so you can pre-generate them.

### Step 2: Run `lk load-test`

```bash
# Create a directory for results:
mkdir -p tests/e2e

# Run the load test — 5 participants, voice-only, 30 minutes, with audio publishing:
lk load-test \
  --url ws://127.0.0.1:7880 \
  --room test-dryrun \
  --token <token1> \
  --token <token2> \
  --token <token3> \
  --token <token4> \
  --token <token5> \
  --duration 30m \
  --publish "audio" \
  --output test-dryrun.json
```

**What this does:**
- Connects 5 participants to the `test-dryrun` room
- Each publishes a silent audio track (simulates talking)
- Runs for 30 minutes
- Writes a JSON metrics report to `test-dryrun.json`

If you don't have 5 real tokens, `lk load-test` also supports the `--count` flag to generate synthetic participants with auto-generated tokens:

```bash
lk load-test \
  --url ws://127.0.0.1:7880 \
  --room test-dryrun \
  --api-key devkey \
  --api-secret devkey \
  --count 5 \
  --duration 30m \
  --publish "audio" \
  --output test-dryrun.json
```

**The `--count` approach is preferred** — it auto-generates participant identities and uses the LiveKit dev credentials directly, no API call needed.

### Step 3: Watch metrics during the run

In a separate terminal:

```bash
# LiveKit container CPU/Mem (Docker stats):
docker stats bruisecord-livekit --no-stream

# Redis voice-state entries (count of voice:user:* keys):
docker exec bruisecord-redis redis-cli KEYS "voice:user:*" | wc -l
```

### Step 4: Validate results

After the run completes, read `test-dryrun.json` and check:

```bash
jq '{
  duration: .Duration,
  participant_count: (.Participants | length),
  total_bytes_sent: .Summary.BytesSent,
  total_bytes_received: .Summary.BytesReceived,
  packet_loss_ingress: (.Participants[0].Stats?.PacketLossIngress // "N/A"),
  packet_loss_egress: (.Participants[0].Stats?.PacketLossEgress // "N/A"),
  jitter_ingress: (.Participants[0].Stats?.JitterIngress // "N/A"),
  jitter_egress: (.Participants[0].Stats?.JitterEgress // "N/A"),
  disconnects: [.Participants[] | select(.DisconnectReason != null)] | length
}' test-dryrun.json
```

Also check Redis voice-state entries:

```bash
docker exec bruisecord-redis redis-cli KEYS "voice:user:*"
# Should return 5 keys if all 5 participants are still in the room
```

### Step 5: Record results

Fill in the results template below and commit.

---

## Results Template

**Dry Run Date:** 2026-12-XX  
**Platform:** Windows 11 (LAN loopback)  
**LiveKit Version:** <version>  
**Stack:** docker compose dev (postgres, redis, minio, livekit)

### Metrics

| Metric | Value | Threshold | Status |
|--------|-------|-----------|--------|
| Duration | 30m | 30m | ✅/❌ |
| Packet Loss (ingress) | <2% | <2% | ✅/❌ |
| Packet Loss (egress) | <2% | <2% | ✅/❌ |
| Jitter (ingress) | <30ms | <30ms | ✅/❌ |
| Jitter (egress) | <30ms | <30ms | ✅/❌ |
| Disconnects | 0 | 0 | ✅/❌ |
| LiveKit CPU (final) | <stable> | stable | ✅/❌ |
| LiveKit Mem (final) | <stable> | stable | ✅/❌ |
| Redis voice-state entries | 5 | 5 | ✅/❌ |

### Observations

<!-- Note anything unusual: audio quality artifacts, latency spikes, CPU spikes, etc. -->

### Verdict

**PASS** / **FAIL** / **INCONCLUSIVE**

<!-- If FAIL, describe what failed and proposed fix. -->

---

## E2E Script Location

The orchestration script is at `tests/e2e/voice-acceptance-dryrun.js` and automates:

1. Pre-flight checks (docker stack, API, lk CLI)
2. Running `lk load-test` with `--count 5 --duration 30m`
3. Streaming metrics to console
4. Writing structured results to `docs/phase2-acceptance-dryrun.md`

See the script for full implementation.
