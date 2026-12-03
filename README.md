# bruisecord

Self-hosted Discord-style voice app monorepo: LiveKit SFU + .NET API (`apps/api`) + Vue web client (`apps/web`). Agent roles and conventions live in `AGENTS.md`; the project glossary is local-only (gitignored).

## Dev run

The gateway container recreate kills all dev servers. Restart everything after any recreate:

```sh
# LiveKit SFU — container :7880 (+ 7881 tcp / 7882 udp for WebRTC media)
$HOME/bin/livekit-server --dev --bind 0.0.0.0 --key-file $HOME/build/livekit-keys.txt

# Web — Vite, container :5173 -> host http://localhost:5173
cd apps/web && pnpm exec vite --host 0.0.0.0 --port 5173

# API — .NET, container :8080 -> host http://localhost:18080/api/health (dev check)
cd apps/api && ASPNETCORE_ENVIRONMENT=Development ASPNETCORE_URLS=http://0.0.0.0:8080 dotnet run --no-launch-profile
```

Port map (host -> container): `5173 -> 5173` web, `18080 -> 8080` API (Windows reserves host-side 8080). Port `3000` inside the container belongs to the WhatsApp bridge — never use it.

Browser -> API calls go through the Vite dev proxy `/api -> http://127.0.0.1:8080`. Do not hardcode `localhost:18080` in frontend code.

LiveKit keys: the server loads a generated dev key pair from `$HOME/build/livekit-keys.txt`; the API reads the same pair from `apps/api/appsettings.Development.json` (both gitignored). Keep them in sync (the key file must be mode 600 or the server refuses to start). The web client joins at `ws://localhost:7880` — publish 7880 (+ 7881 tcp, 7882 udp) in docker-compose.yaml for browser access.
