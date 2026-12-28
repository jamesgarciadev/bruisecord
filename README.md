# Mist

**A self-hosted, Discord-like voice & video community app** — your own server for your own friends, with guilds, text channels, low-latency voice, camera & screen share, and a soundboard. No accounts on someone else's platform, no data leaving your machine.

> Mist is the user-facing product name (owner directive 2026-12-28, title only — the same-day Bruisecord → Burn'c → Mist renames supersede in order). Inside the codebase, .NET projects use the `Brucecord` prefix and infrastructure (repo folder, database, Docker network) uses lowercase `bruisecord` — see [Naming](#naming) below.

---

## What is this?

Mist recreates the parts of Discord that matter for a small community — **hanging out in voice channels** — and runs entirely on infrastructure you control:

- 🎙️ **One-click voice** — join a channel, talk. Powered by [LiveKit](https://livekit.io) (an SFU, not peer-to-peer), so audio never touches the API server.
- 🎥 **Camera & screen share** — grid/focus views, simulated streaming.
- 🔊 **Soundboard** — upload short clips, play them into a channel as a published track.
- 🏠 **Guilds & channels** — communities with text channels, invites, roles (Owner / Admin / Moderator / Member), and live presence.
- 🎛️ **Real control over your audio** — input/output volume, per-user volume, mute/deafen, push-to-talk.
- 🔒 **Self-hosted & private** — PostgreSQL, Redis, MinIO (S3) and LiveKit all run in Docker Compose on a single VPS. Your voice data stays yours.

**Scale target (v1):** ≤ 50 registered users, ≤ 25 concurrent voice participants per channel, ≤ 10 video publishers per channel — designed for one Linode-class VPS.

**Discord-like ≠ Discord.** Mist mimics Discord's *layout and UX patterns* only. It uses its own name, assets, colors and fonts — nothing proprietary is copied.

## Current status

| Phase | Area | Status |
|---|---|---|
| 0 | Foundations — repo, Docker Compose dev stack, CI, EF migrations, Vue app shell | ✅ Done |
| 1 | Auth & Guilds — register/login/refresh, guild CRUD, invites, channels, SignalR gateway, presence | ✅ Done |
| 2 | Voice core — LiveKit tokens, join/leave, speaking indicators, mute/deafen, device & volume controls | 🚧 Foundation built (token endpoint + web client, compile-verified) — **not yet wired into the UI or runtime-tested** |
| 3 | Video, screen share & moderation tools | 📋 Planned |
| 4 | Soundboard & polish | 📋 Planned |
| 5 | **Desktop client** — native Windows `.exe` (WebView2 shell): global push-to-talk, tray, native context menus | 📋 Planned |
| 6 | Production — VPS deploy, TURN/TLS, backups, monitoring | 📋 Planned |

The REST/gateway surface covers the basics (auth, guilds, channels, invites) but is **not complete yet** — this is an active build, not a finished product.

## Architecture

Mist follows the same **two-plane split** Discord uses: a *state plane* (who is where, presence, permissions) and a *media plane* (the actual audio/video bytes). The two never cross — a gateway hiccup can never drop your audio.

```
┌────────────────────────── Browser (Vue 3 SPA) ──────────────────────────┐
│  UI (Pinia stores)   │  Gateway client (SignalR)  │  Media client (LiveKit SDK) │
└──────────┬────────────────────────┬─────────────────────────┬────────────┘
           │ HTTPS (REST)           │ WSS (events)            │ WSS signaling + UDP/TCP media (WebRTC)
           ▼                        ▼                         ▼
   ┌───────────── Brucecord.Api (ASP.NET Core) ───────────┐   ┌─────────────────────┐
   │ REST controllers │ SignalR Gateway hub │ LiveKit token │──▶│  LiveKit Server     │
   │ Auth (Identity)  │ Presence/VoiceState │ + webhooks    │◀──│  (SFU + TURN)       │
   └──────┬───────────────────┬──────────────────┬────────┘   └─────────────────────┘
          ▼                   ▼                  ▼
     PostgreSQL            Redis            MinIO (S3)
   (durable data)   (presence, voice state,  (avatars, guild icons,
                     SignalR backplane)        soundboard clips)
```

| Component | Role |
|---|---|
| **Brucecord.Api** (.NET 10, ASP.NET Core) | REST API, SignalR gateway hub, LiveKit token minting, webhooks |
| **Vue 3 SPA** (`bruisecord-web`) | The entire UI — Pinia stores, Tailwind, Vite |
| **LiveKit** | The SFU: forwards voice/video between participants (WebRTC). Runs unmodified as an upstream container |
| **PostgreSQL** | Durable data: users, guilds, channels, messages, invites, soundboard metadata |
| **Redis** | Ephemeral state: presence, voice state, SignalR backplane |
| **MinIO** | S3-compatible object storage: avatars, guild icons, soundboard clips |
| **Caddy** | Reverse proxy with automatic HTTPS (production) |
| **Docker Compose** | The whole stack on one VPS |

### Where this is going (ambitions, not v1)

- **🖥️ Desktop client (Phase 5):** a native Windows `.exe` built on a **.NET WebView2 shell** around the same web app — adding global push-to-talk hotkeys, system tray, native right-click context menus, and auto-update that a browser tab can't do.
- **📱 Mobile (Phase 5 — amendment approved):** Android as a small **Kotlin WebView app** around the same page (sideloaded APK; a call must survive a locked screen — proven by a throwaway test app first), iOS post-v1 via **native Swift/SwiftUI** — all consuming the same gateway/REST contracts, so no server changes are needed.
- **🦀 Rust SFU (post-v1, at scale):** Discord started on a Go SFU, hit garbage-collection latency spikes they couldn't tune away, and rewrote latency-critical paths in **Rust**. The long-term ceiling-raiser is the same move: owning the media plane with a self-built Rust SFU — *only* when LiveKit's limits, cost, or control actually bite. v1 stays on LiveKit.

The full reasoning lives in the [Project Bible](docs/PROJECT_BIBLE.md) (ADRs, contracts, roadmap).

## Tech stack

| Layer | Technology |
|---|---|
| Backend | C# / .NET 10 (ASP.NET Core Web API, SignalR, EF Core + Npgsql) |
| Frontend | Vue 3 + TypeScript + Vite + Pinia + Tailwind CSS |
| Voice/Video | LiveKit (WebRTC SFU + TURN), Opus audio, VP8 video |
| Data | PostgreSQL 16+, Redis, MinIO (S3) |
| Infra | Docker Compose, Caddy, GitHub Actions CI |
| Tests | xUnit (domain), Vitest (frontend), `vue-tsc` type-check |

## Getting started (local dev)

**Prerequisites:** Docker Desktop, .NET 10 SDK, Node.js 20+ with pnpm.

```bash
# 1. Start the infra (postgres on :5433, redis, minio, livekit --dev)
docker compose -f deploy/compose.dev.yml up -d

# 2. Configure the API (fill in the placeholders — never commit real secrets)
cp deploy/.env.example deploy/.env
#    then edit deploy/.env: LiveKit__ApiKey/ApiSecret, JWT signing key, etc.

# 3. Run the API  → http://127.0.0.1:5080
dotnet run --project src/Brucecord.Api

# 4. Run the web app → http://localhost:5173 (https:// if deploy/certs exist — see LAN section)
./dev-web.cmd        # or: pnpm install && pnpm --filter bruisecord-web dev
```

The Vite dev server proxies `/api`, `/hubs` (SignalR websockets) and `/livekit` to the API, so the frontend never hardcodes hosts.

### Testing on other devices (LAN)

> **Never let other devices reach the Vite dev server.** It serves any file in the workspace (`/@fs/...`), including `appsettings.Local.json`. It listens on `127.0.0.1` only; keep it that way, and never put `tailscale serve` in front of it.

Share the built app instead, on the same port and with the same proxies:

```bash
cd src/bruisecord-web
pnpm exec vite build
pnpm exec vite preview                  # behind `tailscale serve`
pnpm exec vite preview --host 0.0.0.0   # home network; allow inbound TCP 5173
node ../../tests/e2e/check-no-file-leak.mjs https://<address-you-share>   # must say "nothing leaked"
```

Also set your own `LIVEKIT_API_KEY`/`LIVEKIT_API_SECRET` in the env file, the same pair as `LiveKit:ApiKey`/`ApiSecret` in `appsettings.Local.json`, and your own `Jwt:SigningKey` there. The committed defaults are public. Then `lk` needs `--api-key`/`--api-secret` instead of `--dev`. Three gotchas:

- **HTTPS is required for the mic — and it's wired in.** Browsers only allow `getUserMedia` in a secure context, so on other devices a plain `http://` page loads and signs in fine but the mic is blocked (no permission prompt ever appears). If `deploy/certs/dev-key.pem` + `dev-cert.pem` exist, the dev and preview servers serve **HTTPS only** on 5173 — plain `http://` to that port then fails outright, so always type the full `https://<your-LAN-IP>:5173` URL (browsers default to http when you omit the scheme). Mint the certs once with [mkcert](https://github.com/FiloSottile/mkcert): `mkcert -install`, then `mkcert -cert-file deploy/certs/dev-cert.pem -key-file deploy/certs/dev-key.pem <your-LAN-IP> localhost 127.0.0.1 ::1`. Then **install the mkcert root CA on every device** (`mkcert -CAROOT` → `rootCA.pem`; Android: Settings → Security → Install a CA certificate; iOS: get the file onto the phone, install the profile, then Settings → General → About → Certificate Trust Settings → enable full trust). Alternatives: Tailscale Serve (`https://<machine>.ts.net` — already in `allowedHosts`), or on Android Chrome the `#unsafely-treat-insecure-origin-as-secure` flag against the `http://` origin. `deploy/certs/` is gitignored — never commit the key.
- **LiveKit media IP** — the dev LiveKit container auto-detects a Docker-internal IP that LAN devices can't route to. Set `LIVEKIT_NODE_IP=<your-LAN-IP>` in your env file (`deploy/.env`) and recreate it: `docker compose -f deploy/compose.dev.yml --env-file deploy/.env up -d livekit`. Signaling and HTTP are fine through the Vite proxy, but WebRTC media (UDP 7882 / TCP 7881) connects straight to that advertised IP.
- **If the LAN IP changes** (DHCP), update `LIVEKIT_NODE_IP`, recreate the container, and re-mint the certs for the new IP.

### Deploying (single server)

Nothing is deployed yet. `tests/e2e/prod-stack-smoke.mjs` builds and starts this same stack in CI.

First time: copy `deploy/.env.example` to `deploy/.env` and replace every `CHANGE_ME`, the example domains and `LIVEKIT_NODE_IP` (the server's public IP). Open TCP 80, 443 and 7881, and UDP 443, 7882 and 3478.

Every deploy, in this order. **If a step fails, stop: the old version keeps running.**

```bash
dc="docker compose -f deploy/compose.yml"
$dc --profile migrate build
$dc up -d --wait postgres
$dc exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "backup-$(date +%F-%H%M).dump"
$dc run --rm migrate
$dc up -d
```

The API never runs migrations itself. The old API keeps serving while they run, so each migration must also work with the previous version: add columns first, remove old ones in a later release.

### Tests

```bash
dotnet test                                  # xUnit domain tests
pnpm --filter bruisecord-web exec vue-tsc --build   # type-check
pnpm --filter bruisecord-web exec vitest run        # unit tests
```

CI runs the same gates on GitHub Actions (`.github/workflows/ci.yml`).

## Project docs

- **[docs/PROJECT_BIBLE.md](docs/PROJECT_BIBLE.md)** — the single source of truth: scope, ADRs, real-time gateway & REST contracts, UI/UX spec, security, roadmap, glossary. Contracts (§8/§9) are treated as immutable until the doc changes first.
- `deploy/` — Docker Compose files, Caddyfile, LiveKit config, dev seed script.

## Naming

| Where | Name |
|---|---|
| **User-facing** — UI, labels, docs, this README | **Mist** |
| Code — projects, classes, solution (`Brucecord.Api`, `Brucecord.Domain`, …) | `Brucecord` |
| Infra — repo folder, DB, Docker network, packages (`bruisecord-web`, `bruisecord_net`, …) | `bruisecord` |

---

*Built by [@jamesgarciadev](https://github.com/jamesgarciadev). Personal/portfolio project — active development, rough edges expected.*