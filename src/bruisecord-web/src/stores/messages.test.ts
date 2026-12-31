// The page's side of docs/messages-design.md, 2.3, against a small server with the same rules. It ends with the random histories
// of docs/models/messages_model.py, where answers also arrive late or not at all.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { MessageDto } from '@/lib/api'
import { useMessagesStore } from '@/stores/messages'

const h = vi.hoisted(() => ({ call: (() => undefined) as (name: string, ...args: unknown[]) => unknown }))
vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  const names = ['messages', 'messageChanges', 'sendMessage', 'editMessage', 'deleteMessage']
  return { ...real, api: Object.fromEntries(names.map((n) => [n, (...args: unknown[]) => h.call(n, ...args)])) }
})

const PAGE = 3
const CHANGES = 4 // tiny, so that every history crosses the limits

/** One conversation. Each client reaches it under a name of its own, which is how the server knows who asks. */
class Server {
  rows = new Map<number, MessageDto>()
  rev = 0
  seq = 0
  resetRev = 0
  told: MessageDto[] = []

  private row(m: MessageDto, over: Partial<MessageDto>): MessageDto {
    const now = { ...m, ...over, rev: ++this.rev }
    this.rows.set(now.seq, now)
    this.told.push(now)
    return now
  }
  sendMessage(who: string, nonce: string, content: string): MessageDto {
    const before = [...this.rows.values()].find((m) => m.nonce === nonce)
    if (before) return before
    const seq = ++this.seq
    return this.row({
      id: `m${seq}`, conversationId: '', seq, rev: 0, nonce, content, createdAt: '2026-12-31T10:00:00Z', editedAt: null, isDeleted: false,
      author: { id: who, username: who, displayName: null, avatarKey: null }, event: null, target: null,
    }, {})
  }
  private find = (id: string) => [...this.rows.values()].find((m) => m.id === id && !m.isDeleted)
  editMessage(_: string, id: string, content: string): MessageDto {
    const m = this.find(id)
    if (!m) throw new Error('Not found.')
    return this.row(m, { content, editedAt: '2026-12-31T10:01:00Z' })
  }
  deleteMessage(_: string, id: string): void {
    const m = this.find(id)
    if (m) this.row(m, { content: '', isDeleted: true })
  }
  messages(_: string, before = Infinity) {
    const all = [...this.rows.values()].filter((m) => m.seq < before).sort((a, b) => b.seq - a.seq)
    return { rev: this.rev, more: all.length > PAGE, messages: all.slice(0, PAGE) }
  }
  messageChanges(_: string, since: number) {
    const all = [...this.rows.values()].filter((m) => m.rev > since).sort((a, b) => a.rev - b.rev)
    const reset = since < this.resetRev || since > this.rev || all.length > CHANGES
    return { reset, rev: this.rev, messages: reset ? [] : all }
  }
  purge(who: string): void {
    for (const m of this.rows.values()) if (m.author.id === who) this.rows.delete(m.seq)
    this.resetRev = ++this.rev
  }
}

type Answer = { go: () => void; fail: () => void }
let server: Server
/** Answers on their way, if held back. */
let held: Answer[] | null

beforeEach(() => {
  vi.useFakeTimers()
  setActivePinia(createPinia())
  server = new Server()
  held = null
  h.call = (name, who, ...args) => {
    // Done now, answered later.
    let result: unknown
    let error: unknown
    try {
      const raw = (server as unknown as Record<string, (...a: unknown[]) => unknown>)[name]!(who, ...args)
      const named = (m: MessageDto): MessageDto => ({ ...m, conversationId: who as string })
      const r = raw as { messages?: MessageDto[]; seq?: number } | undefined
      result = r?.messages ? { ...r, messages: r.messages.map(named) } : r?.seq ? named(r as MessageDto) : r
    } catch (e) {
      error = e
    }
    return new Promise((yes, no) => {
      const answer = { go: () => (error ? no(error as Error) : yes(result)), fail: () => no(new Error('offline')) }
      if (held) held.push(answer)
      else answer.go()
    })
  }
})
afterEach(() => vi.useRealTimers())

const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const texts = (id = 'a') => [...useMessagesStore().talk(id).rows.values()].sort((x, y) => x.seq - y.seq).map((m) => m.content)
const say = (text: string, who = 'other'): MessageDto => ({ ...server.sendMessage(who, `${who}-${text}`, text), conversationId: 'a' })

