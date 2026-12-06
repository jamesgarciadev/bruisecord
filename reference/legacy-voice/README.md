# Legacy Voice Pipeline — Reference (port source for Phase 2)

> **Reference only.** Nothing here is built, linted, type-checked, or tested by the
> bruisecord2 toolchain — the pnpm workspace, `Brucecord.slnx`, tsconfig, ESLint and
> Vitest all scope to `src/` or explicit project paths, so this folder is inert.
> Recovered 2026-12-06 from the pre-revamp commit `5d98a52^` (the legacy TS monorepo
> that revamp `5d98a52` deleted). Restore any file with
> `git show 5d98a52^:<original-path>` (mapping below).

## Why this folder exists

The voice pipeline was **built and debugged across ~9 commits** in the legacy
implementation, with hard-won fixes (remote-audio auto-attach, track source tags,
the mic-gain pipeline, mobile autoplay unlock, the duplicate-mic-track fix). Porting
that proven code is cheaper and safer than rewriting it from scratch. This is the
source James and the agent port **from** — see the port map below.

Phase 2 done-when (bible §13): **"5 people talk smoothly for 30 min; sidebar always
accurate."**

---

## Inventory (19 files)

| Recovered path | Original path | Lines | Role |
|---|---|---|---|
| `web/lib/livekit.ts` | `apps/web/src/lib/livekit.ts` | 58 | Room connect, token fetch, `setCamera` |
| `web/lib/mic.ts` | `apps/web/src/lib/mic.ts` | 140 | Mic handle + **gain pipeline** (SDK vs custom GainNode) |
| `web/lib/audioSettings.ts` | `apps/web/src/lib/audioSettings.ts` | 100 | Input/output device, gain, master + per-participant volume |
| `web/lib/participants.ts` | `apps/web/src/lib/participants.ts` | 26 | Room-board state: `micIsMuted`, `speakerSids`, `ParticipantView` |
| `web/lib/rooms.ts` | `apps/web/src/lib/rooms.ts` | 44 | Room-registry client → `/api/rooms` *(legacy architecture)* |
| `web/components/AudioSettingsPanel.vue` | `apps/web/src/components/AudioSettingsPanel.vue` | 308 | Audio settings UI |
| `web/views/HomeView.vue` | `apps/web/src/views/HomeView.vue` | 760 | **The whole legacy voice UI** (flat room list, no guild model) |
| `web/views/MicTestView.vue` | `apps/web/src/views/MicTestView.vue` | 313 | Mic diagnostic screen (device list, level verdicts) |
| `web/views/SettingsView.vue` | `apps/web/src/views/SettingsView.vue` | 24 | Thin settings route wrapper |
| `web/lib/__tests__/livekit.spec.ts` | `apps/web/src/lib/__tests__/livekit.spec.ts` | 78 | Token + connect tests |
| `web/lib/__tests__/participants.spec.ts` | `apps/web/src/lib/__tests__/participants.spec.ts` | 37 | Room-board tests |
| `web/lib/__tests__/rooms.spec.ts` | `apps/web/src/lib/__tests__/rooms.spec.ts` | 58 | Registry client tests *(legacy architecture)* |
| `api/Program.cs` | `apps/api/Program.cs` | 210 | **LiveKit token minting + room registry** |
| `api/appsettings.json` | `apps/api/appsettings.json` | 9 | Minimal (Logging/AllowedHosts) |
| `api/appsettings.Local.example.json` | `apps/api/appsettings.Local.example.json` | 9 | LiveKit `Mode`/keys/URLs config reference |
| `tools/lkdiag/` | `tools/lkdiag/` | 77+11 | Server-side track inspector (`Program.cs` + `.csproj`) |
| `tools/lklisten/listen.py` | `tools/lklisten/listen.py` | 164 | Per-participant TX levels (RMS/peak + active speakers) |
| `docs/voice-debugging-notes.md` | `docs/voice-debugging-notes.md` | 133 | The hard-won fix log |

