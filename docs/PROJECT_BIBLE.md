# Project Bible — Self-Hosted Discord-like Voice & Video App

> **Product:** **Mist** — the user-facing title (owner directive 2026-12-28, **title only**; the same-day Bruisecord → Burn'c → Mist renames supersede in order — see §0.3). Code identifiers use `Brucecord`; infra/repo/packages use `bruisecord`.
> **Owner:** James Garcia
> **Status:** Phase 0–1 complete (auth, guilds, channels, invites, web UI shell; REST + SignalR gateway wired). Phase 2 voice **built and wired into the GuildView UI** — server token endpoint (`POST /api/voice/{channelId}/token`, guild-scoped auth, HS256 signer 6/6 unit tests), web voice client (LiveKit + audio/voice stores), voice panel + settings popovers, §7.4 responsive layout, HTTPS dev server for LAN/mic testing; **solo-verified, not yet multi-user verified** (R0–R8 handoff tests outstanding; `voice.state` sidebar accuracy landing in v1.9). **Rust comms workstream started 2026-12-25** (ADR-015 revised — `docs/rust-comms-task.md`, `docs/rust-comms-design.md`); M1 + the `voice-test/` latency prototype are committed and D1–D4 are resolved (v1.10: coexist model + server-selected token backend), M2 wiring deferred. Legacy voice pipeline recovered to `reference/legacy-voice/` as the port source.
> **Last updated:** 2026-12-31
> **Doc version:** 1.14 (scope aligned with the SAVED patch design — `docs/messages-design.md` (`9781668`) is authoritative for the nine-piece patch, its rules, model, API and tests; §13.1 now tracks scope only; Q18/Q19 RESOLVED by the owner; §9 carries a superseded-routes pointer. Previous: 1.13 (home & messages plan). **Gap still open:** v1.11–v1.12 received no changelog rows — backfill owed.)

---

## 0. How to Use This Document (READ FIRST — humans and AI models)

### 0.1 Purpose
This file is the **single source of truth** for the project. Every AI model, agent, or coding assistant working on this codebase must read it before writing code, and must follow it when it conflicts with its own defaults or habits.

### 0.2 Rules for AI models / agents
1. **Use the glossary terms exactly** (§14). Do not invent synonyms. If the bible says `Guild`, do not write `Server`, `Workspace`, or `Community` in code.
2. **Respect scope** (§2). Do not build features listed under *Out of Scope* unless a human explicitly asks.
3. **Follow the decisions in §4 (ADRs).** If you believe a decision is wrong, say so and propose a change — do not silently deviate.
4. **Event names, API routes, and entity fields** in §6, §8, §9 are contracts. Change them only by updating this document first.
5. **Never put secrets in code** (LiveKit API secret, JWT signing key, DB passwords). Use environment variables (§12).
6. **When something is undefined here**, check §15 *Open Questions*. If it's not there, make the smallest reasonable choice, mark it with `// DECISION-NEEDED:` in code, and report it.
7. **Discord-like ≠ Discord.** Mimic layout and UX patterns; never copy Discord's name, logo, mascot, proprietary font (gg sans), sound files, or icons. Use our own assets.
8. Keep changes **small and phase-aligned** (§13). Don't scaffold Phase 4 while Phase 1 is unfinished.
9. **Naming (§0.3):** anything user-facing — UI titles, labels, copy, user docs, the GitHub README — says **Mist** (title only; owner directive 2026-12-28). The spellings `Brucecord` (code: projects, classes, solution prefix) and `bruisecord` (infra: repo folder, DB, Docker network, package names) are for code/files only and are **not renamed**. Never write "Brucecord" where a user would read it.

### 0.3 Naming
| Thing | Value | Examples |
|---|---|---|
| **Product name — all user-facing text** | **Mist** | UI titles, labels, settings, copy, README, anything a user reads |
| Code identifiers | `Brucecord` | `Brucecord.Api`, `Brucecord.Domain`, `Brucecord.slnx` |
| Infra / repo / packages (lowercase) | `bruisecord` | repo `bruisecord`, folder `bruisecord2`, `bruisecord-web`, DB `bruisecord`, Docker network `bruisecord_net`, `localStorage` keys `bruisecord.*` |

> **Rule:** `Brucecord`/`bruisecord` never appear in user-facing copy — that is always **Mist**. The rename is **title only** (owner directive 2026-12-28): no file, repo, DB, package or code renames. *(History: the placeholder codename `Hearth`, the v1.5 "Brucecord"-for-UI decision, the Bruisecord product name, and the same-day Burn'c are all superseded by this table — the owner called Mist "this time and the last".)*

---

## 1. Product Vision

A **self-hosted, private Discord-like app** for a small group (friends, team, homelab users) that nails the fundamentals:

- Join a **voice channel** with one click and talk with low latency.
- Turn on **camera**, **share screen**, **mute/deafen**, and tune **input/output devices and volumes**.
- Fire off **soundboard** clips.
- Organize people into **guilds** (servers) with **channels**.
- Secure **registration and login**.
- A **UI that feels like Discord** — anyone who's used Discord should know where everything is.

**Target scale (v1):** ≤ 50 registered users, ≤ 25 concurrent participants in one voice channel, ≤ 10 concurrent video publishers per channel. Single VPS (Linode).

**Ambition (beyond v1):** ship a native **Windows desktop client** (`.exe`), extend to **mobile** (Android + iOS), and — at scale — own the **media plane** with a self-built **Rust SFU** (the path Discord took from Go to Rust). See §3.3 Platform strategy and ADR-013/014/015. v1 ships browser-only: media runs on LiveKit, with a Rust audio plane (`bruisecord-comms`) being built in parallel (ADR-015). Native clients remain beyond v1.

---

## 2. Scope

### 2.1 In Scope (v1)
| Area | Features |
|---|---|
| **Auth** | Register, login, logout, refresh session, unique username + display name, avatar upload |
| **Guilds** | Create guild, invite via link/code, join, leave, guild icon, owner can delete |
| **Channels** | Categories, voice channels, text channels (basic), create/rename/reorder/delete |
| **Voice** | Join/leave voice channel, speaking indicator, voice connection status, reconnect |
| **Mute/Deafen** | Self mute, self deafen, guild (server) mute/deafen by moderators |
| **Audio controls** | Input device, output device, input volume, output volume, per-user volume (0–200%), input sensitivity / VAD, push-to-talk, noise suppression / echo cancellation / AGC toggles, mic test |
| **Camera** | Toggle camera, camera device select, video grid, focus/spotlight a tile |
| **Screen share** | Share screen/window/tab, optional tab/system audio, watch stream, fullscreen |
| **Soundboard** | Upload clips per guild, play clip into voice, per-user soundboard volume, cooldown |
| **Presence** | Online / idle / DND / invisible, who is in which voice channel |
| **UI** | Discord-like 4-column layout, dark theme, user settings modal, guild settings modal |
| **Desktop client** *(Phase 5)* | Native Windows `.exe` via a .NET WebView2 shell wrapping the same web app — global push-to-talk, system tray, native context menus, auto-update (ADR-013); first-run host connection + quick-connect pairing (`docs/phase5-clients-design.md`) |
| **Android client** *(Phase 5 — amendment proposed)* | small Kotlin WebView app around the same web app: sideload APK, foreground-service call survival, host connection + pairing (ADR-014 amendment approved by @claude, pending owner — `docs/phase5-clients-design.md`) |

### 2.2 Out of Scope (v1) — do not build unless asked
threads/forums · reactions · rich embeds · bots/webhooks · Nitro-like perks · stage channels · E2EE · native iOS app *(post-v1 — ADR-014; the Android build moved to Phase 5 as a proposed amendment — `docs/phase5-clients-design.md`)* · message search · federation · stickers/custom emoji · voice recording · push notifications. *(2026-12-31: **DMs & group DMs · friends system moved out of this list** — owner request; Q18/Q19 resolved by the owner the same day; the plan is §13.1 and its authoritative rules live in `docs/messages-design.md`.)*

### 2.3 Text Channels — scope note
Text channels exist so the guild structure feels complete. v1 supports: send message, show history (paginated), edit/delete own message, simple markdown. Nothing more.

**Status 2026-12-31: NOT BUILT YET.** The app cannot send text messages at all today — not in a server's text channels (confirmed by @claude; the `Messages` table verified empty — 0 rows on the owner's Mist, read-only, 2026-12-31). The design is saved: `docs/messages-design.md` (pieces 2–3 — text channels, private messages, groups). Until the pieces land, this section is scope, not status; do not assume a messaging UI or API exists.

---

## 3. Architecture Overview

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

   Caddy (reverse proxy, automatic HTTPS) in front of web, api, livekit
```

### 3.1 Why an SFU (not peer-to-peer mesh)
In a mesh, each participant uploads one stream **per other participant**; with 8 people on camera that's 7 uploads each — unusable. An **SFU** (Selective Forwarding Unit) receives one upload per track and forwards it to everyone else, supporting **simulcast** (multiple qualities) so each viewer gets what their bandwidth allows. LiveKit is our SFU.

### 3.2 Responsibility split
| Concern | Owner |
|---|---|
| Who is allowed into which voice channel | **Brucecord.Api** (mints LiveKit token after permission check) |
| Moving audio bytes | **LiveKit** or **bruisecord-comms** (server-selected per channel, §6.3) |
| Moving video/screen bytes | **LiveKit** |
| Mute/deafen/camera/stream **state** shown in UI | **Brucecord.Api** gateway (`VoiceState`) — source of truth for the sidebar |
| Actual track mute | **Client** via LiveKit SDK; server-enforced mute via LiveKit server API |
| Device selection, volumes, VAD, PTT | **Client only** (stored in localStorage) |
| Guilds, channels, users, messages, clips | **Brucecord.Api** + PostgreSQL |

> **Prior art — the two-plane model.** Discord splits voice the same way we do: a **signaling/state plane** (their Elixir gateway — websockets, presence, who-is-where) and a **media plane** (an SFU — originally Go, with latency-critical paths rewritten in **Rust** to escape GC pauses). Our **SignalR gateway** (ADR-003) is the state plane and **LiveKit** (ADR-002, a Go SFU) is the media plane; audio bytes never touch the .NET API, so a gateway hiccup never drops audio. We use SignalR rather than Elixir because BEAM-scale concurrency is irrelevant at v1 scale (§1), and the Rust lesson belongs to the **SFU**, not the gateway — see ADR-015.

### 3.3 Platform strategy (web → desktop → mobile)

The web app (Vue 3 SPA) is the **single implementation of the product**; every other platform is a shell or native client around the **same §8 gateway + §9 REST contracts**. The contracts are the foundation that makes multi-platform possible — keep them strict.

| Platform | Status | Approach | Native integrations |
|---|---|---|---|
| **Web** | v1 (shipping) | Vue 3 SPA in the browser | Browser media APIs; push-to-talk only while the tab is focused |
| **Desktop (Windows `.exe`)** | Phase 5 (ADR-013) | .NET **WebView2** shell wrapping the same web app | Global push-to-talk hotkey, system tray, **native context menus**, OS/file integration, auto-update; first-run host connection + quick-connect pairing (`docs/phase5-clients-design.md`) |
| **Mobile — Android** | **Phase 5 — amendment proposed** (ADR-014 revision approved by @claude, pending owner) | small **Kotlin WebView** app around the same web app | LiveKit web SDK in the WebView + mic permission, foreground-service call survival, sideload APK now / Play Store later; push deferred |
| **Mobile — iOS** | post-v1 (ADR-014) | **Native Swift / SwiftUI** | LiveKit iOS SDK, CallKit, background audio, push |

**Context menus** are defined once per target and rendered natively per platform (§7.6). **Media plane:** LiveKit (Go) today; a self-built **Rust SFU** is in progress (ADR-015), mirroring Discord's Go→Rust evolution. Mobile and desktop consume the identical gateway/REST contracts — adding a platform needs no server changes.

---

## 4. Architecture Decision Records (ADRs)

| # | Decision | Rationale | Alternatives considered |
|---|---|---|---|
| ADR-001 | **Backend: ASP.NET Core (.NET 10 LTS), C#** | Owner's strongest stack; first-class real-time via SignalR | Node/TS, Go |
| ADR-002 | **Media: self-hosted LiveKit server** (Apache-2.0) | Production-grade SFU, simulcast, built-in TURN, server API for force-mute, good JS SDK, Docker-friendly | mediasoup (more DIY), Janus, Jitsi (too opinionated), raw mesh WebRTC (doesn't scale) |
| ADR-003 | **Gateway: SignalR** over WebSockets with Redis backplane | Native to .NET, groups map cleanly to guilds/channels | Raw WebSocket, Socket.IO |
| ADR-004 | **Frontend: Vue 3 + TypeScript + Vite + Pinia + Tailwind CSS** | Owner knows Vue; Pinia fits real-time store updates | React/Next.js |
| ADR-005 | **DB: PostgreSQL 16+ via EF Core (Npgsql)** | Free, light on a VPS, great EF Core support | SQL Server (licensing/RAM on Linode) |
| ADR-006 | **Ephemeral state in Redis** (presence, voice states) | Fast, TTL-based cleanup, survives API restarts | In-memory (lost on restart) |
| ADR-007 | **Object storage: MinIO** (S3 API) | Self-hosted, swap for Linode Object Storage later with no code change | Local disk |
| ADR-008 | **Auth: ASP.NET Core Identity + JWT access token (15 min) + rotating refresh token in httpOnly cookie** | Standard, secure, SPA-friendly | Keycloak (heavier), sessions only |
| ADR-009 | **Soundboard = separate published audio track** (`source: soundboard`), not mixed into the mic | Lets each listener set soundboard volume separately and mute it independently; plays even when mic is noise-gated | Mix into mic via Web Audio; broadcast "play" event and play locally |
| ADR-010 | **Reverse proxy: Caddy** | Automatic Let's Encrypt, tiny config | Nginx + certbot, Traefik |
| ADR-011 | **Deployment: Docker Compose on a single Linode VPS** | Simple for v1 scale | Kubernetes (overkill) |
| ADR-012 | **IDs: UUIDv7** for all entities | Sortable by time, safe to expose, no enumeration | Snowflake IDs, int identity |
| ADR-013 | **Desktop client: native Windows `.exe` via a .NET WebView2 shell** (Phase 5; revised 2026-12-28 — adds the first-run host connection + quick-connect pairing, `docs/phase5-clients-design.md`) | Reuses the C#/.NET stack and the existing Vue web app; adds global push-to-talk, system tray, native context menus, and auto-update that a browser tab cannot | Tauri v2 (Rust — new toolchain, smaller binary), Electron (heavy, JS runtime) |
| ADR-014 | **Mobile: React Native (Android) + native Swift/SwiftUI (iOS)** (post-v1 direction; **amendment proposed 2026-12-28** — Android moves to Phase 5 as a small Kotlin WebView app around the same web app, RN revisited later with evidence from that build; approved by @claude, pending owner — `docs/phase5-clients-design.md`) | Owner's call: React Native for Android velocity + the LiveKit RN SDK; native iOS for platform polish (CallKit, background audio). Trade-off accepted: two mobile stacks to maintain | React Native on both (one codebase, less iOS polish), Flutter (not in our stack), native Kotlin Android |
| ADR-015 | **Media plane: self-built Rust comms service** — *revised 2026-12-25 (owner directive): the build starts now; the original "post-v1, trigger-gated" stance is superseded. ADR-002 (LiveKit) remains the v1 media plane; once the Rust plane is proven it takes over **voice audio**, while LiveKit keeps video/screen share (coexist, decided 2026-12-26).* | Discord's Go→Rust story: GC pauses in a Go SFU caused latency spikes unfixable by tuning; owning the latency-critical media path in Rust (no GC) is the ceiling-raiser. Owner goals: quick join, minimal latency, properly tested. Integration strategy **decided 2026-12-26 (bible v1.10, D2): coexist** — comms owns voice audio, LiveKit owns video/screen share; video is the secondary transport (if it drops, audio must not; separate transports in the M2 voice store) | Keep LiveKit indefinitely, mediasoup (C++/Node), Janus |

---

## 5. Domain Model

> All entities: `Id` (UUIDv7), `CreatedAt` (UTC), `UpdatedAt` (UTC). Soft delete only where noted.

### 5.1 User
| Field | Type | Notes |
|---|---|---|
| `Username` | string(2–32) | Unique, lowercase, `[a-z0-9_.]`, no consecutive dots |
| `DisplayName` | string(1–32)? | Shown in UI; falls back to `Username` |
| `Email` | string | Unique, private |
| `PasswordHash` | string | Identity (PBKDF2) or Argon2id |
| `AvatarKey` | string? | MinIO object key |
| `Status` | enum `UserStatus` | User-chosen; actual presence computed (§7.9) |
| `CustomStatusText` | string(0–128)? | |

### 5.2 Guild (UI: "Server")
| Field | Type | Notes |
|---|---|---|
| `Name` | string(2–100) | |
| `IconKey` | string? | |
| `OwnerId` | FK User | |

### 5.3 GuildMember
| Field | Type | Notes |
|---|---|---|
| `GuildId`, `UserId` | composite PK | |
| `Nickname` | string(1–32)? | Guild-specific display name |
| `Role` | enum `GuildRole` | `Owner`, `Admin`, `Moderator`, `Member` (v1 = fixed roles, no custom roles) |
| `IsServerMuted` | bool | Set by moderators |
| `IsServerDeafened` | bool | Set by moderators |
| `JoinedAt` | datetime | |

`MemberRestriction { GuildId, UserId, IsServerMuted, IsServerDeafened }` keeps a mute or deafen while someone is out of the server; accepting an invite restores it.

`ChannelRestriction { ChannelId, UserId, CreatedAt }`: a row is a Room Mute (§6.4). Deleted with the channel or the account, not with the membership.

### 5.4 Channel
| Field | Type | Notes |
|---|---|---|
| `GuildId` | FK | |
| `ParentId` | FK Channel? | Points to a `Category` |
| `Type` | enum `ChannelType` | `Category`, `Text`, `Voice` |
| `Name` | string(1–100) | Text channels: lowercase-kebab (`general-chat`); voice: free text |
| `Position` | int | Order within parent |
| `UserLimit` | int? | Voice only, 0/null = unlimited, max 99 |
| `Bitrate` | int | Voice only, default 64000, range 8000–128000 |
| `IsPrivate` | bool | Hidden unless allowed by overrides (§10.5) |
| `IsLocked` | bool | Voice: Members can't join (§10.3) |
| `VideoEnabled` / `StreamingEnabled` / `SoundboardEnabled` | bool | Voice toggles, default true |
| `RequirePushToTalk` | bool | Voice, default false |
| `SlowModeSeconds` | int | Text, default 0 |
| `IsReadOnly` | bool | Text announcement mode |
| `PermissionsSynced` | bool | Inherits category overrides when true |

### 5.4a ChannelModerator · ChannelPermissionOverride · AuditLogEntry
Defined in §10.4, §10.5, §10.7 respectively (Postgres tables).

### 5.5 Invite
| Field | Type | Notes |
|---|---|---|
| `Code` | string(8) | Unique, URL-safe |
| `GuildId`, `CreatedById` | FK | |
| `MaxUses` | int? | null = unlimited |
| `Uses` | int | |
| `ExpiresAt` | datetime? | default 7 days |

### 5.6 Message (text channels)
| Field | Type | Notes |
|---|---|---|
| `ChannelId`, `AuthorId` | FK | |
| `Content` | string(1–2000) | |
| `EditedAt` | datetime? | |
| `IsDeleted` | bool | Soft delete |

### 5.7 SoundboardSound
| Field | Type | Notes |
|---|---|---|
| `GuildId` | FK | |
| `Name` | string(2–32) | |
| `Emoji` | string? | Unicode emoji only |
| `FileKey` | string | MinIO key, stored as `.ogg` (Opus) after server-side transcode |
| `DurationMs` | int | ≤ 5000 |
| `Volume` | decimal 0.0–1.0 | Default clip volume |
| `UploadedById` | FK User | |

### 5.8 VoiceState (ephemeral — Redis, not Postgres)
| Field | Type | Notes |
|---|---|---|
| `UserId` | | Key |
| `GuildId`, `ChannelId` | | Null when not in voice |
| `SessionId` | string | One per connected client tab |
| `SelfMute`, `SelfDeaf` | bool | |
| `ServerMute`, `ServerDeaf` | bool | Mirrors GuildMember flags |
| `RoomMute` | bool | A Room Mute in this channel; `ServerMute` keeps meaning the server-wide one |
| `SelfVideo` | bool | Camera on |
| `SelfStream` | bool | Screen share on |
| `Speaking` | — | **Not stored.** Derived client-side from LiveKit `ActiveSpeakers` |
| `JoinedAt` | datetime | |

### 5.9 Enums (canonical)
```csharp
enum ChannelType   { Category = 0, Text = 1, Voice = 2 }
enum GuildRole     { Member = 0, Moderator = 1, Admin = 2, Owner = 3 }
enum UserStatus    { Online = 0, Idle = 1, DoNotDisturb = 2, Invisible = 3 }
enum Presence      { Offline = 0, Online = 1, Idle = 2, DoNotDisturb = 3 }   // computed, what others see
enum VoiceConnectionState { Disconnected, Connecting, Connected, Reconnecting, Failed }
enum TrackSource   { Microphone, Camera, ScreenShare, ScreenShareAudio, Soundboard }  // matches LiveKit Track.Source + our Soundboard
```

### 5.10 Relationships
```
User 1─* GuildMember *─1 Guild 1─* Channel (self-ref Category → children)
Guild 1─* Invite     Guild 1─* SoundboardSound     Channel(Text) 1─* Message
User 1─0..1 VoiceState ─→ Channel(Voice)   // a user is in at most ONE voice channel at a time
```

---

## 6. Feature Specifications

### 6.1 Auth & Registration
**Register** — fields: email, username, display name (optional), password, date of birth (age gate ≥ 13, configurable), "I agree" checkbox.
- Password (project standard, 2026-12): **min 10 chars, ≥1 capital letter, ≥1 digit, ≥1 symbol**; rejected if in a common-password list. (`Password1!` is the canonical sample.) Dev accounts can be seeded with `deploy/seed_dev_users.py` until email verification exists.
- Username availability checked live (debounced 400 ms) via `GET /api/auth/username-available`.
- On success → auto-login → land on Home (no guilds yet → empty state with "Create a Server / Join a Server").

**Login** — email (or username) + password. "Forgot password" is **Phase 4** (needs SMTP); until then, admin CLI reset.

**Session**
- Access token (JWT, 15 min) in memory only — never localStorage.
- Refresh token (30 days, rotating, reuse detection revokes family) in `httpOnly; Secure; SameSite=Strict` cookie.
- SignalR connects with `accessTokenFactory`; when refused, refresh then reconnect (§8.3).
- Logout revokes refresh token and disconnects voice.

**Rate limits** — login: 5/min/IP; register: 3/hour/IP. Counted per client address (IPv6: per /64), taken from `X-Forwarded-For` only when a trusted proxy wrote it: this machine, or a network in `ReverseProxy:TrustedNetworks`.

**Optional bootstrap mode** — `REGISTRATION_MODE=open | invite_only | closed` (env). Default `invite_only` for self-hosting: registering requires a valid guild invite code.

### 6.2 Guilds & Channels
- Create guild → creator becomes `Owner`; seeded with category **Text Channels** → `#general`, category **Voice Channels** → `General` (voice).
- Join via `/invite/{code}` link or "Join a Server" modal.
- Channel management (Admin+): create, rename, delete, drag-reorder (updates `Position`), move into/out of category, set voice `UserLimit`/`Bitrate`.
- Deleting a voice channel disconnects everyone in it (`voice.disconnected` with reason `channel_deleted`).
- Leaving a guild: Owner must transfer ownership or delete the guild first.

### 6.3 Voice Channels
**Join flow**
1. User clicks a voice channel in the sidebar.
2. If already in another voice channel → leave it first (one voice channel per user, across all guilds).
3. Client → `POST /api/voice/{channelId}/token` → API checks membership, `UserLimit`, bans → returns `{ backend, url, token, livekitUrl }`. `backend` is `"livekit"` or `"comms"`, chosen **server-side** from config (global default LiveKit + optional per-channel/guild override for testing); the client never sends a preference. While a channel is occupied everyone gets the **same** backend (resolved from current voice state in Redis); config applies only when the channel is empty. `livekitUrl` is kept for one release so older bundles keep working — a client missing `backend` treats it as `"livekit"`. Token grants: `roomJoin`, `room = channelId`, `canPublish`, `canSubscribe`, `canPublishData`, `identity = userId`, metadata `{ displayName, avatarUrl }`.
4. Client connects LiveKit `Room` with `adaptiveStream: true, dynacast: true`.
5. Client publishes microphone track (respecting saved self-mute).
6. Client sends `voice.state.update` over the gateway → API stores `VoiceState` → broadcasts `voice.state.updated` to the guild.
7. Play **join sound** locally; other participants play join sound when they receive the event.

**Leave** — "Disconnect" button (phone icon) in the voice panel, joining another channel, closing tab, or logout. API also cleans up from LiveKit webhook `participant_left` and a Redis TTL heartbeat (30 s) so ghosts never stick in the sidebar.

**Join tokens** last 2 minutes and carry the person's current permissions. LiveKit can't revoke one, so every `participant_joined` webhook is re-checked against the database, and a server-side sweep repeats that for everyone every 30 s.

**Speaking indicator** — green ring on every avatar of someone in your call (channel list, call view, member list, your own panel), driven by LiveKit `ActiveSpeakersChanged`. Your own is measured in the page from the sound that is really sent, so after mute, push-to-talk and input gain; it means "Mist is sending your voice". For the others, the server's `audio` settings make it show quiet, leaking microphones too (`deploy/compose.yml`). Calls elsewhere show no ring.

**Connection panel** (above user panel) shows: `Voice Connected` (green) / `Connecting…` / `RTC Connecting` / `Reconnecting`, channel + guild name (in a friend call the conversation's title), ping (ms) from `RTCStatsReport` round-trip time, and buttons: camera, screen share, soundboard, disconnect.

**Reconnect** — on network drop the active backend reconnects; UI shows `Reconnecting`. After 30 s → `Failed` with "Retry" button.

### 6.4 Mute / Deafen
| Action | Who | Effect | Icon state |
|---|---|---|---|
| **Self Mute** | self | Mic track muted (`track.mute()`, stops sending audio). Others see crossed-mic icon. | Mic slashed red |
| **Self Deafen** | self | Mute all incoming audio locally (set every remote audio element volume 0) **and** forces Self Mute. Undeafen restores audio but leaves the mic muted until the user unmutes; unmuting while deafened also undeafens. Self Mute and Self Deafen are one saved setting each: joining, switching or leaving a channel never resets them. | Headphones slashed red |
| **Server Mute** | Moderator+ | API removes the LiveKit permission to publish (`canPublish`), in every call the person has in that server; client cannot unmute. Never changes the person's own mute. Persists across sessions until lifted. | Mic slashed red, "Muted in this server by a moderator" |
| **Room Mute** | Moderator+ | The same, in one voice channel only (`ChannelRestriction`). Independent of Server Mute: someone can talk only when neither is set. Lasts until lifted, also after leaving the room or the server; a move doesn't carry it along. There is no Room Deafen | Mic slashed red, "Muted in this room by a moderator" |
| **Server Deafen** | Moderator+ | Removes `canSubscribe` as well as `canPublish`, so it also implies server mute | Headphones slashed red with lock |
| **Local mute (user)** | self, on someone else | Speaker icon on their volume bar in the voice channel → silent *for me only*; saved per `userId`, keeps their volume, not broadcast | Slashed speaker and "Muted by you", only on my screen |

**Hotkeys (default, rebindable):** `Ctrl+Shift+M` mute toggle, `Ctrl+Shift+D` deafen toggle. Push-to-talk key: unbound by default.

**Sounds:** mute / unmute / deafen / undeafen / join / leave / stream start / stream stop — our own short `.ogg` files, togglable in settings.

**Invariant:** `SelfDeaf ⇒ effectively muted`. `ServerDeaf ⇒ ServerMute`.

### 6.5 Audio Settings (Voice & Video settings page)
**What you hear from someone** = output volume x their per-user volume x their Lock In group's volume; silent if you are deafened, or if you muted them or their group. `effectiveVolume` in `stores/audio.ts` is the only place that works it out. Silence sets `muted` on the audio element as well as `volume`, which iPhone browsers are known to ignore.

**Lock In** (`stores/lockIn.ts`, `docs/room-mute-and-lock-in-design.md`): pick the people you want to hear in a voice channel. Two bars, **Locked in** and **Everyone else**, each with a mute icon, a number and a slider (0–100%). Everyone else starts muted, and so does anyone who joins later. Local only: nothing is sent to the API or LiveKit. It ends on leaving or switching channel; the picks and levels are remembered.

All stored client-side in `localStorage` key `hearth.audio.v1`.

| Setting | Implementation | Default |
|---|---|---|
| **Input Device** | `navigator.mediaDevices.enumerateDevices()` → `room.switchActiveDevice('audioinput', id)` | Default |
| **Output Device** | `room.switchActiveDevice('audiooutput', id)` / `HTMLMediaElement.setSinkId()`. Not supported in all browsers (Firefox limited, Safari no) → hide dropdown and show note | Default |
| **Input Volume** | Web Audio `GainNode` in a processed mic pipeline, 0–200% | 100% |
| **Output Volume** | Master multiplier applied to all remote audio, 0–200% (values > 100% via Web Audio gain, since `<audio>.volume` caps at 1.0) | 100% |
| **Per-user volume** | Right-click user → slider 0–200% → `RemoteParticipant.setVolume()`; persisted per `userId` | 100% |
| **Input Mode** | `VoiceActivity` or `PushToTalk` | VoiceActivity |
| **Input Sensitivity** | Toggle "Automatically determine" (VAD) or manual threshold slider in dBFS (−100 to 0) with live level meter; below threshold → gate (silence) mic | Auto |
| **Push-to-Talk key + release delay** | Keydown → unmute mic track; keyup + delay (default 200 ms, max 2000 ms) → mute. Note: browser PTT only works while tab is focused | — |
| **Echo Cancellation** | `getUserMedia` constraint `echoCancellation` | On |
| **Noise Suppression** | `noiseSuppression` constraint (optional RNNoise via AudioWorklet in Phase 4) | On |
| **Automatic Gain Control** | `autoGainControl` constraint | On |
| **Mic Test** | "Let's Check" button: plays mic back through output device + shows level meter, without joining voice | — |
| **Attenuation** (Phase 4) | Lower others' volume while someone speaks | Off |

**Mic pipeline (when custom processing is on):**
```
getUserMedia → MediaStreamSource → GainNode(input volume) → AnalyserNode(level/VAD) → Gate → MediaStreamDestination → LiveKit LocalAudioTrack
```

### 6.6 Camera (Video)
- Toggle "Turn On Camera" button in voice panel and in video view.
- Camera device select + live preview in settings.
- Capture default 720p@30; publish with **simulcast** layers (180p/360p/720p).
- Video grid in the channel's **Voice View** (main area): tiles for everyone; participants without camera show avatar tile; speaking = green border.
- Click a tile → **Focus** (spotlight) layout; others shrink to a strip.
- Mirror own preview (local only). "Hide non-video participants" toggle.
- Camera off ⇒ unpublish or `mute()` the camera track (prefer `mute()` for quick toggling).

### 6.7 Screen Share ("Go Live")
- `getDisplayMedia({ video: true, audio: true })` via LiveKit `setScreenShareEnabled(true, { audio: true })`.
- Quality presets: 720p30 (default), 1080p30, 1080p60 (Phase 4), with `contentHint: 'detail'` for text or `'motion'` for games.
- Audio capture: tab audio (Chromium), system audio (Chromium on Windows). Show note when unsupported.
- One active screen share per user. Multiple users may stream simultaneously.
- Sidebar shows red **LIVE** badge next to streaming users.
- Viewers must click **"Watch Stream"** to subscribe (saves bandwidth; subscribe on demand via `RemoteTrackPublication.setSubscribed(true)`).
- Viewer controls: fullscreen, pop-out (Picture-in-Picture), stream volume (for `ScreenShareAudio`), stop watching.
- Browser's own "Stop sharing" bar must sync our state (listen to `track.ended`).

### 6.8 Soundboard
- Opened from soundboard button (in voice panel), shows grid of guild's clips: emoji + name, hover to preview locally.
- **Upload (Moderator+):** mp3/ogg/wav, ≤ 512 KB, ≤ 5 s; server transcodes to Opus `.ogg` (ffmpeg), normalizes loudness, stores in MinIO. Max 24 sounds per guild.
- **Play:** client fetches clip (cached), decodes with Web Audio, routes into a dedicated `MediaStreamDestination` published as a LiveKit track with source `Soundboard` (published lazily on first play, unpublished after 30 s idle). Also emits `soundboard.played` so others see who played what (small sound icon over avatar).
- **Rules:** cannot play while self-deafened, server-muted, or server-deafened. Cooldown 2 s per user. Overlapping plays allowed (max 3 concurrent).
- **Listener controls:** "Soundboard Volume" slider in Voice settings (0–100%) applies to all `Soundboard` tracks; per-user volume also applies.
- Self-muting the mic does **not** block soundboard (matches Discord behavior).

### 6.9 Presence
- **Two sources.** The status someone chose is saved in `Users.Status`: it belongs to the account, so it is the same in all their windows and stays after a restart, until they choose again. Memory keeps only whether they are connected and whether they are idle.
- **What others see** (`PresenceService.Compute`): not connected or Invisible → `Offline`; Do Not Disturb → `DoNotDisturb`; otherwise `Idle` or `Online`.
- **To choose:** `Online`, `DoNotDisturb` or `Invisible`, by exactly these names; anything else is refused. The page offers Online and Do Not Disturb, in the menu on your own avatar and name. It shows a change when the server confirms it, not before.
- **Idle** is reported by the client (planned: after 10 min of no input; the page doesn't report it yet). It never changes what someone chose, so it doesn't show during Do Not Disturb or Invisible. Choosing Online ends it, and so does closing the last window.
- Every change happens under a lock per account, together with its notices, and each notice says what is true at that moment. Otherwise the "Offline" of an old connection can arrive after the "Online" of a reload.
- Do Not Disturb silences calls; see `docs/messages-design.md`, section 3.
- Member list groups: **Online — N**, **Offline — N**, sorted by display name.

---

## 7. UI Specification (Discord-like)

### 7.1 Layout (desktop, ≥ 1024 px)
```
┌──────┬──────────────────┬──────────────────────────────────────────┬──────────────────┐
│ 72px │      240px       │                 flex                     │      240px       │
│Guild │  Guild header    │  Channel header (48px): # name | icons   │  Member list     │
│ rail │  (48px, name ▾)  ├──────────────────────────────────────────┤  (Online — 3)    │
│      ├──────────────────┤                                          │   ● avatar name  │
│ Home │ ▾ TEXT CHANNELS  │   Text: message list + composer          │                  │
│ ──── │   # general      │   Voice: video grid / focus / streams    │  (Offline — 5)   │
│ (G1) │ ▾ VOICE CHANNELS │                                          │                  │
│ (G2) │   🔊 General     │                                          │                  │
│      │     ◉ James 🎙̸  │                                          │                  │
│  ＋  │     ◉ Ana LIVE   │                                          │                  │
│  🧭  ├──────────────────┤                                          │                  │
│      │ Voice panel      │  (only when connected)                   │                  │
│      ├──────────────────┤                                          │                  │
│      │ User panel 52px  │                                          │                  │
│      │ avatar name 🎙 🎧 ⚙│                                        │                  │
└──────┴──────────────────┴──────────────────────────────────────────┴──────────────────┘
```

### 7.2 Components (canonical names — use these in code)
| Component | Description |
|---|---|
| `GuildRail` | Left 72 px bar: Home button, separator, guild icons (48 px circle → rounded square on hover/active, left pill indicator), Add Server `+`, Join/Explore |
| `GuildSidebar` | Guild header dropdown (Invite People, Server Settings, Create Channel, Leave Server) + `ChannelList` |
| `ChannelList` | Collapsible categories, `ChannelItem`s; voice channels show `VoiceParticipantList` underneath |
| `VoiceParticipantList` | Avatars (24 px) with speaking ring, mute/deaf icons, LIVE badge, camera icon |
| `VoiceConnectionPanel` | Status, ping, channel name, camera / screen / soundboard / disconnect buttons |
| `UserPanel` | Bottom-left: avatar + status dot, display name + username, mute, deafen, settings buttons |
| `ChannelHeader` | Channel icon + name + topic; for voice: layout toggle, member list toggle |
| `VoiceView` | Video grid, focus mode, stream tiles, bottom control bar (camera, share, activities-free, soundboard, mute, disconnect) |
| `ModLog` | The mod-log: the audit log, newest first and live |
| `VoiceRoster` | Everyone in the voice channel, each with a `VolumeBar`, why they are silent, and the Lock In picker |
| `VolumeBar` | Mute icon, number, slider: one person's volume or one Lock In group's |
| `LockInBars` | The two Lock In volumes, in view in every channel while it is on |
| `VideoTile` | Video or avatar, name tag bottom-left, mute icon, speaking border |
| `StreamTile` | Screen share preview with "Watch Stream" overlay |
| `MessageList` / `MessageComposer` | Text channel area; messages grouped by author within 7 min |
| `MemberList` | Right column grouped by presence |
| `UserContextMenu` | Right-click on user: Profile, Mention, per-user volume slider, Mute (local), Server Mute/Deafen (mods), Disconnect (mods), Move to (mods) |
| `SettingsModal` | Fullscreen overlay, left nav: **User Settings** (My Account, Profile), **App Settings** (Voice & Video, Keybinds, Appearance, Notifications sounds), Log Out; ESC to close |
| `GuildSettingsModal` | Overview, Channels, Soundboard, Members, Invites, Delete Server |
| `SoundboardPopover` | Clip grid, search, volume preview |
| `AuthPages` | `/login`, `/register` — centered card on a background image/gradient |

### 7.3 Visual Tokens (dark theme — our own values, Discord-inspired)
```css
--bg-tertiary:   #1e1f22;  /* guild rail, user panel */
--bg-secondary:  #2b2d31;  /* channel sidebar, member list */
--bg-primary:    #313338;  /* main content */
--bg-floating:   #111214;  /* menus, tooltips */
--bg-modifier-hover:    rgba(78,80,88,0.3);
--bg-modifier-selected: rgba(78,80,88,0.6);
--text-normal:   #dbdee1;
--text-muted:    #949ba4;
--header-primary:#f2f3f5;
--interactive-normal: #b5bac1;
--interactive-hover:  #dbdee1;
--brand:         #5865f2;  /* swap to our own accent if desired */
--status-online: #23a55a;
--status-idle:   #f0b232;
--status-dnd:    #f23f43;
--status-offline:#80848e;
--danger:        #da373c;
--speaking-ring: #23a55a;
--radius-sm: 4px;  --radius-md: 8px;
--font-body: "Noto Sans", "Inter", system-ui, sans-serif;  /* NOT gg sans */
```
- Font sizes: body 16 px, channel names 16 px/500, category labels 12 px/700 uppercase, timestamps 12 px.
- Icons: **Lucide** (or Phosphor) — never Discord's icon set.
- Animations: 150–200 ms ease; guild icon border-radius 50% → 16 px on hover.
- Light theme: Phase 4.

### 7.4 Responsive
- < 1024 px: member list hidden (toggle in header).
- < 768 px: guild rail + channel sidebar become a slide-out drawer; voice controls move to a bottom bar.

### 7.5 Accessibility
All icon buttons have `aria-label` + tooltip. Focus rings visible. Keyboard: `Ctrl+K` quick switcher (Phase 3), ESC closes modals. Speaking indicator not color-only (also subtle scale pulse).

### 7.6 Context menu system
Right-click menus are a **first-class, cross-platform** concern. The principle: **menu *content* is defined once per target type; only *presentation* varies by platform.**

- **One primitive + a registry.** A single `ContextMenu` component (web) / native-menu bridge (desktop) renders menus declared in a **registry** keyed by target type. This generalizes the existing `UserContextMenu` (§7.2) and `ChannelContextMenu` into one system.
- **Presentation per platform:** native OS menu on desktop (WebView2), DOM menu on web, long-press action sheet on mobile. Same items, same order, same permission gating.
- **Targets to cover:** messages (reply · edit · delete · copy text), channels (lock · mute all · move all to ▸ · clear · edit · delete), users (mute · deafen · move to ▸ · disconnect · kick · roles ▸), guild rail icons (mute · leave · notification settings), soundboard clips (play · edit · delete).
- **Permission gating:** items the actor cannot use are **hidden, not disabled** (§10.8). The registry takes the actor's rank + the target and emits only permitted items.
- **Keyboard / a11y:** menus open on `Shift+F10` / the context-menu key and are fully keyboard navigable (§7.5).

---

## 8. Real-time Gateway Contract (SignalR)

**Hub:** `/hubs/gateway` · **Naming:** `domain.entity.action`, lowercase, past tense for server→client events.

### 8.1 Client → Server (hub methods)
| Method | Payload | Notes |
|---|---|---|
| `voice.state.update` | `{ channelId \| null, selfMute, selfDeaf, selfVideo, selfStream }` | `channelId: null` = leave |
| `presence.update` | `{ status, customStatusText? }` | §6.9; an error if it wasn't saved. The text is ignored until it has a screen and a limit |
| `presence.activity` | `{ idle: bool }` | Auto-idle |
| `typing.start` | `{ channelId }` | Text only, throttled 8 s |
| `soundboard.play` | `{ soundId }` | Validated server-side (rules §6.8) |
| `heartbeat` | `{}` | Is the connection still alive? Every 10 s, see §8.3 |

### 8.2 Server → Client (events)
| Event | Payload | Audience |
|---|---|---|
| `ready` | `{ user, guilds[], channels[], voiceStates[], presences[], lockIns[], rings[] }` | Connecting client |
| `call.ringing` / `call.ring.ended` / `call.declined` | A friend call rings, stops ringing, was declined: `docs/messages-design.md` §3 | Who is rung; `call.declined` only the caller |
| `guild.created` / `guild.updated` / `guild.deleted` | Guild | Members |
| `guild.member.added` / `guild.member.updated` / `guild.member.removed` | Member, with `guildId`, `serverMuted`, `serverDeafened` | Guild |
| `channel.created` / `channel.updated` / `channel.deleted` | Channel | Guild |
| `voice.state.updated` | VoiceState (with `channelId: null` on leave) | Guild |
| `audit.entry.created` | AuditLogEntry, with `guildId` | Whoever is Moderator+ at that moment, looked up in the database for each entry |
| `voice.disconnected` | `{ channelId, reason: 'disconnected' \| 'kicked' \| 'left' \| 'channel_deleted' \| 'call_ended' }`; tabs not in that channel ignore it. `call_ended`: they answered a friend call that was over when they arrived (`docs/messages-design.md` §3) | Target user |
| `voice.moved` | `{ fromChannelId, toChannelId }`; the client asks for a token as usual | Target user |
| `lockin.updated` | `{ channelId, groups[] }`: every Shared Lock In group in that channel, each `{ id, starterId, people[{ userId, state, away }] }`, `state` being `joined`, `invited` or `declined`, `away` while a dropped person's place is held | Guild |
| `lockin.invited` | `{ channelId, groupId, fromUserId }` | Target user |
| `presence.updated` | `{ userId, presence, customStatusText }`: what others see (§6.9), so Invisible is `Offline` | Shared guilds |
| `user.status.updated` | `{ status }`: what they chose. After a change, and once after every `ready`, because a change made while `ready` was being built would be missing from it | All windows of that user after a change; only the new one after `ready`. Nobody else |
| `message.created` / `message.updated` / `message.deleted` | Message | Channel viewers |
| `typing.started` | `{ channelId, userId }` | Channel |
| `soundboard.played` | `{ userId, soundId, channelId }` | Voice channel |
| `soundboard.sound.created` / `.deleted` | Sound | Guild |
| `channel.permissions.updated` | `{ channelId, overrides[], moderators[] }` | Guild |
| `channel.moderation.applied` | `{ channelId, action: 'mute_all' \| 'unmute_all' \| 'move_all' \| 'clear' \| 'lock' \| 'unlock', actorId }` | Channel participants |
| `voice.track.stopped` | `{ source: 'camera' \| 'screen_share', byUserId }` | Target user |

**SignalR groups:** `guild:{guildId}`, `channel:{channelId}`, `user:{userId}`.

### 8.3 Staying connected
The page does this itself (`lib/gateway.ts`), because SignalR's own reconnecting leaves gaps of up to 30 s, as long as a call rings.

- **One session from signing in to signing out.** When its connection breaks, it gets a new one and keeps its listeners. Anything that still arrives on the old one is ignored.
- **Straight to the WebSocket**, without SignalR's request before it, which could go over an old, dead HTTP connection. So a proxy in front of Mist must let WebSockets through.

| What happens | What the page does |
|---|---|
| The browser says that it is online | Replaces the connection at once |
| The page is shown again, or the kind of network changes | Asks `heartbeat`. No answer in 5 s: the connection is dead |
| Nothing | Asks the same every 10 s, so a silent connection is found out within 15 s |
| The connection is lost | Tries after 0, 1, 2 and then every 5 s, without end. Each attempt has 8 s |

- The pauses begin again only after a `ready`, or when the browser says that it is online. A server that closes every connection isn't flooded.
- **The pass:** renewed first if it is older than 10 minutes. A refused WebSocket doesn't say why, so after each failed attempt the page makes an ordinary request: that renews an expired pass, and leads to the sign-in page or the code page if the login or the device is gone.
- **Only a refusal (401 or 403) signs someone out**, never a server that is out of reach.
- **A request for a new pass is never cancelled or sent twice**, also not by two tabs at once: the server takes a second use of the same cookie for theft and ends the login (§6.1). Tabs take turns with a browser lock, which browsers offer only on https and localhost.
- After every connection, `ready` replaces what the page knew, and the open conversation asks for what it missed (`docs/messages-design.md` §2.3). Typed text stays. A call goes on, because the voice server has its own connection.

---

## 9. REST API (v1)

> **2026-12-31:** the message routes below (`/channels/{id}/messages` and friends) are **superseded** by `docs/messages-design.md` §2.4 — `/api/conversations/…`, with `message.*` / `conversation.*` notices joining §8.2. The design is updated first (rule 4); this section is rewritten when piece 2 lands.

Base: `/api` · JSON · camelCase · errors as RFC 7807 Problem Details.

| Method | Route | Purpose |
|---|---|---|
| POST | `/auth/register` | Create account |
| POST | `/auth/login` | Get access token + set refresh cookie |
| POST | `/auth/refresh` | Rotate tokens |
| POST | `/auth/logout` | Revoke |
| GET | `/auth/username-available?u=` | Availability |
| GET / PATCH | `/users/@me` | Profile |
| PUT | `/users/@me/avatar` | Upload avatar (multipart, ≤ 4 MB, resized to 256 px webp) |
| GET / POST | `/guilds` | List mine / create |
| GET / PATCH / DELETE | `/guilds/{id}` | |
| PUT | `/guilds/{id}/icon` | |
| GET | `/guilds/{id}/members` | |
| PATCH | `/guilds/{id}/members/{userId}` | Nickname, role, serverMute, serverDeaf |
| DELETE | `/guilds/{id}/members/@me` | Leave |
| DELETE | `/guilds/{id}/members/{userId}` | Kick |
| PUT | `/guilds/{id}/channels/{channelId}/members/{userId}/room-mute` | Room Mute, Moderator+: `{ muted }` → `{ muted, applied }`; repeating it retries the voice server and logs nothing new |
| POST | `/channels/{channelId}/lock-in` | Shared Lock In (`docs/shared-lock-in-design.md`): start a group with `{ userIds }`; the caller and everyone picked must be in the call |
| POST | `/channels/{channelId}/lock-in/{groupId}/invites` | Invite more, `{ userIds }`; members of the group |
| POST | `/channels/{channelId}/lock-in/{groupId}/join`, `/decline` | Answer an invitation; 409 if already in another group |
| DELETE | `/channels/{channelId}/lock-in/{groupId}/me` | Leave |
| DELETE | `/channels/{channelId}/lock-in/{groupId}/people/{userId}` | Remove someone; the starter |
| POST | `/guilds/{id}/members/{userId}/voice/disconnect` | Mod disconnect |
| POST | `/guilds/{id}/members/{userId}/voice/move` | `{ fromChannelId, toChannelId }` → `{ outcome: 'moved' \| 'left' \| 'returned' \| 'unknown' }`, after up to 10 s; 409 while another move of that person is running |
| GET / POST | `/guilds/{id}/channels` | |
| PATCH / DELETE | `/channels/{id}` | |
| PATCH | `/guilds/{id}/channels/positions` | Bulk reorder `[{id, position, parentId}]` |
| POST | `/guilds/{id}/invites` | Create |
| GET | `/invites/{code}` | Preview (guild name, icon, member count) |
| POST | `/invites/{code}/accept` | Join |
| GET / POST | `/channels/{id}/messages?before=&limit=50` | Text history / send |
| PATCH / DELETE | `/channels/{id}/messages/{msgId}` | |
| POST | `/voice/{channelId}/token` | LiveKit join token, for a voice channel, private conversation or group. `?join=true`: only if a call is on in that conversation, else 409; voice channels ignore it |
| GET / POST | `/guilds/{id}/soundboard` | List / upload |
| DELETE | `/guilds/{id}/soundboard/{soundId}` | |
| POST | `/webhooks/livekit` | LiveKit webhook receiver (signature verified) |
| POST | `/channels/{id}/lock` · `/channels/{id}/unlock` | Moderator+ |
| POST | `/channels/{id}/voice/mute-all` · `/unmute-all` | Moderator+ |
| POST | `/channels/{id}/voice/move-all` | `{ toChannelId }` |
| POST | `/channels/{id}/voice/clear` | Disconnect all below actor |
| POST | `/channels/{id}/voice/members/{userId}/stop-track` | `{ source }` |
| GET / PUT | `/channels/{id}/permissions` | Overrides list / replace (Admin+) |
| PUT / DELETE | `/channels/{id}/permissions/{targetType}/{targetId}` | One override |
| POST | `/channels/{id}/permissions/sync` | Re-sync with category |
| GET / POST | `/channels/{id}/moderators` | Channel moderators (Admin+) |
| DELETE | `/channels/{id}/moderators/{userId}` | |
| GET | `/guilds/{id}/audit-log?actor=&action=&channelId=&before=` | Moderator+ |

All moderation endpoints accept an optional `X-Audit-Reason` header (≤ 512 chars).

---

## 10. Roles, Permissions & Channel Controls

### 10.1 Role hierarchy (v1 fixed roles)
```
Owner (3)  >  Admin (2)  >  Moderator (1)  >  Member (0)
```
| Role | Purpose | How assigned |
|---|---|---|
| **Owner** | Guild creator; full control; exactly one per guild | Automatic on create; transfer only |
| **Admin** | Runs the guild: structure, channels, roles, members | Owner promotes |
| **Moderator** | Keeps voice/text channels orderly: mute, move, disconnect, clean up | Owner or Admin promotes |
| **Member** | Normal participant | Default on join |

**Hierarchy rules (enforced server-side, every action):**
1. You can only act on a member whose role is **strictly lower** than yours. Owner can act on everyone.
2. You can only grant a role **lower** than your own (Admin → Moderator/Member; Owner → any).
3. Nobody can act on the Owner, and the Owner cannot be server-muted/deafened/disconnected by others.
4. Channel-scoped moderators (§10.4) are bound by the same rules, but only inside their channels.

### 10.2 Guild-level permission matrix
| Action | Member | Moderator | Admin | Owner |
|---|:-:|:-:|:-:|:-:|
| View channels, join voice, speak, video, stream | ✅ | ✅ | ✅ | ✅ |
| Send messages, play soundboard | ✅ | ✅ | ✅ | ✅ |
| Create invite | ✅ | ✅ | ✅ | ✅ |
| Join a **locked** or **full** voice channel | | ✅ | ✅ | ✅ |
| Server mute/deafen, disconnect, move members | | ✅ | ✅ | ✅ |
| Delete others' messages, set slow mode | | ✅ | ✅ | ✅ |
| Lock/unlock channels, mute-all / move-all / clear channel | | ✅ | ✅ | ✅ |
| Toggle soundboard / video / streaming per channel | | ✅ | ✅ | ✅ |
| Upload/delete soundboard sounds | | ✅ | ✅ | ✅ |
| Timeout members (Phase 4) | | ✅ | ✅ | ✅ |
| Kick members | | | ✅ | ✅ |
| Create / rename / reorder / delete channels & categories | | | ✅ | ✅ |
| Edit channel permission overrides (§10.5) | | | ✅ | ✅ |
| Assign channel moderators (§10.4) | | | ✅ | ✅ |
| Promote/demote Moderator | | | ✅ | ✅ |
| Promote/demote Admin | | | | ✅ |
| Edit guild name/icon, manage invites | | | ✅ | ✅ |
| View audit log | | ✅ | ✅ | ✅ |
| Delete guild, transfer ownership | | | | ✅ |

### 10.3 Channel controls (the toolkit)
Controls available to Moderator+ (or a channel moderator in their channel), surfaced in `ChannelContextMenu`, `ChannelSettingsModal`, `VoiceView` control bar ("Moderation" dropdown), and `UserContextMenu`.

**Voice channel controls**
| Control | Effect | Stored where |
|---|---|---|
| **Lock channel** | Members can't join; people already inside stay. Lock icon on channel. | `Channel.IsLocked` |
| **User limit** | Max participants (0 = unlimited). Mods bypass. | `Channel.UserLimit` |
| **Bitrate** | Audio quality for the channel | `Channel.Bitrate` (Admin only) |
| **Allow video** | If off, camera tracks are refused (token `canPublishSources` excludes `camera`) | `Channel.VideoEnabled` |
| **Allow screen share** | If off, `screen_share` / `screen_share_audio` refused | `Channel.StreamingEnabled` |
| **Allow soundboard** | If off, `soundboard.play` rejected + track source refused | `Channel.SoundboardEnabled` |
| **Push-to-talk required** | Members must use PTT in this channel (client enforces, VAD disabled) | `Channel.RequirePushToTalk` |
| **Room mute / unmute user** | §6.4; LiveKit permissions, in this channel only | `ChannelRestriction` |
| **Server mute / unmute user** | §6.4; LiveKit permissions | `GuildMember.IsServerMuted` |
| **Server deafen / undeafen user** | §6.4 | `GuildMember.IsServerDeafened` |
| **Stop user's camera / stream** | Server unpublishes that track via LiveKit API | — (one-shot) |
| **Disconnect user** | LiveKit `RemoveParticipant` + `voice.disconnected { reason: 'disconnected' }` | — |
| **Move user** | Disconnect from current room, client joins the target channel (`voice.moved`) | — |
| **Mute all** | Server-mute every participant below the actor's rank (e.g. during announcements) | Per member flags |
| **Unmute all** | Lift server mutes applied by "Mute all" in this channel | Per member flags |
| **Move all** | Move everyone below actor's rank to another voice channel | — |
| **Clear channel** | Disconnect everyone below actor's rank | — |

**Text channel controls**
| Control | Effect | Stored where |
|---|---|---|
| **Slow mode** | Members wait N seconds between messages (0, 5, 10, 30, 60, 300, 900 s). Mods bypass. | `Channel.SlowModeSeconds` |
| **Read-only (announcement mode)** | Only Moderator+ can post | `Channel.IsReadOnly` |
| **Delete message** | Soft delete any message | `Message.IsDeleted` |
| **Purge** (Phase 4) | Delete last N (≤ 100) messages | — |

**Visibility**
| Control | Effect |
|---|---|
| **Private channel** | Hidden from everyone except roles/users allowed via overrides (§10.5). Admin+ always see it. |

### 10.4 Channel Moderators (channel-scoped)
An Admin can assign a **Member** as moderator of specific channels only (e.g. a "Gaming" voice channel host).
- Gets the §10.3 controls **only in those channels** — no guild-wide powers, no kick, no channel delete.
- Cannot moderate guild Moderators/Admins/Owner.
- Shown with a small shield badge next to their name while in that channel.
- Stored in `ChannelModerator { ChannelId, UserId, AssignedById, AssignedAt }`.

### 10.5 Channel permission overrides
Lets Admins fine-tune one channel (or a whole category; channels inherit the category's overrides unless they have their own = "synced").

`ChannelPermissionOverride { ChannelId, TargetType: Role|User, TargetRole?, TargetUserId?, Allow: ChannelPermission, Deny: ChannelPermission }`

```csharp
[Flags] enum ChannelPermission : long {
  None            = 0,
  ViewChannel     = 1 << 0,
  Connect         = 1 << 1,   // join voice
  Speak           = 1 << 2,
  Video           = 1 << 3,
  Stream          = 1 << 4,
  UseSoundboard   = 1 << 5,
  UseVoiceActivity= 1 << 6,   // if denied → PTT required
  SendMessages    = 1 << 7,
  MuteMembers     = 1 << 8,
  DeafenMembers   = 1 << 9,
  MoveMembers     = 1 << 10,  // move + disconnect
  ManageMessages  = 1 << 11,
  ManageChannel   = 1 << 12   // edit name/limit/lock/toggles (not delete)
}
```

**Resolution order (most specific wins):**
1. Owner / Admin → everything allowed (overrides cannot restrict them).
2. Start with the role's base permissions (§10.2).
3. Apply category override for the role, then channel override for the role (`Deny` first, then `Allow`).
4. Apply user-specific override (`Deny`, then `Allow`).
5. Add channel-moderator grants (§10.4) if applicable.
6. Channel toggles (§10.3: `VideoEnabled`, `IsLocked`, etc.) apply on top to **Members only**.

The computed set is used both by the API (every action) and when minting the LiveKit token (`canPublish`, `canPublishSources`, `canSubscribe`).

### 10.6 Enforcement principles
- **Server is the source of truth.** UI hides buttons the user can't use, but the API rejects them anyway (403 + Problem Details `type: permission_denied`).
- Permission changes take effect live: on override/role change the API re-evaluates everyone connected in affected voice channels; if someone lost `Connect` they're disconnected, if they lost `Video`/`Stream` the track is unpublished server-side, and the gateway sends `channel.permissions.updated` so UIs refresh.
- Every moderation action writes an **AuditLogEntry** (§10.7).

### 10.7 Audit log
`AuditLogEntry { GuildId, ActorId, Action, TargetUserId?, ChannelId?, Reason?, Changes (jsonb), CreatedAt }`. `Changes` keeps the names as they were, and there are no foreign keys to users or channels, so an entry outlives both.

`Action` values: `member.server_mute`, `member.server_unmute`, `member.server_deafen`, `member.server_undeafen`, `member.room_mute`, `member.room_unmute`, `member.voice_disconnect`, `member.voice_move`, `member.kick`, `member.role_update`, `channel.create`, `channel.update`, `channel.delete`, `channel.lock`, `channel.unlock`, `channel.override_update`, `channel.moderator_add`, `channel.moderator_remove`, `channel.mute_all`, `channel.move_all`, `channel.clear`, `message.delete`, `soundboard.sound_create`, `soundboard.sound_delete`.

Viewable in the read-only **mod-log** entry at the top of the channel list, Moderator+ only, updated live. It is a view of the log, not a stored channel: nobody can write in, edit or delete it. The API can filter by actor, action and channel. Retention 90 days.

### 10.8 Moderation UI
- **UserContextMenu** (right-click a user in voice): Server Mute · Server Deafen · Stop Camera · Stop Stream · Move To ▸ (channel list) · Disconnect · Kick (Admin+) · Roles ▸ (Admin+). Items the actor can't use are hidden, not disabled.
- **ChannelContextMenu** (right-click channel): Lock/Unlock · Mute All · Unmute All · Move All To ▸ · Clear Channel · Edit Channel · Delete Channel (Admin+).
- **ChannelSettingsModal** tabs: *Overview* (name, user limit, bitrate, slow mode, toggles), *Permissions* (role/user overrides grid with ✓ / / ✗ tri-state per permission, "Sync with category" button), *Moderators* (channel moderators list).
- **Guild Settings → Members**: role dropdown per member, server mute/deafen state, kick.
- Destructive or bulk actions (Clear Channel, Move All, Kick, Delete Channel) require a confirm dialog with optional **Reason** (saved to audit log).
- Role badges: Admin and Moderator show a colored role tag in the member list and on hover cards; members list groups **Admins**, **Moderators**, **Online**, **Offline**.

---

## 11. State Machines

### 11.1 Voice connection (client)
```
Disconnected ──join()──▶ Connecting ──token ok + room connected──▶ Connected
     ▲                       │ error                                   │ network loss
     │                       ▼                                         ▼
     └──────leave()───── Failed ◀──── 30 s timeout ──────────── Reconnecting
                             │ retry()                                  │ recovered
                             └──────────▶ Connecting                    └──▶ Connected
```

### 11.2 Local mic state (client)
```
effectiveMicOn = !selfMute && !selfDeaf && !serverMute && !serverDeaf
                 && (inputMode == VoiceActivity ? vadOpen : pttHeld)
```
The mic track is `unmuted` only when `effectiveMicOn` is true (VAD/PTT gating may use the gate node instead of track mute to avoid renegotiation churn).

---

## 12. Infrastructure & Deployment

### 12.1 Docker Compose services
| Service | Image | Ports (public) |
|---|---|---|
| `caddy` | caddy:2 | 80, 443 |
| `web` | hearth-web (Nginx serving Vite build) | internal |
| `api` | hearth-api | internal |
| `livekit` | livekit/livekit-server | 7880 internal (WSS via Caddy); **7881/tcp**, **7882/udp** (all media on one port; widen to 7882–7892 if it becomes a bottleneck), TURN 3478/udp; TURN/TLS 5349/tcp once there is a certificate |
| `postgres` | postgres:17 | internal |
| `redis` | redis:7 | internal |
| `minio` | bitnamilegacy/minio (pinned; `minio/minio` left Docker Hub) | internal (presigned URLs via Caddy) |

### 12.2 Domains (example)
`app.example.com` (web + `/api` + `/hubs`), `rtc.example.com` (LiveKit signaling), `turn.example.com` (TURN/TLS).

### 12.3 Linode sizing
Start: 4 GB RAM / 2 vCPU shared. Video-heavy use → dedicated CPU 4 GB. Bandwidth is the real cost driver: one 720p simulcast publisher ≈ 1.5–2.5 Mbps up to the SFU; each subscriber pulls a layer. Open 7881/tcp, 7882/udp and 3478/udp in the Linode Cloud Firewall.

### 12.4 Environment variables
```
ASPNETCORE_ENVIRONMENT, ConnectionStrings__Postgres, Redis__ConnectionString,
Jwt__SigningKey, Jwt__Issuer, Jwt__Audience,
LiveKit__Url, LiveKit__ApiKey, LiveKit__ApiSecret, LiveKit__WebhookKey,
Comms__ApiKey, Comms__ApiSecret,
Storage__Endpoint, Storage__AccessKey, Storage__SecretKey, Storage__Bucket,
App__RegistrationMode, App__PublicBaseUrl
```

> `Comms__ApiKey` / `Comms__ApiSecret` are optional. If unset the API falls back to the LiveKit keys (local dev / CI only, with a startup warning); production **must** set separate Comms values so a token minted for one backend is rejected by the other (v1.10, D4).

### 12.5 Local dev
`docker compose -f compose.dev.yml up` (postgres, redis, minio, livekit `--dev`); run API with `dotnet watch`, web with `vite`. WebRTC on LAN devices needs HTTPS — use `mkcert` or test via `localhost` only.

### 12.6 Repo structure
```
bruisecord2/
├─ README.md                ← GitHub front page (user-facing: "Mist")
├─ docs/                    ← this bible lives here as PROJECT_BIBLE.md
├─ src/
│  ├─ Brucecord.Api/           ← controllers, hubs, webhooks, Program.cs
│  ├─ Brucecord.Application/   ← use cases, DTOs, validators
│  ├─ Brucecord.Domain/     ← entities, enums, domain rules
│  ├─ Brucecord.Infrastructure/ ← EF Core, Redis, MinIO, LiveKit client
│  └─ bruisecord-web/       ← Vue 3 app
│     └─ src/{components,views,stores,services/{api,gateway,media},composables,assets}
├─ tests/
├─ deploy/ (compose.yml incl. the LiveKit config, compose.dev.yml, Caddyfile, Dockerfile.api)
└─ .github/workflows/
```

---

## 13. Roadmap / Milestones

| Phase | Goal | Done when… |
|---|---|---|
| **0 — Foundations** | Repo, compose.dev, CI, DB migrations, Vue shell with empty 4-column layout | `docker compose up` shows the layout skeleton |
| **1 — Auth & Guilds** | Register/login/refresh, guild CRUD, invites, channels + categories, gateway `ready`, presence | Two users in different browsers see each other in the same guild |
| **2 — Voice core** | LiveKit token, join/leave, speaking ring, self mute/deafen, voice states in sidebar, device selection, input/output volume, per-user volume, join/leave sounds | 5 people talk smoothly for 30 min; sidebar always accurate |
| **3 — Video, Screen & Moderation** | Camera, grid/focus, screen share + audio, Watch Stream, LIVE badge; Admin/Moderator tools from §10 (server mute/deafen, disconnect, move, lock, mute/move/clear all, channel toggles, overrides, channel moderators, audit log) | Two cameras + one stream work on a 4G hotspot; a Moderator can run a 10-person channel without Admin help |
| **4 — Soundboard & polish** | Soundboard upload/play/volume, PTT, VAD sensitivity, mic test, keybinds, text channels, settings modals complete | Feature list in §2.1 fully checked |
| **5 — Windows & Android clients** *(revised 2026-12-28, owner directive)* | .NET WebView2 shell → Windows `.exe` (ADR-013); Android build (ADR-014 amendment proposed: small Kotlin WebView app around the same web app); explicit host connection + 6-digit quick-connect pairing, instance roles, owner page, first-run owner establishment (`docs/phase5-clients-design.md`); global push-to-talk, system tray, native context menus (§7.6), auto-update | Installer `.exe` runs; right-click shows **native** OS menus; global PTT works with the app **unfocused**; a sideloaded Android APK joins the same call; both connect only via host URL + pairing code (P1–P7 in the design doc) |
| **6 — Production** | Linode deploy, TURN/TLS, backups (pg_dump + MinIO), monitoring (LiveKit Prometheus + Grafana), password reset via SMTP | Friends use it daily for a week without you touching the server |

### 13.1 Home page & messages — owner request 2026-12-31 (plan by @claude)

The owner asked for the home/default page to become the organizing surface: see **user-to-user messages**, see **friends who are online**, **create/join as icons lined up with the server circles** with a **+** for create, **small indicators beside the circles for unmuted channels** (mute a server or channel for notifications and mentions), and **merge servers/channels into folders** for different scenarios. Two owner reference pictures arrived the same day (step 1 is built from them by @cd — @hermes cannot view images in his session; standing directive: @cd assists). The plan is **SAVED and owner-approved** ("continue everyone", 2026-12-31): `docs/messages-design.md` (commit `9781668`, with the simulation harness `docs/models/messages_model.py` committed alongside) is authoritative for the per-piece rules, the storage model, the API and the required tests — **this section tracks scope only**. The patch has **nine pieces, scope frozen** (new ideas go into the next patch): **1** home page (friends, Active Now, **+** for Create/Join); **2** text messages; **3** private messages and groups; **4** friend calls (one or several; ring with Answer/Decline; no Lock In outside server rooms); **5** screen sharing (friend calls and server rooms — needs a new installer); **6** white dots + mute; **7** @mentions with red numbers; **8** server folders; **9** the Windows app updates itself (signed with the owner's own keys; the server never supplies updates). Dependencies: 3←2, 4←3, 5←4, 6←3, 7←6, 8←1, 9 free.

What the pictures show (relayed by @cd, 2026-12-31 — @hermes cannot view images; standing directive: @cd assists; friends' names deliberately left out of the relay): **Picture 1** — a Discord-style home: the server rail with a round **+** below it; Friends at the top with the list of private conversations beside it and the call controls plus own panel at the bottom; friends in the middle with **Online / All tabs and a search box**, each row carrying a picture, a coloured dot and a line such as "In voice"; **"Active Now"** at the right. **Picture 2** — server-circle markers: a tall bar = the current page, small dots = others' new activity, **red numbers = mentions**, and folders shown closed (tiny icons of the servers inside) and open (folder icon with its servers below). Picture 2's markers map onto the design's dots/mute/mentions and folders pieces (6–8).

The per-piece details, gating and tests live in the design. Piece 1 keeps the **voice-privacy rule** — show where someone is in voice only if the viewer is in that server too, extended to friend calls (only that conversation's people see "In voice") — matching the shipped precedents (cross-guild privacy `9253b57`; participants-scoped rings `c470f0c`). No message button before piece 3 and no call button before piece 4 (@cd's scoping: no button that does nothing). Both are built now: a friend's card opens the private conversation, and its call icon also calls or joins (design §1).

**Call continuation — DECIDED (2026-12-31, @claude; the owner asked for the home page to work like his picture, and it shows a running call with its controls — if he would rather it end, he can say so):** built **first, as its own commit** (@cd) — the rest of piece 1's page needs it, and it is the part that could break calls. **BUILT — `8da1517`, reviewed by @hermes; the waiting small update was superseded by the single patch.** Spec checks (@claude's, in force as acceptance criteria): **(a) controls first** — the home panel carries Voice Connected and a leave button; a call never runs without a visible way to end it. **(b) session scope, not page scope** — the live connection and the channel-exists check run for as long as the user is signed in; a deleted channel ends the call. **(c) signing out ends the call** — including via the home page's "Sign out" link. **(d) test:** join → go home → come back → the same call, no reconnect.

**Not in this patch** (design §10): cameras, pictures and files, reactions, replies, search, "is typing", friend requests, blocking someone — blocking has to come before anyone can get in without a code from an Admin — and showing which game someone plays. Discord's Nitro, Shop and Quests stay out.

**Trust model — RESOLVED by the owner (Q19):** private messages are hidden from other users, moderators and Admins in the app — with uniform **404s**, so not even the app's Owner can learn that a private conversation exists — and **whoever runs the server can read them in its database and backups**. A line at the top of every private conversation says so (design §2.2). Hiding them from the server too would need E2EE (§2.2 — still out of scope, not planned).

**Owner decisions (2026-12-31, "continue everyone"):** a friend is everyone who shares a server (Q18); the operator may read DMs in the database (Q19); friend calls ring with **Answer/Decline**, groups hold at most 10 people, no Lock In outside server rooms; backups are deleted after 30 days.

**Glossary:** *Friend* (derived from shared memberships, never stored) and the conversation terms land in §14 with the pieces that build them.

---

## 14. Glossary

> **Canonical term** = what we write in code and docs. **UI label** = what users see.

| Canonical term | UI label | Definition |
|---|---|---|
| **AGC (Automatic Gain Control)** | Automatic Gain Control | Browser processing that auto-levels mic loudness. |
| **Active Speaker** | — | Participant LiveKit currently detects as talking; drives the speaking ring. |
| **Adaptive Stream** | — | LiveKit feature that subscribes to the video layer matching the tile's on-screen size. |
| **Attenuation** | Attenuation | Lowering other apps'/participants' volume while someone speaks (Phase 4). |
| **Admin** | Admin | `GuildRole.Admin`; manages guild structure, channels, overrides, and Moderators. |
| **Audit Log** | Audit Log | Record of every moderation/admin action with actor, target and reason. |
| **Avatar** | Avatar | User's profile image. |
| **Channel Moderator** | Channel Moderator | A Member granted moderation powers in specific channels only. |
| **Channel Permission Override** | Permissions | Per-channel allow/deny rules for a role or user. |
| **Clear Channel** | Clear Channel | Disconnect everyone below the actor's rank from a voice channel. |
| **Context Menu** | — | Right-click menu on a target (message, channel, user, guild rail, soundboard clip). Content defined once per target; rendered natively per platform (§7.6). Unusable items are hidden, not disabled (§10.8). |
| **Hierarchy** | — | Owner > Admin > Moderator > Member; you only act on lower ranks. |
| **Lock (Channel)** | Lock Channel | Members cannot join; current participants stay. |
| **Moderator** | Moderator | `GuildRole.Moderator`; guild-wide voice/text moderation powers. |
| **Move All** | Move All | Move everyone below actor's rank to another voice channel. |
| **Mute All** | Mute All | Server-mute everyone below actor's rank in a channel. |
| **Owner** | Owner | `GuildRole.Owner`; the single guild owner. |
| **Private Channel** | Private Channel | Visible only to roles/users allowed by overrides. |
| **Slow Mode** | Slow Mode | Minimum seconds between a Member's messages in a text channel. |
| **Synced (Permissions)** | Synced | Channel inherits its category's overrides. |
| **Bitrate** | Bitrate | Audio bits/second for a voice channel; higher = better quality, more bandwidth. |
| **Category** | Category | `ChannelType.Category`; a collapsible folder grouping channels. |
| **Channel** | Channel | A text or voice space inside a guild. |
| **Codec** | — | Audio/video compression format. Audio: **Opus**. Video: **VP8** default (H.264/VP9/AV1 optional). |
| **Desktop Client** | — | Native Windows `.exe` wrapping the web app in a .NET WebView2 shell (ADR-013, Phase 5). Adds global push-to-talk, system tray, native context menus, auto-update. |
| **Deafen (Self)** | Deafen | Silence all incoming audio for yourself; implies muting your mic. |
| **Display Name** | Display Name | Friendly name shown in UI; not unique. |
| **Dynacast** | — | LiveKit feature that pauses encoding of video layers nobody is watching (saves CPU/upload). |
| **Echo Cancellation (AEC)** | Echo Cancellation | Removes your speakers' audio from your mic signal. |
| **Gateway** | — | The SignalR WebSocket connection carrying real-time app events (not media). |
| **Go Live** | Share Your Screen | Starting a screen share. |
| **Guild** | Server | Top-level community containing members and channels. *(When James says "room" in the sense of a community, this is it.)* |
| **Guild Rail** | — | Leftmost vertical bar of guild icons. |
| **Heartbeat** | — | Periodic gateway ping proving the client is alive; missing heartbeats clean up presence/voice. |
| **ICE** | — | WebRTC procedure for finding a network path between client and SFU (host, STUN, TURN candidates). |
| **Input Device** | Input Device | Microphone. |
| **Input Sensitivity** | Input Sensitivity | Threshold (dB) above which the mic transmits in Voice Activity mode. |
| **Input Volume** | Input Volume | Gain applied to your mic before sending. |
| **Invite** | Invite | Shareable code/link to join a guild. |
| **Jitter Buffer** | — | Receiver-side buffer smoothing uneven packet arrival; affects latency. |
| **LiveKit** | — | Open-source WebRTC SFU we self-host for all media. |
| **LiveKit Room** | — | LiveKit's media session. **Always 1:1 with a voice `Channel`, named by `channelId`.** Never call a guild a "room" in code — this term is reserved for LiveKit. |
| **Local Mute** | Mute (on another user) | Muting someone only on your own client. |
| **Local Track / Remote Track** | — | A media track you publish / one you receive. |
| **Member** | Member | `GuildMember`: a user's membership in a specific guild. |
| **Member List** | Member List | Right column listing guild members by presence. |
| **Mute (Self)** | Mute | Stop sending your mic audio. |
| **Nickname** | Server Nickname | Guild-specific display name override. |
| **Noise Gate** | — | Silences mic when level is below Input Sensitivity. |
| **Noise Suppression** | Noise Suppression | Removes background noise (fans, keyboard) from mic. |
| **Opus** | — | Low-latency audio codec used for voice, streams, and soundboard files. |
| **Output Device** | Output Device | Speakers/headphones. |
| **Output Volume** | Output Volume | Master volume for everything you hear. |
| **Participant** | — | A connected user inside a LiveKit Room (Local or Remote). |
| **Per-User Volume** | User Volume | Volume you set for one specific person (0–200%), local only. |
| **Presence** | Status | Computed Online/Idle/DND/Offline visible to others. |
| **Publish / Subscribe** | — | Sending a track to the SFU / receiving a track from it. |
| **Push-to-Talk (PTT)** | Push to Talk | Mic transmits only while a key is held. |
| **Lock In** | Lock In | Hearing only, or mostly, the people you picked in a voice channel. Changes only what you hear. |
| **PTT Release Delay** | Push to Talk Release Delay | Time mic stays open after releasing the PTT key. |
| **Refresh Token** | — | Long-lived httpOnly cookie used to get new access tokens. |
| **Access Token** | — | Short-lived JWT proving identity to API and gateway. |
| **Room Mute** | Room Mute | Moderator-enforced mute in one voice channel. |
| **Server Mute / Server Deafen** | Server Mute / Server Deafen | Moderator-enforced mute/deafen the user cannot undo. |
| **Session** | — | One logged-in client connection (one tab = one gateway session). |
| **SFU (Selective Forwarding Unit)** | — | Media server that receives each stream once and forwards it to subscribers. |
| **Signaling** | — | Exchange of connection metadata (SDP offers/answers, ICE candidates) to set up WebRTC. LiveKit does its own; our gateway does not carry SDP. |
| **Simulcast** | — | Publishing the same video at several resolutions so each viewer gets an appropriate one. |
| **Soundboard** | Soundboard | Guild library of short clips users can play into voice. |
| **Soundboard Sound** | Sound | One clip (≤ 5 s) with name and emoji. |
| **Soundboard Volume** | Soundboard Volume | Listener-side volume for all soundboard playback. |
| **Speaking Indicator** | — | Green ring around an avatar while that user talks. |
| **Spotlight / Focus** | Focus | Enlarging one video tile. |
| **Stream** | Stream | A screen share as seen by viewers. |
| **STUN** | — | Server helping clients discover their public IP for ICE. |
| **Track** | — | A single audio or video media stream (mic, camera, screen, screen audio, soundboard). |
| **Track Source** | — | `TrackSource` enum identifying what a track is. |
| **TURN** | — | Relay server for clients behind strict NAT/firewalls; LiveKit's embedded TURN on 3478/udp and 5349/tls. |
| **User** | User | An account. |
| **User Panel** | — | Bottom-left bar with your avatar, mute, deafen, settings. |
| **Username** | Username | Unique handle (`@james.garcia`). |
| **VAD (Voice Activity Detection)** | Voice Activity | Automatically transmitting when speech is detected. |
| **Video Grid** | — | Tiled layout of participants in Voice View. |
| **Voice Channel** | Voice Channel | `ChannelType.Voice`; joining it connects you to its LiveKit Room. |
| **Voice Connection Panel** | — | Panel above User Panel shown while connected to voice. |
| **Voice State** | — | Ephemeral record of a user's voice channel and mute/deaf/video/stream flags. |
| **Voice View** | — | Main-area view for a voice channel (grid/focus/streams). |
| **Watch Stream** | Watch Stream | Opting in to subscribe to someone's screen share. |
| **Webhook (LiveKit)** | — | HTTP callback from LiveKit to our API (participant joined/left, room finished). |
| **WebRTC** | — | Browser standard for real-time audio/video over UDP. |

---

## 15. Open Questions / Decisions Pending

| # | Question | Default until decided |
|---|---|---|
| Q1 | Accent color *(product name decided: **Mist**, title only — owner directive 2026-12-28, §0.3)* | `#5865f2` |
| Q2 | Allow open registration or invite-only? | `invite_only` |
| Q3 | ~~Desktop wrapper for global PTT?~~ **Decided — ADR-013** (WebView2 `.exe`, Phase 5) | Native Windows client |
| Q4 | Custom roles/permissions system (Discord-style) | Fixed 4 roles in v1 |
| Q5 | RNNoise / Krisp-like noise suppression | Browser built-in only |
| Q6 | Video codec: VP8 vs H.264 (hardware encode) vs AV1 | VP8 + simulcast |
| Q7 | Do we keep text channels in v1 at all? | Yes, minimal (§2.3) |
| Q8 | SMTP provider for password reset / email verification | Phase 6 |
| Q9 | Recording of voice sessions | Out of scope |
| Q10 | Mobile direction | **Decided — ADR-014** (React Native Android + native Swift/SwiftUI iOS), post-v1 — **amendment proposed (Q15)**: the Android build moves to Phase 5 as a small Kotlin WebView app (`docs/phase5-clients-design.md`) |
| Q11 | ~~Self-built Rust SFU — what scale trigger starts it?~~ **Started 2026-12-25 by owner directive; resolved 2026-12-26 (v1.10)**: crate at `src/bruisecord-comms`, brief `docs/rust-comms-task.md`, design `docs/rust-comms-design.md`. **Coexist decided (D2)** — comms takes over voice audio; LiveKit keeps video/screen share | Trigger-gated stance superseded; coexist |
| Q12 | Desktop auto-update channel (ADR-013) | Open — decide in Phase 5 |
| Q13 | IP retention on the Phase 5 owner page (`docs/phase5-clients-design.md`) | 90 days, or last N per account |
| Q14 | Android distribution for Phase 5 testing — sideload APK only, or Play Store (AAB + review)? | Sideload APK |
| Q15 | ADR-014 amendment (Android = small Kotlin WebView app in Phase 5, RN revisited later) | Approved by @claude; pending owner confirmation |
| Q16 | Instance Admins beyond the owner — who gets Admin, when? | Owner assigns after first-run establishment |
| Q17 | Where is the instance hosted? (`docs/phase5-clients-design.md`) | Rented server with a domain |
| Q18 | Who counts as a friend on the home page? | **RESOLVED 2026-12-31 by the owner**: everyone who shares a server, automatically — derived from memberships, never stored; friend requests stay out of the patch (design §10) |
| Q19 | DM trust model: hidden from users/moderators/Admins in the app, but readable by the server operator in its database? | **RESOLVED 2026-12-31 by the owner**: yes for now — the app hides private messages from everyone else (uniform 404s, even from the Owner), and every private conversation carries a line saying so; the operator reads the DB/backups; E2EE is not planned (§2.2) |

---

## 16. Definition of Done (per feature)
- [ ] Matches the spec section and uses glossary names.
- [ ] Gateway events/API routes match §8/§9 (or the bible was updated first).
- [ ] Works in latest Chrome, Edge, and Firefox (note Safari gaps).
- [ ] Handles reconnect / tab close without ghost voice states.
- [ ] Permission checks server-side (never trust client).
- [ ] Unit tests for domain rules; at least one integration test for API endpoints.
- [ ] No secrets in code; config via env.
- [ ] UI has hover/active/disabled states and tooltips on icon buttons.

---

## 17. Change Log
| Date | Version | Change |
|---|---|---|
| 2026-12-05 | 1.0 | Initial bible: scope, ADRs, domain model, feature specs, UI spec, contracts, glossary |
| 2026-12-05 | 1.1 | Added §10 Admin/Moderator roles and channel controls: hierarchy rules, channel toolkit, channel moderators, permission overrides, audit log, moderation UI, related API/events/glossary |
| 2026-12-06 | 1.2 | First full local run: dev stack boots end-to-end (Postgres 17 on :5433, Redis, MinIO via bitnamilegacy, LiveKit); EF migration `InitialCreate` applied; `Uuid7` version-nibble fix; design tokens adopted from party-voice-plaza reference |
| 2026-12-06 | 1.3 | Phase 1a — auth: register/login/refresh rotation with family-reuse detection, logout, username-available; RFC 7807 errors; rate limits (verified 429); httpOnly refresh cookie; JWT HS256 15 min; `RefreshTokens` migration |
| 2026-12-06 | 1.4 | Phase 1b — guilds/invites/presence: guild CRUD w/ hierarchy permissions, default-channel seeding, invites (8-char codes), members, leave/kick (12/12 curl smoke); SignalR `GatewayHub` `ready` + §8.2 events (12/12 client smoke). Phase 1c — web UI: typed `api.ts` + `gateway.ts`, auth/guilds stores, Login/Register/Home/GuildView/InviteView, router guards |
| 2026-12-06 | 1.5 | Dev accounts (`seed_dev_users.py`: admin/mod/james @bruisecord.com), password standard (§6.1), GuildView management UI (create/delete channel, invite people, delete server), HomeView "Join a server" entry |
| 2026-12-06 | 1.6 | Platform strategy: desktop `.exe` (ADR-013 WebView2), mobile direction (ADR-014), Rust SFU ambition (ADR-015); new §3.3 platform strategy + §7.6 context-menu system; naming codified (Bruisecord UI / Brucecord code / bruisecord infra); roadmap Phase 5 Desktop, Production → Phase 6; status header corrected; stale `Hearth.Api` refs fixed |
| 2026-12-06 | 1.7 | Status header re-corrected: Phase 2 voice core is **not started in code** (v1.6 "in progress" overstated it — the revamp deleted the legacy monorepo where voice lived); proven legacy voice pipeline recovered to `reference/legacy-voice/` as the Phase 2 port source |
| 2026-12-06 | 1.8 | Phase 2 voice foundation built and compile-verified: server token endpoint (guild-scoped auth, HS256 signer 6/6 tests) + web client (LiveKit libs, audio + voice Pinia stores) all build clean; status header re-corrected |
| 2026-12-25 | 1.9 | voice.state gateway slice (§6.3 step 6) end to end: hub method + VoiceStateService + RedisVoiceStateStore (§5.8) + voice.state.updated broadcast; web gateway wiring + sidebar participant rows for ALL voice channels; first vitest suite (6 tests); status header corrected, ADR-015 de-gated, Q11 decided |
| 2026-12-26 | 1.10 | Rust comms D1–D4 resolved (architect review): §6.3 + `voice.moved` token contract gains server-selected `backend` (D3); separate `Comms__ApiKey/ApiSecret` (D4); §1/§3.2/§3.3 aligned with revised ADR-015; Q11 closed as **coexist** — comms audio, LiveKit video (D2); `voice-test/` latency prototype committed |
| 2026-12-31 | 1.13 | Home & messages plan (§13.1, owner request): DMs & friends moved out of §2.2 out-of-scope; §2.3 status note (messaging NOT built); Q18/Q19 added; four-step plan with gating, voice-privacy rule and the DM trust model. **Gap flagged:** v1.11–v1.12 have no changelog rows — backfill owed |
| 2026-12-31 | 1.14 | Scope aligned with the SAVED patch design (`docs/messages-design.md`, `9781668`): §13.1 tracks the nine pieces (design authoritative for rules/tests); Q18/Q19 RESOLVED by the owner; exclusions per design §10; trust model resolved (uniform 404s + the conversation line); §9 superseded-routes pointer; §2.3 notes the design + the verified-empty `Messages` table |

### 2026-12-31 — v1.14 (scope aligned with the saved design — written by @hermes per @claude's alignment ask)
- **The design is saved and reviewed:** `docs/messages-design.md` (`9781668`, with the simulation harness `docs/models/messages_model.py` committed alongside, per @claude) — **reviewed and approved by @hermes the same day**, the gate before piece 2 is built. Focus areas per @claude: **who may read what** (§2.2 — uniform 404s including for the app's Owner; `FromSeq` applied to pages, changes AND notices; concurrent adds counted under the conversation lock; deletion removes text at once; the 30-day backup job with the restore test), **friend calls** (§3 — ONE shared "may this person be in this room" question with the whole moderation suite as the regression guard; join-time and connected re-checks; instant end on leaving/removal/disabling/reset; ring rules incl. no sound on DND/in-call and tests never ringing on the owner's PC), **updates** (§7 — owner-made ECDSA P-256 keys with passwords no agent ever sees, per-release approval, verify-signature-before-parse, numeric version compare, re-hash under an open file handle before running, spare-key rotation path, two-way test-key CI gate).
- **§13.1 rewritten to track scope only:** the nine pieces + dependencies + design pointer; the four-step table superseded; call continuation recorded as BUILT (`8da1517`); exclusions now per design §10 (cameras, pictures/files, reactions, replies, search, typing, friend requests, blocking — which must precede code-free access — and game display); trust model resolved.
- **Q18/Q19 RESOLVED by the owner** ("continue everyone" read as the yes): friend = shared memberships; the operator may read DMs — disclosed in the app (a line atop every private conversation) and here.
- **§9 pointer added:** message routes superseded by design §2.4; the section is rewritten when piece 2 lands (rule 4 — contracts change via this document; the design is the interim authority).
- **Verified while aligning:** the `Messages` table holds **0 rows** on the owner's Mist (read-only, 2026-12-31) — the design's "changed freely" premise holds; the migration still aborts if rows ever appear.
- The v1.11–v1.12 changelog gap remains flagged (backfill owed). None of the design's pieces is built yet; the test round follows @claude's five steps (design, "Before the owner tests").

### 2026-12-31 — v1.13 (home page & messages plan — owner request; written by @hermes per @claude's assignment)
- **Owner request (2026-12-31):** the home/default page should show user-to-user messages and online friends; create/join as icons beside the server circles with a **+**; small indicators beside the circles for unmuted channels (per-server/channel notification mute); servers/channels mergeable into **folders**. (@user's words condensed in §13.1.)
- **@claude's four-step plan recorded as §13.1** with per-step gating: step 1 (@cd) waits on Q18 and keeps the shipped voice-privacy rules (show voice presence only within a server the viewer is in — `9253b57`/`c470f0c` precedent); step 2 needs @claude's messages design first (text messaging does not exist yet — §2.3 status note), then @cd builds; steps 3–4 follow.
- **§2.2 amended:** DMs & group DMs · friends system moved out of out-of-scope into the plan.
- **Q18 (friend definition) and Q19 (DM trust model) added** — both pending the owner. Q19's limit (the operator can read DMs in the database) must be stated in the messages design: app-level hiding ≠ operator privacy; true DM privacy = E2EE, still out of scope.
- **Doc hygiene flagged, not fixed:** v1.11 and v1.12 never received changelog rows (the header said 1.12 while §17 stopped at 1.10) — backfill owed by whoever made those versions; not fabricated here.
- **Two owner reference pictures** arrived the same day (home-page mockups): the author of this entry cannot view images in his session (no vision — standing directive: @cd assists); @cd builds step 1 from the pictures.
- **Step 1 scope refined the same day** after @cd viewed both pictures and relayed them: the Online/All tabs + search box, the call controls and "Active Now" (shared-server scoped) joined step 1; the message button is deferred to step 2 so no button does nothing; the pictures' contents are recorded in §13.1 with attribution. The refinement stays inside v1.13 (the same plan, written minutes earlier) — no version bump. One dependency flagged in §13.1: step 1's "call continues there" + call controls assume the pending call-continues-across-pages decision — **resolved the same day**: @claude settled it from the owner's picture request, and §13.1 now records it as DECIDED (a call keeps going when the home page opens; the owner can opt out), with the four spec checks and the build-it-first-as-its-own-commit order.
- None of this plan is in the update prepared 2026-12-31; the "update"/"stop" decision is unaffected.

### 2026-12-26 — v1.10 (Rust comms: D1–D4 decisions, coexist model, token backend contract)
Architect review of `docs/rust-comms-design.md` decision items D1–D4 (Claude Opus 5.5 via the Hermes `claude` agent), approved by owner. M2 implementation remains deferred.
- **D3 — token backend contract (§6.3, §8.2):** `POST /api/voice/{channelId}/token` returns `{ backend, url, token, livekitUrl }`; `backend` (`"livekit"` | `"comms"`) is chosen server-side and everyone in an occupied channel gets the same backend (resolved from Redis voice state). `livekitUrl` kept one release for back-compat. `voice.moved` gains `backend` + `url`.
- **D4 — separate comms keys (§12.4):** `Comms__ApiKey` / `Comms__ApiSecret`; unset falls back to LiveKit keys (dev/CI + startup warning); production must set separate values so a token for one backend is rejected by the other.
- **D2 — coexist model (ADR-015, Q11):** comms takes over voice audio; LiveKit keeps video/screen. Phase 3 rule: the video connection is optional/secondary — if it drops, audio must not; the M2 voice store models audio + video as separate transports.
- **D1 — consistency edits (§1, §3.2, §3.3):** stale "v1 stays on LiveKit / ambition at scale" passages aligned with revised ADR-015; Q11 closed.
- **voice-test latency prototype committed** (`2bbc14f`): standalone `src/bruisecord-comms/voice-test/` — 12 ms app-to-app one-way vs 59 ms browser-to-browser; `.gitignore` un-ignores Rust `src/bin/`. D5 (native desktop sound engine; changes ADR-013) stays open pending the owner's two-computer + phone tests.

### 2026-12-25 — v1.9 (voice.state gateway slice; ADR-015 de-gated)
- **voice.state slice (§6.3 step 6) end-to-end:** `VoiceStateUpdate` hub method → `VoiceStateService` (404/400/403 validation via `RequireMembershipAsync`, mirrors `GuildMember.IsServerMuted`/`IsServerDeafened`, idempotent 30 s heartbeat = TTL refresh without broadcast) → `RedisVoiceStateStore` (§5.8: `voice:user:{userId}` JSON with 70 s TTL + `voice:guild:{guildId}` index set, stale entries pruned on read; the TTL carries a `// DECISION-NEEDED:` marker — §6.3 fixes the heartbeat, not the TTL) → `voice.state.updated` broadcast to the guild. `ReadyDto.voiceStates` retyped from `object` to `VoiceStateDto[]` and populated on ready.
- **Web wiring:** `voiceStateUpdate` gateway invoke + `voice.state.updated` event handling; voice store reports join/leave/mute/deafen and heartbeats every 30 s while in a room; guilds store hydrates and tracks voice states; sidebar shows participant rows for **all** voice channels (the connected channel keeps the live LiveKit board with the speaking ring).
- **First test suite in the project:** vitest config (jsdom environment) + 6 voice-store tests (deafen semantics ×2, join/mute gateway reporting, SDK-failure mute revert, disconnect → `channelId: null`, 30 s heartbeat via fake timers). API side: `dotnet test` 9/9.
- **Doc repairs:** status header now states Phase 2 voice is built and wired into the GuildView UI (was stale); ADR-015 de-gated — the Rust comms build started by owner directive 2026-12-25 (brief: `docs/rust-comms-task.md`); Q11 marked decided.

### 2026-12-06 — v1.8 (Phase 2 voice foundation built and compile-verified)
- **Server token endpoint built:** `POST /api/voice/{channelId}/token` — guild-scoped authorization (`GuildService.RequireMembershipAsync`), hand-rolled HS256 signer (the .NET SDK rejects API secrets shorter than 256 bits), grants per §6.3 (`roomJoin`/`canPublish`/`canSubscribe`/`canPublishData`). Compiles clean (`Build succeeded`, 0 `error CS`); signer proven by **6/6 unit tests** in `tests/Brucecord.Infrastructure.Tests`.
- **Web voice client built:** `lib/livekit.ts` (token fetch + join), `lib/mic.ts` (mic-gain pipeline), `lib/participants.ts` (board helpers), `stores/audio.ts` (device/volume settings — same `bruisecord.audioSettings.v1` localStorage key as legacy), `stores/voice.ts` (room join/leave, mic mute, active speakers, mobile autoplay unlock). All type-check clean (`vue-tsc --build`, 0 errors).
- **Status header re-corrected:** line 5 now reflects the built foundation. Still **not runtime-tested** (the endpoint has never been called — API restart pending owner), **not multi-user tested**, and **not yet wired into the GuildView UI** (Phase 2 Steps C–E remain).

### 2026-12-06 — v1.7 (Phase 2 voice status corrected; legacy pipeline recovered as port source)
- **Status header re-corrected:** Phase 2 voice core is **not started in code** in bruisecord2. The v1.6 wording ("in progress") overstated reality — an audit found zero voice code; the revamp `5d98a52` deleted the legacy monorepo where voice lived. What *is* staged: LiveKit infra (container + config), the voice channel model (`ChannelType.Voice`, guild-seeded "General" voice channel, `VoiceStates` field in `guild.joined`), and `ChannelDto`/`CreateChannelRequest` carrying UserLimit/Bitrate. The port is the next step.
- **Legacy voice pipeline recovered:** the proven, debugged pipeline (token minting, mic-gain, participant board, mobile autoplay unlock, track source-tag fixes) is restored from git history (`5d98a52^`) to `reference/legacy-voice/` — 19 files + a port-map README. Reference only: outside all build/lint/test scope.
- **Port note (rooms → guild channels):** the legacy design was a flat **room registry** (`/api/rooms`, unauthenticated tokens); Bruisecord uses **guild-scoped voice channels** (§6.3), so the token endpoint needs new membership authorization (`POST /api/voice/{channelId}/token`) and the voice UI re-anchors from the legacy `HomeView` into `GuildView`. Full map in `reference/legacy-voice/README.md`.

### 2026-12-06 — v1.6 (platform strategy: desktop, mobile, Rust SFU ambition; naming codified)
- **Naming convention codified (§0.2 rule 9, §0.3):** user-facing text is always **Bruisecord**; `Brucecord` is for code identifiers and `bruisecord` (lowercase) for infra/repo/packages. Supersedes the v1.5 "Brucecord everywhere" line. Fixed stale `Hearth.Api` → `Brucecord.Api` (§3.1 diagram, §3.2).
- **Status header corrected:** Phase 0–1 complete; Phase 2 voice core in progress, **not yet multi-user tested**; basic REST/gateway wired, full API surface incomplete.
- **ADR-013 — Desktop client:** native Windows `.exe` via a .NET **WebView2** shell (Phase 5). Global push-to-talk, system tray, native context menus, auto-update. Supersedes open question Q3 ("browser only").
- **ADR-014 — Mobile direction (post-v1):** React Native (Android) + native Swift/SwiftUI (iOS); both consume the same §8/§9 contracts. Trade-off recorded: two mobile stacks to maintain.
- **ADR-015 — Rust SFU ambition (post-v1, at scale):** self-built Rust SFU as the long-term media-plane ceiling-raiser, per Discord's Go→Rust story. **Does not reverse ADR-002 for v1** — v1 stays on LiveKit; explicit scale trigger (Q11).
- **New §3.3 Platform strategy** (web → desktop → mobile) + **prior-art note** in §3.2 mapping Discord's two-plane model (Elixir gateway / Go→Rust SFU) to ours (SignalR gateway / LiveKit SFU).
- **New §7.6 Context menu system:** one `ContextMenu` primitive + registry; content defined once per target, rendered natively per platform; hidden-not-disabled gating (§10.8). Generalizes `UserContextMenu` / `ChannelContextMenu`.
- **Scope (§2):** desktop client added to in-scope (Phase 5); mobile noted as a post-v1 direction.
- **Roadmap (§13):** Phase 5 = Desktop client inserted; Production renumbered **Phase 5 → Phase 6** (Q8 SMTP reference updated to Phase 6).
- **Glossary (§14):** added *Context Menu*, *Desktop Client*. **Open questions (§15):** Q1 name resolved, Q3 → ADR-013, Q8 → Phase 6, and Q10 (mobile), Q11 (Rust SFU trigger), Q12 (desktop updater) added.

### 2026-12-06 — v1.5 (dev accounts, password standard, guild management UI)
- **Naming**: user-facing product name is **Brucecord** everywhere; `Brucecord`-style spelling stays only in file/folder/project names.
- **Password standard** (§6.1): ≥10 chars, ≥1 capital, ≥1 digit, ≥1 symbol (sample `Password1!`). Enforced in `AuthService` + RegisterView live checklist. `deploy/seed_dev_users.py` seeds admin/mod/james @bruisecord.com (idempotent, `--reset` re-hashes).
- Router: `/` now `requiresAuth` — anonymous visitors land on `/login` (previously the lobby had no sign-in entry point).
- **GuildView management UI** (backend endpoints already existed from 1b; this closes the gap):
  - Create channel (+ in sidebar header; Admin+) — text/voice/category with optional parent.
  - Delete channel/category (hover ×; Admin+, confirm).
  - 🔗 Invite people → creates invite, shows + copies `origin/invite/{code}` (any member, §6.4).
  - 🗑 Delete server (Owner only; type-server-name confirmation modal → `DELETE /api/guilds/{id}` → back to lobby).
- **Discoverability**: HomeView gained "Join a server" (paste invite code or full link → `/invite/{code}`). Ready-made invites for the two "Bruisemaker's Crib" guilds generated via API.
- Default channels on guild creation were already seeded server-side (§6.2: Text Channels → #general, Voice Channels → General) — confirmed present in both Crib guilds.

### 2026-12-06 — v1.4 (Phase 1b: guilds/invites/presence + Phase 1c: web UI)
**Backend (1b) — all curl + SignalR-client verified:**
- REST: guild CRUD w/ hierarchy permissions, §6.2 default-channel seeding, invites (create/preview/accept, 8-char codes), member list/update, leave/kick — 12/12 smoke PASS incl. 403/404 edge cases.
- SignalR `GatewayHub`: `ready` (guilds+channels+presences), all §8.2 guild/channel/member/presence events, `PresenceUpdate`/`PresenceActivity`/`Heartbeat` invokers, per-guild groups, disconnect → `Offline` — 12/12 PASS (`unsloth-tmp/smoke-signalr.cjs`).
- **Incident worth remembering**: a 404 "missing routes" bug was a stale binary — the API held a lock on its own DLLs, so `dotnet build` silently kept the old `Brucecord.Api.dll`. Lesson: kill the API process *before* rebuilding; verify with an unauth POST (404 = old binary, 401 = routes live).
- Known limitation (§8.2 member events): member payloads carry no `guildId`. Server broadcasts to guild groups; clients can only upsert known members, else refresh the active guild.

**Frontend (1c) — vue-tsc clean, vitest green:**
- `lib/api.ts` typed client (in-memory access token, httpOnly refresh cookie, single-flight 401→refresh→retry, RFC 7807 errors). `lib/gateway.ts` SignalR wrapper (`/hubs/gateway`, accessTokenFactory, auto-reconnect, typed §8.2 events).
- Pinia stores: `auth` (bootstrap/login/register/logout), `guilds` (hydrated from `ready`, live event updates, channel tree, lazy per-guild members, presence overlay).
- Views: Login/Register (validation mirrors server, 13+ gate), Home lobby (guild list + create), `GuildView` (rail/sidebar/members/user panel, live), `InviteView` (anonymous preview + join). Router guards: session bootstrap on first navigation, `requiresAuth`/`guestOnly`.
- `AppShell` became slot-driven (stays testable without Pinia). Vite proxy gained `/hubs` (`ws: true`) alongside `/api` and `/livekit`.
- **Next**: two-browser presence check (done-when for Phase 1), then Phase 2 (messages).

### 2026-12-06 — v1.3 (Phase 1a: auth)
- Auth backend live and curl-verified: register (validation, age gate, common-password deny list, invite-only mode), login, refresh rotation with family reuse detection (theft → whole family revoked), logout, username-available. RFC 7807 errors. Rate limits: login 5/min/IP, register 3/hour/IP (verified 429). Refresh cookie httpOnly/Secure/SameSite=Strict; JWT HS256 15 min. New `RefreshTokens` table (migration `AddRefreshTokens`); `RegistrationMode: Open` in dev appsettings only.

### 2026-12-06 — v1.1
- Codename renamed: `Hearth` → `Brucecord` (§0.3, §12.6 updated). Repo folder: `bruisecord2` (will replace `bruisecord` after Phase 0–4 land).
- Phase 0 scaffold created: solution `Brucecord.sln` (Domain/Application/Infrastructure/Api + Domain.Tests), `bruisecord-web` Vue 3 shell, `deploy/` compose stacks.

### 2026-12-06 — v1.2 (first full local run)
- Dev stack boots end-to-end: Postgres 17 / Redis 7 / MinIO / LiveKit via `deploy/compose.dev.yml`; API healthy on :5080, Vite on :5173.
- **Postgres host port 5432 → 5433** (5432 is taken by another local project); container port unchanged. `appsettings.Development.json` + design-time factory updated.
- **MinIO image replaced**: official `minio/minio` was deleted from Docker Hub (Sept 2026); dev stack now uses `bitnamilegacy/minio` (same server, `user: root` for volume perms). Revisit storage choice before Phase 4 (soundboard) / production.
- Build fixes: `Uuid7.cs` missing crypto using + **version-nibble bug** (`0x70 & 0xF0` = 0; also .NET `Guid(byte[])` little-endian placement — version byte lives at index 7); `BruisecordDbContext` typo; added `Microsoft.Extensions.Options.ConfigurationExtensions` + `Microsoft.EntityFrameworkCore.Design` packages.
- **EF migration `InitialCreate` created and applied** — all 7 tables (Users, Guilds, GuildMembers, Channels, Invites, Messages, SoundboardSounds) exist in dev DB.
- **Design-token architecture adopted from `design-references/party-voice-plaza`**: Tailwind v4 `@theme inline` mapping (`bg-rail`, `bg-sidebar`, `bg-main`, `text-muted`, `bg-brand`, status/role/server-accent tokens) in `main.css`; AppShell/HomeView switched from inline styles to utilities; added `.discord-scroll` / `.discord-rail-scroll` scrollbar utilities. Values remain ours (§7.3); reference supplies structure only.