describe('one conversation', () => {
  async function open() {
    const store = useMessagesStore()
    store.open('a')
    await settle()
    return store
  }

  it('applies the next notice, ignores an old one, and asks when one was missed', async () => {
    say('1')
    const store = await open()
    const second = say('2')
    store.notice(second)
    store.notice(second)
    await settle()
    expect(texts()).toEqual(['1', '2'])
    say('3')
    store.notice(say('4'))
    await settle()
    expect(texts()).toEqual(['1', '2', '3', '4'])
  })

  it('a late notice does not bring back a message that was removed', async () => {
    const store = await open()
    const hers = say('hers', 'x')
    server.purge('x')
    store.reset('a')
    await settle()
    store.notice(hers)
    await settle()
    expect(texts()).toEqual([])
  })

  it('catches up after a new connection, and starts over if too much was missed', async () => {
    say('1')
    const store = await open()
    server.editMessage('', 'm1', 'one')
    say('2')
    store.connected()
    await settle()
    expect(texts()).toEqual(['one', '2'])
    for (let i = 0; i < 9; i++) say(`n${i}`)
    store.connected()
    await settle()
    expect(texts()).toEqual(['n6', 'n7', 'n8'])
  })

  it('loads older ones, also when one is changed before the answer arrives', async () => {
    for (let i = 1; i <= 7; i++) say(`${i}`)
    const store = await open()
    expect(texts()).toEqual(['5', '6', '7'])
    held = []
    void store.older('a')
    await settle()
    store.notice({ ...server.editMessage('', 'm3', 'three'), conversationId: 'a' })
    held.splice(0).forEach((x) => x.go())
    held = null
    await settle()
    expect(texts()).toEqual(['2', 'three', '4', '5', '6', '7'])
    await store.older('a')
    expect(texts()[0]).toBe('1')
    expect(store.talk('a').low).toBe(0)
  })

  it('leaves no gap when a message that is not loaded changes', async () => {
    for (let i = 1; i <= 7; i++) say(`${i}`)
    const store = await open()
    store.notice({ ...server.editMessage('', 'm1', 'one'), conversationId: 'a' })
    await settle()
    expect(texts()).toEqual(['5', '6', '7'])
    await store.older('a')
    await store.older('a')
    expect(texts()).toEqual(['one', '2', '3', '4', '5', '6', '7'])
  })

  it('shows a message at once, and once', async () => {
    const store = await open()
    held = []
    void store.send('a', 'hi')
    await settle()
    expect(store.talk('a').unsent).toMatchObject([{ text: 'hi', failed: null }])
    store.notice({ ...server.told[0]!, conversationId: 'a' }) // before the answer
    held.splice(0).forEach((x) => x.go())
    held = null
    await settle()
    expect(store.talk('a').unsent).toEqual([])
    expect(texts()).toEqual(['hi'])
  })

  it('keeps a failed one, and trying again never sends it twice', async () => {
    const store = await open()
    held = []
    void store.send('a', 'hi') // it arrives, but the answer is lost
    await settle()
    held.splice(0).forEach((x) => x.fail())
    held = null
    await settle()
    expect(store.talk('a').unsent).toMatchObject([{ text: 'hi', failed: 'offline' }])
    await store.deliver('a', store.talk('a').unsent[0]!.nonce)
    expect(server.rows.size).toBe(1)
    expect(store.talk('a').unsent).toEqual([])
    expect(texts()).toEqual(['hi'])
  })

  it('sends in the order they were written', async () => {
    const store = await open()
    held = []
    for (const t of ['1', '2', '3']) void store.send('a', t)
    for (let i = 0; i < 8; i++) {
      await settle()
      held.splice(0).reverse().forEach((x) => x.go())
    }
    expect([...server.rows.values()].map((m) => m.content)).toEqual(['1', '2', '3'])
  })

  it('goes on after an answer that never comes', async () => {
    const store = await open()
    held = []
    store.connected()
    await settle()
    held = null
    say('1')
    await settle(21_000)
    expect(texts()).toEqual(['1'])
    expect(store.talk('a').failed).toBe(false)
  })

  it('keeps what was typed, and shows nothing of it to the next account', async () => {
    say('secret')
    const store = await open()
    store.talk('a').draft = 'half'
    store.open('b')
    store.close('a')
    await settle()
    expect(store.talk('a').draft).toBe('half')
    held = []
    store.open('a')
    void store.send('a', 'mine')
    await settle()
    store.clear()
    held.splice(0).forEach((x) => x.go())
    await settle(30_000)
    expect(store.talks).toEqual({})
  })
})

