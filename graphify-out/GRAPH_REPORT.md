# Graph Report - bruisecord  (2026-12-04)

## Corpus Check
- 32 files · ~6,204 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 11 file(s) not represented in the graph (top: (none) 6, .css 2, .http 1)

## Summary
- 255 nodes · 313 edges · 20 communities (14 shown, 6 thin omitted)
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS · INFERRED: 1 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `c0c3d939`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- bruisecord — agent instructions
- package.json
- services
- main.ts
- tsconfig.app.json
- http
- livekit.ts
- scripts
- vue-web
- .oxlintrc.json
- Program.cs
- .prettierrc.json
- Api.csproj
- tsconfig.json
- infra/README.md
- pnpm-workspace.yaml
- bruisecord
- HomeView.vue

## God Nodes (most connected - your core abstractions)
1. `scripts` - 11 edges
2. `join()` - 7 edges
3. `joinRoom()` - 6 edges
4. `loadRooms()` - 6 edges
5. `bruisecord — agent instructions` - 6 edges
6. `minio` - 6 edges
7. `http` - 6 edges
8. `https` - 6 edges
9. `vue-web` - 6 edges
10. `bruisecord` - 5 edges

## Surprising Connections (you probably didn't know these)
- `join()` --calls--> `joinRoom()`  [EXTRACTED]
  apps/web/src/views/HomeView.vue → apps/web/src/lib/livekit.ts
- `join()` --calls--> `publishLocalTracks()`  [EXTRACTED]
  apps/web/src/views/HomeView.vue → apps/web/src/lib/livekit.ts
- `handleCreate()` --calls--> `createRoom()`  [EXTRACTED]
  apps/web/src/views/HomeView.vue → apps/web/src/lib/rooms.ts
- `handleDelete()` --calls--> `deleteRoom()`  [EXTRACTED]
  apps/web/src/views/HomeView.vue → apps/web/src/lib/rooms.ts
- `loadRooms()` --calls--> `fetchRooms()`  [EXTRACTED]
  apps/web/src/views/HomeView.vue → apps/web/src/lib/rooms.ts

## Import Cycles
- None detected.

## Communities (20 total, 6 thin omitted)

### Community 0 - "bruisecord — agent instructions"
Cohesion: 0.29
Nodes (6): Agent roles (user-mandated), bruisecord — agent instructions, Definition of done (per app), graphify, Local reference (gitignored — never commit it), Repo layout

### Community 1 - "package.json"
Cohesion: 0.05
Nodes (53): devDependencies, eslint@^10.10.0, eslint-config-prettier@^10.1.8, eslint-plugin-oxlint@~1.82.0, eslint-plugin-vue@~10.11.0, jiti@^2.7.0, jsdom@^30.0.1, npm-run-all2@^9.0.3 (+45 more)

### Community 2 - "services"
Cohesion: 0.07
Nodes (27): MINIO_ROOT_PASSWORD, MINIO_ROOT_USER, POSTGRES_DB, POSTGRES_PASSWORD, POSTGRES_USER, command, image, ports (+19 more)

### Community 3 - "main.ts"
Cohesion: 0.17
Nodes (11): dependencies, livekit-client@^2.26.2, pinia@^4.0.3, vue@^3.5.42, vue-router@^5.3.1, app, router, livekit-client (+3 more)

### Community 4 - "tsconfig.app.json"
Cohesion: 0.12
Nodes (15): compilerOptions, noUncheckedIndexedAccess, paths, tsBuildInfoFile, exclude, extends, include, compilerOptions (+7 more)

### Community 5 - "http"
Cohesion: 0.13
Nodes (15): ASPNETCORE_ENVIRONMENT, applicationUrl, commandName, dotnetRunMessages, environmentVariables, launchBrowser, applicationUrl, commandName (+7 more)

### Community 6 - "livekit.ts"
Cohesion: 0.25
Nodes (7): fetchLivekitToken(), JoinOptions, joinRoom(), livekitUrl(), TokenResponse, mockInstances, MockRoomInstance

### Community 7 - "scripts"
Cohesion: 0.18
Nodes (11): scripts, build, build-only, dev, format, lint, lint:eslint, lint:oxlint (+3 more)

### Community 8 - "vue-web"
Cohesion: 0.18
Nodes (10): Compile and Hot-Reload for Development, Customize configuration, Lint with [ESLint](https://eslint.org/), Project Setup, Recommended Browser Setup, Recommended IDE Setup, Run Unit Tests with [Vitest](https://vitest.dev/), Type-Check, Compile and Minify for Production (+2 more)

### Community 11 - ".oxlintrc.json"
Cohesion: 0.29
Nodes (6): categories, correctness, env, browser, plugins, $schema

### Community 13 - ".prettierrc.json"
Cohesion: 0.40
Nodes (4): printWidth, $schema, semi, singleQuote

### Community 14 - "Api.csproj"
Cohesion: 0.33
Nodes (5): net10.0, Livekit.Server.Sdk.Dotnet (1.2.7), Microsoft.AspNetCore.OpenApi (10.0.15), Npgsql (11.0.0), Microsoft.NET.Sdk.Web

### Community 19 - "bruisecord"
Cohesion: 0.33
Nodes (5): bruisecord, Dev run, LiveKit Cloud (public visitors), Remote testing (Tailscale), Room registry

### Community 20 - "HomeView.vue"
Cohesion: 0.08
Nodes (33): publishLocalTracks(), createRoom(), deleteRoom(), fetchRooms(), parse(), Room, AnyParticipant, AnyRoom (+25 more)

## Knowledge Gaps
- **6 isolated node(s):** `Livekit.Server.Sdk.Dotnet (1.2.7)`, `Microsoft.AspNetCore.OpenApi (10.0.15)`, `Npgsql (11.0.0)`, `net10.0`, `Microsoft.NET.Sdk.Web` (+1 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 134 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **6 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `livekit-client` connect `main.ts` to `package.json`, `HomeView.vue`, `livekit.ts`?**
  _High betweenness centrality (0.052) - this node is a cross-community bridge._
- **What connects `Livekit.Server.Sdk.Dotnet (1.2.7)`, `Microsoft.AspNetCore.OpenApi (10.0.15)`, `Npgsql (11.0.0)` to the rest of the system?**
  _6 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `package.json` be split into smaller, more focused modules?**
  _Cohesion score 0.05384150030248034 - nodes in this community are weakly interconnected._
- **Why does `vue` connect `main.ts` to `package.json`, `HomeView.vue`?**
  _High betweenness centrality (0.049) - this node is a cross-community bridge._
- **Should `services` be split into smaller, more focused modules?**
  _Cohesion score 0.07142857142857142 - nodes in this community are weakly interconnected._
- **Should `tsconfig.app.json` be split into smaller, more focused modules?**
  _Cohesion score 0.11764705882352941 - nodes in this community are weakly interconnected._
- **Should `http` be split into smaller, more focused modules?**
  _Cohesion score 0.13333333333333333 - nodes in this community are weakly interconnected._