> `deploy/livekit.yaml` is **not** here on purpose — it is current bruisecord2 infra
> (revamp added it), not a legacy artifact.

---

## Port map

### ✅ Already done in bruisecord2 (no work needed)

The **voice channel data model** and infra already exist:

- `ChannelType.Voice` enum (`src/Brucecord.Domain/Enums.cs`), `Channel` entity with
  voice-only fields (`Entities.cs` — UserLimit/Bitrate), `ChannelService` validating
  `'text' | 'voice' | 'category'` and capping voice `UserLimit` at 99.
- **Guilds auto-seed a voice channel**: `GuildService` creates a "Voice Channels"
  category → a "General" `ChannelType.Voice` channel for every new guild.
- `ChannelDto` / `CreateChannelRequest` already carry `UserLimit` + `Bitrate`; the
  `guild.joined` / `ready` payload already has a **`VoiceStates`** field (currently
  empty `unknown[]` — wire it in Phase 2).
- Web `api.ts` `ChannelDto.type` + `createChannel` already send/accept `'voice'`;
  `GuildView.vue` already models voice-channel creation.
- Infra: LiveKit container (`deploy/compose.dev.yml`, `--dev`, ports 7880/7881/7882),
  `deploy/livekit.yaml` (prod template), appsettings `LiveKit` section,
  `deploy/.env.example` keys (`LiveKit__Url/PublicKey/ApiSecret/WebhookKey`).

### 🔁 Port as-is (proven logic — lift directly)

- **`web/lib/mic.ts`** — the mic-gain pipeline. `gain === 1` → SDK path
  (`setMicrophoneEnabled(true, {deviceId})`); `gain != 1` → `getUserMedia` →
  `AudioContext` GainNode → `MediaStreamDestination`, published with an explicit
  `source: Track.Source.Microphone` tag. Verified against livekit-client 2.26.
- **`web/lib/participants.ts`** — `micIsMuted(p)`, `speakerSids(speakers)`,
  `ParticipantView`. Pure helpers.
- **`web/lib/audioSettings.ts`** + **`web/components/AudioSettingsPanel.vue`** —
  port, adapting into the new `SettingsOverlay.vue`.
- **`web/lib/livekit.ts`** — `joinRoom` / `setCamera` / `fetchLivekitToken` /
  `livekitUrl`. **Change** the token endpoint to `/api/voice/{channelId}/token` and
  pass the channel GUID as the room name (see architecture note).
- **`web/views/MicTestView.vue`** — standalone mic diagnostic (no LiveKit dependency
  for measurement). Port as the Phase 4 "mic test" feature.
- **`tools/lkdiag/`** + **`tools/lklisten/listen.py`** — port as verification tools
  for the multi-user test.
- **`docs/voice-debugging-notes.md`** — keep as the fix log / regression reference.
- **`web/lib/__tests__/livekit.spec.ts`** + **`participants.spec.ts`** — port, adapting
  to the new token-endpoint shape.

### 🔧 Re-anchor (logic lifts out; the shell changes)

- **`web/views/HomeView.vue` (760 lines)** — the legacy voice UI. The *logic* ports:
  participant board, speaking highlight (`activeSpeakers`), `trackVersion` bumps on
  `TrackMuted`/`TrackUnmuted`, mic/camera toggles (camera **off by default**),
  `unlockAudio()` on the join gesture, `soundLocked` banner, remote-audio attach +
  `el.play()`, per-participant volume + output routing. The *shell* does **not** port:
  the flat room list / create-room / join-a-room flow is replaced by joining a
  **voice channel inside `GuildView`**. This re-anchoring is the bulk of the port.

### 🗑️ Drop (legacy architecture, superseded)

- **`web/lib/rooms.ts`** + **`rooms.spec.ts`** — the `/api/rooms` registry. Bruisecord
  uses guild-scoped channels; there is no room registry.
- **`web/views/SettingsView.vue`** — thin wrapper; the new app uses `SettingsOverlay`.
- **`api/Program.cs` room-registry half** (the Postgres `rooms` table + `/api/rooms`
  endpoints) — drop. The **token-minting half** ports as a *concept* only (see below).
