import { loadConfigFromFile } from 'vite'

import { describe, expect, it } from 'vitest'

// Security gate (2026-12-27 incident): Vite's dev server hands out any file in the
// workspace through /@fs/ — secrets included — so it must never bind beyond loopback.
// `vite preview` inherits `server.host` unless it declares its own, so the value that
// actually matters is the effective one: `preview.host ?? server.host`. Assert both the
// raw bind and the effective value so a silent revert of the bind — or someone adding a
// separate preview host later — fails this test instead of re-opening the exposure.
//
// The config is loaded through vite's own loader rather than a plain `import`: importing
// vite.config.ts executes its top-level import.meta.url cert-path code, and that URL is
// not a file: URL under vitest's module runner, so a direct import throws at load time.
const loaded = await loadConfigFromFile(
  { command: 'build', mode: 'production' },
  'vite.config.ts',
  process.cwd(),
  'error',
)

describe('vite server binding stays loopback-only', () => {
  it('loads vite.config.ts', () => {
    expect(loaded).not.toBeNull()
  })

  it('binds the dev server host to 127.0.0.1 (not 0.0.0.0, not unset)', () => {
    expect(loaded?.config.server?.host).toBe('127.0.0.1')
  })

  it('effective host (preview.host ?? server.host) is 127.0.0.1', () => {
    const c = loaded?.config
    expect(c?.preview?.host ?? c?.server?.host).toBe('127.0.0.1')
  })
})