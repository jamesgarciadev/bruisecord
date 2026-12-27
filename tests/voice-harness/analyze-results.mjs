// Read the last spike results: bob's final page events + alice's post-death events.
import fs from 'node:fs'
const file = process.argv[2]
const d = JSON.parse(fs.readFileSync(file, 'utf8'))
for (const s of d.samples) {
  for (const c of s.clients ?? []) {
    if (!c) continue
    if (s.t >= 40 && c.events?.length) {
      const evs = c.events.slice(-4).map((e) => `${e.t}ms:${e.s}`)
      console.log(`t+${s.t}s ${c.label} [${c.status ?? 'DEAD/evalError'}]:`, evs.join(' | '))
    }
  }
}
console.log('--- checks:', JSON.stringify(d.checks))