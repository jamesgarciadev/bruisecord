# Task brief — Bruisecord Rust comms service (Senior Developer)

**Your role: Senior Developer** for the Rust comms (voice) service of Bruisecord.
You own the design and the implementation. The **orchestrator** (the Hermes agent that
wrote this brief) owns: environment, integration, browser E2E testing, commits/pushes,
and consultation routing. Consult the orchestrator when a decision changes repo
contracts, the environment, or scope; otherwise proceed autonomously.

## Mission

Build a self-hosted **comms/voice service in Rust** for Bruisecord (self-hosted,
Discord-like community app for a small friends/team). Owner's goals, in order:

1. **Quick join** — time-to-first-audio on voice-channel join must feel instant.
2. **Minimal latency** — target < 150 ms glass-to-glass on LAN for the first
   milestone; produce your own per-hop latency budget table (capture → encode →
   network → server → decode → playback) and compare against the current LiveKit path.
3. **Tested properly** — every milestone ships with `cargo test` green and a named
   integration-test story. The owner emphasized testing explicitly.

## Read first (repo: `C:\Users\james\Desktop\devprojects\Portfolio\bruisecord2`)

- `docs/PROJECT_BIBLE.md` — the authoritative spec. Pay attention to: §0 rules
  (rule 6: mark undefined choices `// DECISION-NEEDED:` and report them; rule 7:
  never copy Discord names/assets; rule 8: small, phase-aligned changes; rule 9:
  naming — user-facing "Bruisecord", code `Brucecord*`, infra/services `bruisecord*`),
  §3 architecture (two-plane model; ADR-002 LiveKit media plane; ADR-015 Rust SFU
  ambition), §6 voice spec, §8/§9 REST + gateway contracts, §13 roadmap, §15 Q11.
- Current voice stack — integration map only, **do not modify yet**:
  `src/Brucecord.Api/Controllers/VoiceController.cs`,
  `src/Brucecord.Infrastructure/Voice/LiveKitTokenProvider.cs` (HS256 tokens,
  `POST /api/voice/{channelId:guid}/token`), web client
  `src/bruisecord-web/src/lib/{livekit,mic,participants}.ts`,
  `src/bruisecord-web/src/stores/{voice,audio}.ts`, `deploy/compose.dev.yml`.
- `docs/voice-wiring-plan.md` — house style for design documents (depth/format precedent).

## Constraints

- **Browser-only client (v1).** Media must work in a browser. WebRTC is the natural
  path; a WebSocket + Opus relay is an acceptable fallback but must justify its
  latency/echo trade-offs explicitly.
- **No regressions.** Existing LiveKit voice keeps working until the Rust path is
  proven. Design the migration/parallel-run plan; do not remove or break LiveKit integration.
- **Linux CI.** Code must build and test on Linux (GitHub Actions, `.github/workflows/ci.yml`).
  Dev machine is Windows with `stable-x86_64-pc-windows-gnu` (rustc/cargo 1.101.0,
  **no MSVC**) — avoid crates requiring MSVC-only build steps; flag it if unavoidable.
- **Scale target:** ~5–20 concurrent voice participants per channel, LAN + internet.
- **Your workspace:** `src/bruisecord-comms/` (cargo crate, already initialized).
  Crate structure is yours to design. Do not modify files outside
  `src/bruisecord-comms/` and `docs/rust-comms-design.md` without consulting the
  orchestrator — it integrates and commits your work.

## Deliverables (staged; each independently testable)

- **M0 design doc** → `docs/rust-comms-design.md`: chosen architecture + rejected
  alternatives, latency budget table, signaling/media protocol + message schemas,
  auth flow (how it relates to the .NET API JWTs), test strategy, milestone table
  M0..Mn with acceptance criteria and test commands per milestone.
- **M0 implementation** → the first shippable slice per your own milestone table,
  `cargo test` green, named unit + integration tests, documented run commands
  (`cargo run`, required compose services, ports).
- After each milestone: report to the orchestrator. It runs integration tests and
  real-browser E2E, then commits and pushes (sole-author workflow, direct to `main`).

## Consultation protocol

- A decision touching repo contracts, environment, or scope → ask the orchestrator.
  The orchestrator reads this session and will reply; you may also leave questions
  in your design doc tagged `// DECISION-NEEDED:` per bible rule 6.
- Keep the service runnable and testable by the orchestrator: document exact commands.

Timestamp the design doc using terminal `date` — never guess dates.