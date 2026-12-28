// inject-gate-pin.mjs — closes the dual-pin provenance for a regression-gate run.
//
// Reads the build pins captured before and after the suite, confirms three things, and
// stamps them into every results file the run produced:
//   1. stable    — nothing was updated mid-run (start pin == end pin).
//   2. matches   — the served page and running server are exactly what @cd deployed.
//   3. provenance — deployed commit, page/server hashes, and the capture tool's own sha.
// The test scripts are never touched; this only adds a buildPin field to their output.

import fs from 'node:fs'

const start = JSON.parse(fs.readFileSync('pin-start.json', 'utf8'))
const end = JSON.parse(fs.readFileSync('pin-end.json', 'utf8'))

// What @cd deployed — the hashes he sent in thread for build 6d7a98a (page) / 498cb9e (server).
const cdPage = {
  indexHtml: '7285dbaa3ae17a50',
  '/assets/index-Dm5AjZjw.js': 'eafddc101cb1b21e',
  '/assets/index-Co9l2QkI.css': 'f6b5d5708ef53d8c',
  '/assets/GuildView-GQbv8194.js': '7ae78cf3ff02a9cb',
}
const cdDlls = {
  'Brucecord.Api.dll': '334053de9235ed33',
  'Brucecord.Application.dll': '2bbf634c3979e20a',
  'Brucecord.Domain.dll': 'c60aab22d47dfbf3',
  'Brucecord.Infrastructure.dll': '15b1652c47d86f27',
}

// 1. Stable across the run? Compare build-relevant fields (pid/exePath are process-volatile,
//    not build attributes, so a same-code restart should not void the run on its own).
const serverBuild = (p) => JSON.stringify({ folder: p.server.folderName, commit: p.server.deployedCommit, dlls: p.server.dlls })
const stable = JSON.stringify(start.page) === JSON.stringify(end.page) && serverBuild(start) === serverBuild(end)

// 2. Did the run test what @cd deployed?
const byRef = Object.fromEntries(end.page.assets.map((a) => [a.ref, a.sha256]))
const pageMatches = Object.entries(cdPage).every(([ref, want]) =>
  ref === 'indexHtml' ? end.page.indexHtml.sha256 === want : byRef[ref] === want)
const dllMatches = Object.entries(cdDlls).every(([d, want]) => end.server.dlls[d] === want)

// 3. Stamp provenance into each results file this run produced (newer than pin-start).
const startMtime = fs.statSync('pin-start.json').mtimeMs
const files = fs.readdirSync('.').filter((f) =>
  /^results-(moderation|lk)-.*\.json$/.test(f) && fs.statSync(f).mtimeMs > startMtime)
const buildPin = {
  deployedCommit: end.server.deployedCommit,
  serverFolder: end.server.folderName,
  indexHtmlSha256: end.page.indexHtml.sha256,
  pageAssets: Object.fromEntries(end.page.assets.map((a) => [a.ref, a.sha256])),
  serverDlls: end.server.dlls,
  captureToolSha256: end.toolSha256,
  pinStableAcrossRun: stable,
  matchesCdDeployedBuild: pageMatches && dllMatches,
  pinStartAt: start.capturedAt,
  pinEndAt: end.capturedAt,
}
for (const f of files) {
  const r = JSON.parse(fs.readFileSync(f, 'utf8'))
  r.buildPin = buildPin
  fs.writeFileSync(f, JSON.stringify(r, null, 1))
}

console.log('pin stable across run :', stable)
console.log('page matches @cd      :', pageMatches, '| server dlls match @cd:', dllMatches)
console.log('deployedCommit        :', end.server.deployedCommit, '| folder:', end.server.folderName)
console.log('capture tool sha256   :', end.toolSha256)
console.log('results stamped       :', files.length)
for (const f of files) console.log('   ', f)
const ok = stable && pageMatches && dllMatches && files.length === 3
console.log(ok ? 'GATE PROVENANCE COMPLETE' : 'PROVENANCE INCOMPLETE — inspect above')