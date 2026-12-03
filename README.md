# bruisecord

Self-hosted Discord-style voice app monorepo: LiveKit SFU + .NET API (`apps/api`) + Vue web client (`apps/web`). Agent roles and conventions live in `AGENTS.md`; the project glossary is local-only (gitignored).

## Dev run

The gateway container recreate kills all dev servers. Restart both after any recreate:

```sh
# Web — Vite, container :5173 -> host http://localhost:5173
cd apps/web && pnpm exec vite --host 0.0.0.0 --port 5173

# API — .NET, container :8080 -> host http://localhost:18080/weatherforecast
cd apps/api && ASPNETCORE_URLS=http://0.0.0.0:8080 dotnet run --no-launch-profile
```

Port map (host -> container): `5173 -> 5173` web, `18080 -> 8080` API (Windows reserves host-side 8080). Port `3000` inside the container belongs to the WhatsApp bridge — never use it.

Browser -> API calls go through the Vite dev proxy `/api -> http://127.0.0.1:8080`. Do not hardcode `localhost:18080` in frontend code.
