// What happens to a ring when its notices come late, twice or around a lost connection (docs/messages-design.md, section 3).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { RingDto } from '@/lib/api'
import { useRingsStore } from '@/stores/rings'

const ring = (ringId: string, over: Partial<RingDto> = {}): RingDto => ({
  ringId, conversationId: `c-${ringId}`, caller: { id: 'ann', username: 'ann', displayName: null, avatarKey: null },
  remainingMs: 30_000, sound: true, notify: true, leavesCall: false, ...over,
})
const ids = () => useRingsStore().list.map((r) => r.ringId)

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
})
afterEach(() => vi.useRealTimers())

describe('W5: the table of rules', () => {
  it('call.ringing adds it', () => {
    useRingsStore().ringing(ring('r1'))
    expect(ids()).toEqual(['r1'])
  })

  it('call.ringing again replaces it; its place and "being answered" stay', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.ringing(ring('r2'))
    expect(rings.begin('r1')).toBe(true)
    rings.ringing(ring('r1', { sound: false, leavesCall: true, remainingMs: 20_000 }))
    expect(ids()).toEqual(['r1', 'r2'])
    expect(rings.list[0]).toMatchObject({ sound: false, leavesCall: true })
    expect(rings.begin('r1')).toBe(false)
  })

  it('call.ringing is ignored once that ID has ended, also if it ended before we heard of it', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.end('r1')
    rings.ringing(ring('r1'))
    rings.end('r2')
    rings.ringing(ring('r2'))
    expect(ids()).toEqual([])
  })

  it('ready adds what is not there, oldest first', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r2')) // can come just before ready
    rings.add([ring('r3'), ring('r1')])
    expect(ids()).toEqual(['r1', 'r2', 'r3'])
  })

  it('ready never replaces one that is there: its copy can be older', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1', { sound: false }))
    rings.add([ring('r1', { sound: true })])
    expect(rings.list.map((r) => r.sound)).toEqual([false])
  })

  it('ready does not bring back one that ended', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.end('r1')
    rings.add([ring('r1')])
    expect(ids()).toEqual([])
  })

  it('call.ring.ended removes only that one', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.ringing(ring('r2'))
    rings.end('r1')
    expect(ids()).toEqual(['r2'])
  })

  it('ends by itself after remainingMs, counted from the newest notice, and is remembered as ended (W4)', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1', { remainingMs: 10_000 }))
    vi.advanceTimersByTime(5000)
    rings.ringing(ring('r1', { remainingMs: 7000 }))
    vi.advanceTimersByTime(6900)
    expect(ids()).toEqual(['r1'])
    vi.advanceTimersByTime(100)
    expect(ids()).toEqual([])
    rings.ringing(ring('r1'))
    expect(ids()).toEqual([])
  })

  it('a dropped connection removes all; the ended IDs stay, the others can come back with their own time', () => {
    const rings = useRingsStore()
    for (const id of ['r1', 'r2']) rings.ringing(ring(id, { remainingMs: 5000 }))
    rings.end('r1')
    rings.clear()
    expect(ids()).toEqual([])
    rings.add([ring('r1'), ring('r2', { remainingMs: 20_000 })])
    vi.advanceTimersByTime(19_000) // the timer from before the drop must not end it
    expect(ids()).toEqual(['r2'])
  })

  it('a dropped connection does not allow a second answer while the first is on its way', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.begin('r1')
    rings.clear()
    rings.add([ring('r1')])
    expect(rings.begin('r1')).toBe(false)
    expect(rings.soundUntil).toBeNull()
  })

  it('signing out forgets everything', () => {
    const rings = useRingsStore()
    rings.ringing(ring('r1'))
    rings.ringing(ring('r2'))
    rings.begin('r1')
    rings.end('r2')
    rings.forget()
    expect(ids()).toEqual([])
    rings.add([ring('r1'), ring('r2')])
    expect(ids()).toEqual(['r1', 'r2'])
    expect(rings.begin('r1')).toBe(true)
  })
})

describe('the sound', () => {
  it('is there while at least one ring has it and is not being answered, until the last of those ends (W8)', () => {
    const rings = useRingsStore()
    const left = () => rings.soundUntil && rings.soundUntil - performance.now()
    expect(left()).toBeNull()
    rings.ringing(ring('r1', { sound: false }))
    expect(left()).toBeNull()
    rings.ringing(ring('r2', { remainingMs: 10_000 }))
    rings.ringing(ring('r3', { remainingMs: 20_000 }))
    expect(left()).toBe(20_000)
    rings.begin('r3')
    expect(left()).toBe(10_000)
    rings.end('r2')
    expect(left()).toBeNull()
    rings.failed('r3')
    expect(left()).toBe(20_000)
    rings.ringing(ring('r3', { sound: false }))
    expect(left()).toBeNull()
  })
})