/** The same numbers every time, so that a history that fails can be played again. */
function random(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

it('random histories: everyone ends up with the same messages, none lost and none twice', async () => {
  for (let seed = 1; seed <= 1000; seed++) {
    const rng = random(seed)
    const pick = <T>(list: T[]): T => list[Math.floor(rng() * list.length)]!
    server = new Server()
    held = []
    const clients = ['a', 'b', 'c'].map((id) => {
      const store = useMessagesStore(createPinia())
      store.open(id)
      return { id, store, connected: true, inbox: [] as Array<MessageDto | null>, gone: false }
    })
    const written = new Map<string, number>(clients.map((c) => [c.id, 0]))
    const tell = (): void => {
      for (const m of server.told.splice(0))
        for (const c of clients) if (c.connected && rng() > 0.15) for (let i = rng() < 0.1 ? 2 : 1; i > 0; i--) c.inbox.push(m)
    }
    const hear = (c: (typeof clients)[number], at: number): void => {
      const [m] = c.inbox.splice(at, 1)
      if (m) c.store.notice({ ...m, conversationId: c.id })
      else c.store.reset(c.id)
    }

    for (let step = 20 + Math.floor(rng() * 70); step > 0; step--) {
      const c = pick(clients)
      const what = rng()
      if (what < 0.4) {
        const [x] = held.splice(Math.floor(rng() * held.length), 1) // answers in any order, and some never
        if (x) (rng() < 0.12 ? x.fail : x.go)()
      } else if (c.gone) continue
      else if (what < 0.54) {
        void c.store.send(c.id, `${c.id}${written.get(c.id)}`)
        written.set(c.id, written.get(c.id)! + 1)
      } else if (what < 0.65 && server.rows.size) {
        const m = pick([...server.rows.values()])
        if (!m.isDeleted) void (rng() < 0.3 ? c.store.remove(c.id, m.id) : c.store.edit(c.id, m.id, `e${step}`)).catch(() => undefined)
      } else if (what < 0.7) {
        c.connected = false
        c.inbox = []
      } else if (what < 0.77 && !c.connected) {
        c.connected = true
        c.store.connected()
      } else if (what < 0.92 && c.inbox.length) hear(c, Math.floor(rng() * c.inbox.length))
      else if (what < 0.98) void c.store.older(c.id)
      else if (rng() < 0.3 && !clients[0]!.gone) {
        clients[0]!.gone = true
        clients[0]!.store.clear()
        server.purge('a')
        for (const x of clients) if (x.connected) x.inbox.push(null)
      }
      tell()
      await settle()
    }

    // Everything comes back: answers arrive, and what failed is sent again.
    const rest = held
    held = null
    rest.forEach((x) => x.go())
    await settle(30_000)
    const here = clients.filter((c) => !c.gone)
    for (const c of here) {
      for (const u of c.store.talk(c.id).unsent) await c.store.deliver(c.id, u.nonce)
      tell()
    }
    for (const c of here) {
      while (c.inbox.length) hear(c, 0)
      c.store.connected()
      await settle()
      while (c.store.talk(c.id).low) await c.store.older(c.id)
    }

    const truth = [...server.rows.values()].sort((x, y) => x.seq - y.seq).map((m) => [m.seq, m.rev, m.content])
    for (const c of here) {
      const t = c.store.talk(c.id)
      const mine = [...t.rows.values()].sort((x, y) => x.seq - y.seq).map((m) => [m.seq, m.rev, m.content])
      expect(mine, `history ${seed}, ${c.id}`).toEqual(truth)
      expect(t.unsent, `history ${seed}, ${c.id}`).toEqual([])
      expect([...server.rows.values()].filter((m) => m.author.id === c.id), `history ${seed}, ${c.id}`).toHaveLength(written.get(c.id)!)
    }
  }
}, 120_000)
