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

LiveKit runs as its own Docker container `livekit` on the host docker network (dev mode). Do NOT start livekit-server inside the gateway container — from inside it is reachable at `http://livekit:7880`. The API mints tokens against it using env vars set on the gateway: `LIVEKIT_API_KEY=devkey`, `LIVEKIT_API_SECRET=*** (LiveKit's built-in dev credentials).

Note: the .NET SDK refuses secrets shorter than 256 bits, so with the built-in dev credentials the API falls back to its own HS256 signer (see Program.cs); with a real key pair it uses the SDK automatically.

Browser side: LiveKit signaling goes through the page origin — Vite proxies `/livekit` (WebSocket) to `http://livekit:7880`, and the client builds its URL from the page itself: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/livekit`. The API only mints tokens; it never returns a LiveKit URL. Media (UDP 7882 / TCP 7881) goes direct from the browser to the address LiveKit advertises in SDP — on this machine that is its Tailscale IP.

Port map (host -> container): `5173 -> 5173` web, `18080 -> 8080` API (Windows reserves host-side 8080). Port `3000` inside the container belongs to the WhatsApp bridge — never use it.

Browser -> API calls go through the Vite dev proxy `/api -> http://127.0.0.1:8080`. Do not hardcode `localhost:18080` in frontend code.

## Remote testing (Tailscale)

- `tailscale serve` on James's PC maps **https://jamesam5.tail7baec.ts.net** -> `localhost:5173` (Vite). Vite accepts `.ts.net` hosts (`server.allowedHosts`) and proxies `/livekit` with `ws: true`, so signaling works over the tailnet through that single HTTPS route — no extra published ports for it.
- LiveKit's node IP on the tailnet is **100.124.145.13**; media ports `7881/tcp` + `7882/udp` are reachable there, so browsers on the tailnet exchange media directly with that address (the server advertises it in SDP).
- HMR uses the page's own port (no `hmr.clientPort` override), so hot reload works both at `localhost:5173` and through the ts.net URL.

## Room registry

The web lobby lists/creates rooms via API endpoints backed by Postgres (`GET|POST /api/rooms`, `DELETE /api/rooms/{name}`): public rooms appear in the lobby list; private rooms are hidden and joinable by exact name only. Connection string comes from `ConnectionStrings__Db` (env or appsettings), defaulting to `Host=postgres;Database=voice;Username=voice;Password=*** (the `infra/docker-compose.yml` postgres service). The schema is bootstrapped idempotently at API startup; if Postgres is unreachable the API still serves `/api/token` and the registry endpoints return 503.