# bruisecord — agent instructions

Self-hosted Discord-style voice app: voice, video, screen share, soundboard, rooms, device controls and mute. One monorepo — LiveKit SFU as the media server, ASP.NET Core API, Vue web client wrapped by Electron desktop, Flutter mobile. Production target: Linode Singapore (closest region to Manila).

## Repo layout
- `apps/api` — ASP.NET Core Web API: auth, servers/guilds, rooms, signed LiveKit tokens (`/rooms/{id}/token`), presence via SignalR + Redis
- `apps/web` — Vue 3 client (pnpm workspace)
- `apps/desktop` — Electron wrapper (phase 7, not yet scaffolded)
- `apps/mobile` — Flutter app (phase 9, not yet scaffolded)
- `packages/ui` — shared UI components
- `packages/contracts` — shared API shapes and event names generated for TS, C# and Dart from the OpenAPI export
- `infra` — docker-compose.yml, livekit.yaml, Caddyfile (Caddy reverse proxy + Let's Encrypt)
- `.github/workflows` — path-filtered CI per app folder

## Local reference (gitignored — never commit it)
`Voice App Glossary and Environment Setup.md` at the repo root is the shared vocabulary plus day-one environment setup. Read it for terminology, env values and the phase plan. It must NEVER be committed, pushed or referenced in commit messages.

## Agent roles (user-mandated)
- Orchestrator = Hermes assistant: applies decisions, runs commands, verifies results from disk before claiming done. Never trust an agent's self-report — verify with git status/diff and the gate suite yourself.
- Claude Code = solutions architect: consult for build/scope/process decisions with full current-build context — do NOT decide unilaterally. Pattern: `cd /workspace/portfolio/bruisecord && HOME=/opt/data/home /opt/data/home/.local/bin/claude -p "<context + decision>"` (foreground, timeout 600). Each `-p` run is stateless — restate context every time; it reads ./AGENTS.md and repo docs itself.
- Claude Code = delegated executor: implementation tasks go to `claude -p --permission-mode bypassPermissions` (headless `-p` cannot grant acceptEdits' interactive approvals, so an acceptEdits executor stalls at zero writes). Briefs/rulings must be copied INTO the repo before dispatch — claude -p refuses paths outside its working directory. Long dispatches: terminal background=true and monitor; runs can take many minutes.
- Claude Code = reviewer: independent review of the diff after the executor, before commit. Brief contains ONLY the git diff + rulings path + house rules (fresh context catches what the brief-writer assumes). Reports blockers/minors with file:line evidence; fixes nothing. Blockers → one fix round back to executor, re-review (max 2 loops).
- Claude Code = security reviewer: escalation tier whenever a task touches auth/token/webhook/secret surfaces — LiveKit token grants, SignalR hub auth, Caddy TLS config, object-storage credentials. Findings become required checks before commit.
- Escalation rule: whenever a problem repeats or resists solo diagnosis, STOP guessing — consult the solutions architect first for an ordered troubleshooting plan, then discuss findings with the user before acting. Do not burn cycles on unguided probes.
- Quota note: each dispatch burns Claude Pro usage on jamesgarciadev@gmail.com's OAuth account — batch related work into one brief rather than many small runs.

## Definition of done (per app)
- `apps/api`: `dotnet build` + `dotnet test` green
- `apps/web`, `packages/*`: pnpm typecheck / lint / test green
- `infra`: compose config valid, all services healthy (`docker compose ps`)

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. When the answer is under a Markdown heading, `graphify section "<heading>"` prints that section's text, so the .md need not be opened. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
