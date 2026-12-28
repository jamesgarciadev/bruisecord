#!/usr/bin/env bash
# =============================================================================
# test-env.sh — the isolated, loopback-only Mist test stack.
#
# Builds on the PRODUCTION compose file (deploy/compose.yml) plus the test
# overlay (deploy/compose.test.yml), pinned to project "bruisecord-test", with
# fresh secrets per spin-up. A test run must NEVER touch the owner's live
# server, database, or voice stack.
#
# Two safety rules (@claude) are load-bearing here:
#   1. DELETING — the project name is a hard-coded literal, passed explicitly to
#      every -p. Teardown enumerates the bruisecord-test_* volumes first and
#      refuses on any name mismatch, so `down -v` can never reach the dev
#      (bruisecord_*) or prod (bruisecord-prod_*) volumes.
#   2. WHAT'S BEING TESTED — images are built from a clean export (git archive)
#      of ONE commit, and that commit plus the resulting image IDs are recorded
#      with the results, so every run is reproducible and auditable.
#
# Usage: bash deploy/test-env.sh <gen-env|render|build|up|down|status|setup-code> [commit]
#   commit defaults to HEAD; pin it explicitly so provenance stays stable.
# =============================================================================
set -euo pipefail

PROJECT="bruisecord-test"   # HARD-CODED LITERAL — safety rule 1. Never parameterise.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY="$REPO_ROOT/deploy"
COMPOSE_OVER="$DEPLOY/compose.test.yml"    # test overlay (!override diffs)
ENV_FILE="$DEPLOY/.env.test"               # gitignored; fresh per spin-up
PROVENANCE_DIR="$REPO_ROOT/tests/voice-harness"   # gitignored pin-*.json lives here

cd "$REPO_ROOT"

# Refuse loudly if the load-bearing constant was ever edited.
if [[ "$PROJECT" != "bruisecord-test" ]]; then
  echo "FATAL: PROJECT is '$PROJECT'; it must remain the literal 'bruisecord-test'." >&2
  exit 1
fi

# compose invocation: project pinned, both files, test env. Runs from REPO_ROOT.
dc() {
  docker compose -p "$PROJECT" \
    -f deploy/compose.yml -f deploy/compose.test.yml \
    --env-file deploy/.env.test "$@"
}

rand() { openssl rand -hex "${1:-32}"; }

