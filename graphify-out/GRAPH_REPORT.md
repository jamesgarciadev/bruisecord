# Graph Report - bruisecord  (2026-12-03)

## Corpus Check
- 38 files · ~3,600 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 10 file(s) not represented in the graph (top: (none) 6, .css 2, .http 1)

## Summary
- 207 nodes · 236 edges · 20 communities (13 shown, 7 thin omitted)
- Extraction: 100% EXTRACTED · 0% INFERRED · 0% AMBIGUOUS
- Token cost: 0 input · 0 output

## Graph Freshness
- Built from commit: `a100085b`
- Run `git rev-parse HEAD` and compare to check if the graph is stale.
- Run `graphify update .` after code changes (no API cost).

## Community Hubs (Navigation)
- bruisecord — agent instructions
- package.json
- services
- main.ts
- tsconfig.app.json
- http
- vite.config.ts
- scripts
- vue-web
- postgres
- .oxlintrc.json
- WeatherForecast
- .prettierrc.json
- Api.csproj
- tsconfig.json
- infra/README.md
- pnpm-workspace.yaml
- bruisecord

## God Nodes (most connected - your core abstractions)
1. `scripts` - 11 edges
2. `bruisecord — agent instructions` - 6 edges
3. `minio` - 6 edges
4. `http` - 6 edges
5. `https` - 6 edges
6. `vue-web` - 6 edges
7. `services` - 5 edges
8. `postgres` - 5 edges
9. `Project Setup` - 5 edges
10. `WeatherForecast` - 4 edges

## Surprising Connections (you probably didn't know these)
- None detected - all connections are within the same source files.

## Import Cycles
- None detected.

## Communities (20 total, 7 thin omitted)

### Community 0 - "bruisecord — agent instructions"
Cohesion: 0.29
Nodes (6): Agent roles (user-mandated), bruisecord — agent instructions, Definition of done (per app), graphify, Local reference (gitignored — never commit it), Repo layout

### Community 1 - "package.json"
Cohesion: 0.07
Nodes (43): devDependencies, eslint@^10.10.0, eslint-config-prettier@^10.1.8, eslint-plugin-oxlint@~1.82.0, eslint-plugin-vue@~10.11.0, jiti@^2.7.0, jsdom@^30.0.1, npm-run-all2@^9.0.3 (+35 more)

### Community 2 - "services"
Cohesion: 0.10
Nodes (19): MINIO_ROOT_PASSWORD, MINIO_ROOT_USER, command, image, ports, command, environment, image (+11 more)

### Community 3 - "main.ts"
Cohesion: 0.12
Nodes (14): dependencies, pinia@^4.0.3, vue@^3.5.42, vue-router@^5.3.1, vitest@^4.1.11, @vue/test-utils@^2.5.0, app, router (+6 more)

### Community 4 - "tsconfig.app.json"
Cohesion: 0.12
Nodes (15): compilerOptions, noUncheckedIndexedAccess, paths, tsBuildInfoFile, exclude, extends, include, compilerOptions (+7 more)

### Community 5 - "http"
Cohesion: 0.13
Nodes (15): ASPNETCORE_ENVIRONMENT, applicationUrl, commandName, dotnetRunMessages, environmentVariables, launchBrowser, applicationUrl, commandName (+7 more)

### Community 6 - "vite.config.ts"
Cohesion: 0.25
Nodes (6): vite@^8.2.2, vite-plugin-vue-devtools@^8.2.1, @vitejs/plugin-vue@^6.0.8, vite, vite-plugin-vue-devtools, @vitejs/plugin-vue

### Community 7 - "scripts"
Cohesion: 0.18
Nodes (11): scripts, build, build-only, dev, format, lint, lint:eslint, lint:oxlint (+3 more)

### Community 8 - "vue-web"
Cohesion: 0.18
Nodes (10): Compile and Hot-Reload for Development, Customize configuration, Lint with [ESLint](https://eslint.org/), Project Setup, Recommended Browser Setup, Recommended IDE Setup, Run Unit Tests with [Vitest](https://vitest.dev/), Type-Check, Compile and Minify for Production (+2 more)

### Community 10 - "postgres"
Cohesion: 0.25
Nodes (8): POSTGRES_DB, POSTGRES_PASSWORD, POSTGRES_USER, environment, image, ports, volumes, postgres

### Community 11 - ".oxlintrc.json"
Cohesion: 0.29
Nodes (6): categories, correctness, env, browser, plugins, $schema

### Community 13 - ".prettierrc.json"
Cohesion: 0.40
Nodes (4): printWidth, $schema, semi, singleQuote

### Community 14 - "Api.csproj"
Cohesion: 0.50
Nodes (3): net10.0, Microsoft.AspNetCore.OpenApi (10.0.15), Microsoft.NET.Sdk.Web

## Knowledge Gaps
- **5 isolated node(s):** `TemperatureF`, `Microsoft.AspNetCore.OpenApi (10.0.15)`, `net10.0`, `Microsoft.NET.Sdk.Web`, `@vue/tsconfig/tsconfig.dom.json`
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 105 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **7 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `devDependencies` connect `package.json` to `main.ts`, `vite.config.ts`?**
  _High betweenness centrality (0.055) - this node is a cross-community bridge._
- **What connects `TemperatureF`, `Microsoft.AspNetCore.OpenApi (10.0.15)`, `net10.0` to the rest of the system?**
  _5 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `package.json` be split into smaller, more focused modules?**
  _Cohesion score 0.06767676767676768 - nodes in this community are weakly interconnected._
- **Why does `vue-router` connect `main.ts` to `package.json`?**
  _High betweenness centrality (0.045) - this node is a cross-community bridge._
- **Should `services` be split into smaller, more focused modules?**
  _Cohesion score 0.1 - nodes in this community are weakly interconnected._
- **Why does `scripts` connect `scripts` to `package.json`?**
  _High betweenness centrality (0.042) - this node is a cross-community bridge._
- **Should `main.ts` be split into smaller, more focused modules?**
  _Cohesion score 0.11688311688311688 - nodes in this community are weakly interconnected._