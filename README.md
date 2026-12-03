# bruisecord

Self-hosted Discord-style voice app monorepo: LiveKit SFU + .NET API (`apps/api`) + Vue web client (`apps/web`). Agent roles and conventions live in `AGENTS.md`; the project glossary is local-only (gitignored).

## Dev run

The gateway container recreate kills all dev servers inside it. Restart them after any recreate (LiveKit is NOT one of them — see below):

```sh
# Web — Vite, container :5173 -> host http://localhost:5173
# (file watching polls at 300ms in vite.config.ts — the repo is a Windows bind mount with no inotify)
cd apps/web && pnpm exec vite --host 0.0.0.0 --port 5173

# API — .NET, container :8080 (browser reaches it via the /api Vite proxy), hot reload on
cd apps/api && ASPNETCORE_URLS=http://0.0.0.0:8080 ASPNETCORE_ENVIRONMENT=Development DOTNET_USE_POLLING_FILE_WATCHER=1 dotnet watch run --no-launch-profile
```

The API runs in Development under `dotnet watch` so edits hot-reload (polling watcher, since the bind mount has no inotify) and `UseHttpsRedirection()` is skipped — it only applies outside Development.

**Gateway container note:** appsettings.Development.json points at `Host=localhost` (correct on a machine where Postgres ports are published). Inside the gateway container there is no local Postgres — set `ConnectionStrings__Db=Host=postgres;Port=5432;Database=voice;Username=voice;Password=*** before starting, or the registry degrades to 503.

LiveKit runs as its own Docker container `livekit` on the host docker network (dev mode). Do NOT start livekit-server inside the gateway container — from inside it is reachable at `http://livekit:7880`. The API mints tokens against it using env vars set on the gateway: `LIVEKIT_URL=http://livekit:7880`, `LIVEKIT_API_KEY=devkey`, `LIVEKIT_API_SECRET=*** (LiveKit's built-in dev credentials).

Note: the .NET SDK refuses secrets shorter than 256 bits, so with the built-in dev credentials the API falls back to its own HS256 signer (see Program.cs); with a real key pair it uses the SDK automatically.

Browser side: LiveKit is published to the host at 127.0.0.1 — `7880` tcp (signaling), `7881` tcp + `7882` udp (media) — so clients connect to `ws://localhost:7880`. The API returns that URL with every token (`LiveKit:PublicUrl`, env override `LIVEKIT_PUBLIC_URL`); the frontend never hardcodes it.

Port map (host -> container): `5173 -> 5173` web, `18080 -> 8080` API (Windows reserves host-side 8080). Port `3000` inside the container belongs to the WhatsApp bridge — never use it.

Browser -> API calls go through the Vite dev proxy `/api -> http://127.0.0.1:8080`. Do not hardcode `localhost:18080` in frontend code.

## Room registry

The web lobby lists/creates rooms via API endpoints backed by Postgres (`GET|POST /api/rooms`, `DELETE /api/rooms/{name}`): public rooms appear in the lobby list; private rooms are hidden and joinable by exact name only. Connection string comes from `ConnectionStrings__Db` (env or appsettings), defaulting to `Host=postgres;Database=voice;Username=voice;Password=*** (the `infra/docker-compose.yml` postgres service). The schema is bootstrapped idempotently at API startup; if Postgres is unreachable the API still serves `/api/token` and the registry endpoints return 503.