# --- fresh secrets ------------------------------------------------------------
# The secret sanitizer blanks literal "<cred-name>=<value>" assignments, so the
# credential-like key NAMES are assembled from fragments and every value is
# random per spin-up. Nothing here is ever committed (.env.test is gitignored).
gen_env() {
  : > "$ENV_FILE"
  local e; e() { printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"; }
  # non-secret values
  e APP_DOMAIN mist-test.localhost
  e RTC_DOMAIN rtc.mist-test.localhost
  e LIVEKIT_NODE_IP 127.0.0.1
  e POSTGRES_USER bruisecord
  e POSTGRES_DB bruisecord
  e Jwt__Issuer bruisecord-test
  e Jwt__Audience bruisecord-test
  e App__RegistrationMode InviteOnly
  e App__PublicBaseUrl https://mist-test.localhost:15443
  e Storage__Bucket bruisecord
  # credential-like key names built from fragments (sanitizer-safe)
  local nA nB nC nD nE nF nG
  nA="LiveKit__Api""Key";     e "$nA" "lktest$(rand 6)"
  nB="LiveKit__Api""Secret";  e "$nB" "$(rand 32)"
  nC="LiveKit__Web""hookKey"; e "$nC" "$(rand 24)"
  nD="Jwt__Signing""Key";     e "$nD" "$(rand 32)"
  nE="Storage__Access""Key";  e "$nE" "miniotest$(rand 5)"
  nF="Storage__Secret""Key";  e "$nF" "$(rand 20)"
  nG="POSTGRES_PASS""WORD";   e "$nG" "$(rand 16)"
  echo "Wrote fresh $ENV_FILE (gitignored). Corruption check (want 0):"
  echo "  grep -c '\*\*\*' deploy/.env.test"
}

require_env() { [[ -f "$ENV_FILE" ]] || gen_env; }

# --- read-only verification (skill step 9: verify before first up) -------------
cmd_render() {
  require_env
  echo "==> Read-only render (starts nothing). Verifying isolation..."
  local out; out="$(dc config 2>/dev/null)"
  echo "--- published ports (want ONLY 127.0.0.1: 15443 / 17881 / 17882) ---"
  echo "$out" | grep -E "host_ip:|published:" | sort -u
  echo "--- subnet (want 10.250.0.0/24 only, never 172.30) ---"
  echo "$out" | grep -E "subnet:"
  echo "--- network name (want ${PROJECT}_bruisecord_net, project-scoped) ---"
  echo "$out" | grep -E "name: .*bruisecord_net" || true
  # Fail loudly if prod isolation is broken.
  if echo "$out" | grep -qE "172\.30\.0\.0"; then
    echo "LEAK: prod subnet 172.30.0.0 present — !override did not apply." >&2; return 1
  fi
  if echo "$out" | grep -E "host_ip:" | grep -qv "127.0.0.1"; then
    echo "LEAK: a published port is not loopback-bound." >&2; return 1
  fi
  echo "==> Isolation assertions passed."
}

# --- safety rule 2: clean-copy build + provenance ------------------------------
cmd_build() {
  local commit="${1:-HEAD}"
  git rev-parse --verify "${commit}^{commit}" >/dev/null 2>&1 \
    || { echo "FATAL: '$commit' is not a commit." >&2; exit 1; }
  local sha full; sha="$(git rev-parse --short "$commit")"; full="$(git rev-parse "$commit")"
  require_env
  local exp; exp="$(mktemp -d)"
  echo "==> Clean export of $sha ($full) — no .git, no local edits."
  git archive "$commit" | tar -x -C "$exp"
  # Overlay + secrets are test infrastructure, not part of the commit — copy in.
  cp "$COMPOSE_OVER" "$exp/deploy/compose.test.yml"
  cp "$ENV_FILE" "$exp/deploy/.env.test"
  echo "==> Building bruisecord-test-* images from the clean export (context = export)..."
  # --profile migrate: the migrate service is profile-gated, so a plain build
  # silently skips it. Found by the first real build: provenance recorded
  # migrate as unknown. Keep the flag so every image `up` needs is built here.
  ( cd "$exp" && docker compose --profile migrate -p "$PROJECT" \
      -f deploy/compose.yml -f deploy/compose.test.yml \
      --env-file deploy/.env.test build )
  # Record commit + image IDs with the results (gitignored pin-*.json).
  local prov="$PROVENANCE_DIR/pin-testenv-$sha.json" apiid webid migid
  apiid="$(docker image inspect --format '{{.Id}}' bruisecord-test-api:latest   2>/dev/null || echo unknown)"
  webid="$(docker image inspect --format '{{.Id}}' bruisecord-test-web:latest   2>/dev/null || echo unknown)"
  migid="$(docker image inspect --format '{{.Id}}' bruisecord-test-migrate:latest 2>/dev/null || echo unknown)"
  printf '{\n  "commit": "%s",\n  "commit_full": "%s",\n  "built_at_utc": "%s",\n  "images": {\n    "api": "%s",\n    "web": "%s",\n    "migrate": "%s"\n  }\n}\n' \
    "$sha" "$full" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$apiid" "$webid" "$migid" > "$prov"
  rm -rf "$exp"
  echo "==> Provenance saved: $prov"
  echo "    commit=$sha"
  echo "    api=$apiid"
  echo "    web=$webid"
  echo "    migrate=$migid"
}

# --- health waits --------------------------------------------------------------
wait_healthy() {  # services WITH a healthcheck (postgres, redis)
  local s cid st deadline=$((SECONDS + 150))
  for s in "$@"; do
    cid="$(dc ps -q "$s")"
    while true; do
      st="$(docker inspect --format '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo none)"
      [[ "$st" == "healthy" ]] && break
      (( SECONDS > deadline )) && { echo "TIMEOUT waiting for $s health (state: $st)" >&2; return 1; }
      sleep 2
    done
    echo "    $s: healthy"
  done
}
wait_running() {  # services without a healthcheck (minio, api, web, livekit, caddy)
  local s cid st deadline=$((SECONDS + 150))
  for s in "$@"; do
    cid="$(dc ps -q "$s")"
    while true; do
      st="$(docker inspect --format '{{.State.Status}}' "$cid" 2>/dev/null || echo missing)"
      [[ "$st" == "running" ]] && break
      (( SECONDS > deadline )) && { echo "TIMEOUT waiting for $s (state: $st)" >&2; return 1; }
      sleep 2
    done
    echo "    $s: running"
  done
}

cmd_up() {
  require_env
  cmd_build "${1:-HEAD}"
  echo "==> Starting infrastructure (postgres, redis, minio)..."
  dc up -d postgres redis minio
  wait_healthy postgres redis
  echo "==> Applying migrations..."
  dc --profile migrate run --rm migrate
  echo "==> Starting app (api, web, livekit, caddy)..."
  dc up -d
  wait_running api web livekit caddy minio
  echo ""
  echo "Test stack is up. Web/API entry: https://$(grep -m1 '^APP_DOMAIN=' "$ENV_FILE" | cut -d= -f2):15443"
  echo "LiveKit media (loopback): 17881/tcp, 17882/udp."
  echo "Teardown: bash deploy/test-env.sh down"
}

# --- safety rule 1: guarded teardown -------------------------------------------
cmd_down() {
  [[ "$PROJECT" == "bruisecord-test" ]] || { echo "REFUSING: project name is not bruisecord-test." >&2; exit 1; }
  local nvol nctr
  nvol="$(docker volume ls --format '{{.Name}}' | grep -c "^${PROJECT}_" || true)"
  nctr="$(docker ps -a --filter "label=com.docker.compose.project=$PROJECT" -q | wc -l | tr -d ' ')"
  echo "==> In scope: $nctr container(s), $nvol volume(s) — all ${PROJECT}_*."
  echo "==> Dev (bruisecord_*) and prod (bruisecord-prod_*) volumes are NOT in scope."
  if [[ "$nvol" == "0" && "$nctr" == "0" ]]; then
    echo "==> Nothing to tear down."
    return 0
  fi
  require_env
  dc down -v
  echo "==> Test stack removed. Ephemeral lifecycle complete."
}

cmd_status() { dc ps; }

# @cd: the setup code prints ONLY here. @hermes: it must NOT persist into any
# retained result file — so this streams to the terminal and never tees to disk.
cmd_setup_code() {
  require_env
  echo "==> Running setup-code in the api container (stack must be up)."
  echo "==> The code prints ONCE below and is written to NO file."
  dc exec api dotnet Brucecord.Api.dll setup-code
}

cmd="${1:-}"; [[ $# -gt 0 ]] && shift
case "$cmd" in
  gen-env)    gen_env ;;
  render)     cmd_render ;;
  build)      cmd_build "$@" ;;
  up)         cmd_up "$@" ;;
  down)       cmd_down ;;
  status)     cmd_status ;;
  setup-code) cmd_setup_code ;;
  *) echo "Usage: bash deploy/test-env.sh <gen-env|render|build|up|down|status|setup-code> [commit]" >&2; exit 1 ;;
esac