// The server and one page, with a connection that breaks. The page hears everything from the moment it connects; the list in `ready`
// is made a little later and arrives later still, so notices can come before it that are newer.
describe('W5: random orders', () => {
  interface Real { id: string; version: number; endsAt: number }

  function play(seed: number): { ended: number; stale: number; drops: number; wrong: string[] } {
    let x = seed
    const random = (n: number): number => {
      x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff
      return (x >>> 8) % n
    }
    const rings = useRingsStore()
    rings.forget()
    let real: Real[] = []
    let made = 0
    let online = true
    let waiting = false // connected, without `ready` so far
    let snapshot: RingDto[] | null = null
    const over = new Set<string>()
    const seen = { ended: 0, stale: 0, drops: 0, wrong: [] as string[] }
    const dto = (r: Real): RingDto =>
      ring(r.id, { remainingMs: r.endsAt - performance.now(), sound: r.version % 2 === 0, caller: { id: 'x', username: `v${r.version}`, displayName: null, avatarKey: null } })
    const shown = () => rings.list.map((r) => `${r.ringId} ${r.caller.username}`)
    const end = (r: Real): void => {
      real = real.filter((o) => o !== r)
      over.add(r.id)
      if (online) rings.end(r.id)
      if (snapshot?.some((s) => s.ringId === r.id)) seen.ended++
    }
    const connect = (): void => {
      online = waiting = true
    }
    const ready = (): void => {
      if (!waiting) return
      snapshot ??= real.map(dto).reverse()
      rings.add(snapshot)
      waiting = false
      snapshot = null
    }

    const check = (what: string): void => {
      const now = shown().join(', ')
      const right = online ? real.map((r) => `${r.id} v${r.version}`).join(', ') : ''
      const back = rings.list.filter((r) => over.has(r.ringId)).map((r) => r.ringId)
      if (back.length) seen.wrong.push(`seed ${seed}, after ${what}: ${back.join(', ')} ended and shows`)
      if (!waiting && now !== right) seen.wrong.push(`seed ${seed}, after ${what}: shows "${now}", but it should be "${right}"`)
    }

    for (let step = 0; step < 60; step++) {
      const some = real[random(real.length || 1)]
      const what = ['ring', 'refresh', 'refresh', 'end', 'drop', 'connect', 'snapshot', 'ready', 'time', 'repeat'][random(10)]!
      if (what === 'ring') {
        const r = { id: `r${String(++made).padStart(3, '0')}`, version: 0, endsAt: performance.now() + 30_000 }
        real.push(r)
        if (online) rings.ringing(dto(r))
      } else if (what === 'refresh' && some) {
        if (snapshot) seen.stale++
        some.version++
        if (online) rings.ringing(dto(some))
      } else if (what === 'end' && some) end(some)
      else if (what === 'repeat' && some && online) rings.ringing(dto(some))
      else if (what === 'drop' && online) {
        online = waiting = false
        snapshot = null
        seen.drops++
        rings.clear()
      } else if (what === 'connect' && !online) connect()
      else if (what === 'snapshot' && waiting) snapshot ??= real.map(dto).reverse()
      else if (what === 'ready') ready()
      else if (what === 'time') {
        vi.advanceTimersByTime(random(4000))
        for (const r of real.filter((o) => o.endsAt <= performance.now())) end(r)
      }
      check(`step ${step} (${what})`)
    }
    if (!online) connect()
    ready()
    check('the end')
    return seen
  }

  it('nothing ended shows again, an older copy never wins, and the page ends up with what really rings', () => {
    const total = { ended: 0, stale: 0, drops: 0 }
    for (let seed = 1; seed <= 1500; seed++) {
      const s = play(seed)
      expect(s.wrong).toEqual([])
      total.ended += s.ended
      total.stale += s.stale
      total.drops += s.drops
    }
    // The hard cases did come up: something ended or changed between making `ready` and its arrival.
    expect(total.ended).toBeGreaterThan(200)
    expect(total.stale).toBeGreaterThan(300)
    expect(total.drops).toBeGreaterThan(1000)
  })
})