- **`api/appsettings*.json`** — config reference only; the new appsettings already has
  the `LiveKit` section.

---

## ⚠️ Key architecture difference: rooms → guild channels

This is the one place the port is **not** a copy:

| | Legacy | Bruisecord (bible §6.3) |
|---|---|---|
| Unit | Flat named **room** (user-created, `/api/rooms`) | **Voice channel** inside a guild |
| Room name | Arbitrary string | Channel **GUID** |
| Token | `GET /api/token?room=&identity=` — **no auth** | `POST /api/voice/{channelId:guid}/token` → `{ livekitUrl, token }` |
| Authorization | None | Must **authenticate** the caller, confirm the channel exists **and is a voice channel**, confirm the caller is a **guild member**, then mint a token scoped to that room with `roomJoin/canPublish/canSubscribe/canPublishData` grants |

So the token endpoint is **new code with real authz**, informed by the legacy
`Program.cs` minting logic (the `Livekit.Server.Sdk.Dotnet` signer + the <256-bit
dev-secret HS256 fallback that makes local `--dev` mode work). Do not expose an
unauthenticated token endpoint.

---

## Hard-won fixes to preserve (do not regress)

From `docs/voice-debugging-notes.md` + the legacy commit log:

1. **Remote audio auto-attach** — livekit-client v2 does *not* auto-attach subscribed
   tracks; you must `attachToElement` **and** call `el.play()` explicitly
   (commit `78709db`).
2. **Track source tags** — publish mic/camera via the SDK enable methods
   (`setMicrophoneEnabled` / camera) so tracks carry `MICROPHONE` / `CAMERA` source
   tags; this is what makes mute state and the participant board correct
   (commit `21e81ab`, verified server-side with lkdiag).
3. **Mute semantics** — `setMicrophoneEnabled(false)` = complete silence to others;
   independent of camera (commit `21e81ab`).
4. **Mic-gain pipeline** — `mic.ts` dual path (SDK at gain 1, custom GainNode above),
   custom path publishes with an explicit `MICROPHONE` tag; verified vs livekit-client
   2.26.
5. **Mobile autoplay unlock** — `unlockAudio()` runs inside the Join-click user
   gesture; `TrackSubscribed` → `el.play()`; a `NotAllowedError` raises the
   `soundLocked` "Tap to enable sound" banner, and `enableSound()` retries `play()`
   inside the tap's activation window (commit `2590528`).
6. **Camera off by default** + independent mic/camera controls (James's explicit
   request; commit `2590528`).
7. **Speaking + mute indicators** — speaking ring from LiveKit `ActiveSpeakers`,
   `trackVersion` ref bumped on `TrackMuted`/`TrackUnmuted` so mute icons re-render
   (commit `a4a8f69`).

---

## Verification tooling (for the multi-user test)

- **`tools/lkdiag`** — server-side track inspector: shows each participant's tracks,
  mute flags, and CAMERA-track presence. Use to confirm one MICROPHONE track per
  device and correct mute state.
- **`tools/lklisten/listen.py`** — per-participant TX levels (RMS/peak) + active
  speakers; the on-screen "N/M tracks playing" diagnostic pairs with this for
  silent-phone debugging.
- **`MicTestView.vue`** — client-side mic diagnostic (enumerate `audioinput` devices,
  capture each, LIVE/QUIET/DEAD verdicts).

---

## Original-path mapping (for `git show 5d98a52^:<path>`)

```
reference/legacy-voice/web/lib/*            <- apps/web/src/lib/*
reference/legacy-voice/web/components/*     <- apps/web/src/components/*
reference/legacy-voice/web/views/*          <- apps/web/src/views/*
reference/legacy-voice/api/*                <- apps/api/*
reference/legacy-voice/tools/lkdiag/*       <- tools/lkdiag/*
reference/legacy-voice/tools/lklisten/*     <- tools/lklisten/*
reference/legacy-voice/docs/*               <- docs/*
```