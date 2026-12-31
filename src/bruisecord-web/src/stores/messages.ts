import { defineStore } from 'pinia'
import { ref } from 'vue'

import { api, ApiError, type MessageDto } from '@/lib/api'

/** On its way, or it failed. The nonce stays the same when trying again, so it can't arrive twice. */
export interface Unsent {
  nonce: string
  text: string
  failed: string | null
}
export interface Talk {
  /** By place. */
  rows: Map<number, MessageDto>
  /** Everything up to this change is in `rows`. */
  rev: number
  /** The oldest place that is loaded; 0 when there is nothing older; null before the first page. */
  low: number | null
  failed: boolean
  loadingOlder: boolean
  unsent: Unsent[]
  /** Typed but not sent; survives changing channels. */
  draft: string
}

const TIMEOUT = 15_000
const RETRY = 5_000

/**
 * Keeps conversations the same as on the server (docs/messages-design.md, 2.3), although notices can be lost, late, or come
 * twice. Everything that changes one conversation waits for the thing before it, also for an answer that is on its way.
 */
export const useMessagesStore = defineStore('messages', () => {
  const talks = ref<Record<string, Talk>>({})
  /** The one on the screen. Only this one follows the notices; the others catch up when they are opened. */
  let shown: string | null = null
  /** Goes up when signing out: answers for the last account are dropped. */
  let account = 0
  let reading = new Map<string, Promise<void>>()
  let sending = new Map<string, Promise<void>>()
  let retry: ReturnType<typeof setTimeout> | undefined

  function talk(id: string): Talk {
    if (!talks.value[id])
      talks.value[id] = { rows: new Map(), rev: 0, low: null, failed: false, loadingOlder: false, unsent: [], draft: '' }
    return talks.value[id] // read back, so that it is the one Vue watches
  }

  function after(line: Map<string, Promise<void>>, id: string, work: () => Promise<void>): Promise<void> {
    const mine = account
    const run = (line.get(id) ?? Promise.resolve()).then(async () => {
      if (mine === account) await work()
    })
    line.set(id, run)
    return run
  }

  /** An answer that never comes must not hold up the rest. */
  async function answer<T>(request: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const mine = account
    try {
      const result = await Promise.race([
        request,
        new Promise<never>((_, no) => {
          timer = setTimeout(() => no(new Error('The server is not answering.')), TIMEOUT)
        }),
      ])
      if (mine !== account) throw new Error('Signed out.')
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  // ---- reading ----

  function read(id: string, work: (t: Talk) => Promise<void>): Promise<void> {
    return after(reading, id, async () => {
      const mine = account
      const t = talk(id)
      try {
        await work(t)
        t.failed = false
      } catch (e) {
        if (mine !== account) return
        t.failed = true
        if (id !== shown || (e instanceof ApiError && e.status === 404)) return
        clearTimeout(retry)
        retry = setTimeout(() => {
          if (mine === account && id === shown) void sync(id)
        }, RETRY)
      }
    })
  }

  function put(t: Talk, m: MessageDto): void {
    t.unsent = t.unsent.filter((u) => u.nonce !== m.nonce)
    // Older than what is loaded: it is read fresh when that part is loaded.
    if (t.low === null || m.seq < t.low) return
    // A page can be newer than `rev`, and then a notice brings something older.
    if ((t.rows.get(m.seq)?.rev ?? 0) <= m.rev) t.rows.set(m.seq, m)
  }

  async function reload(id: string, t: Talk): Promise<void> {
    const page = await answer(api.messages(id))
    t.rows = new Map()
    t.low = page.more ? Math.min(...page.messages.map((m) => m.seq)) : 0
    t.rev = page.rev
    page.messages.forEach((m) => put(t, m))
  }

  async function catchUp(id: string, t: Talk): Promise<void> {
    const changes = await answer(api.messageChanges(id, t.rev))
    if (changes.reset) return reload(id, t)
    changes.messages.forEach((m) => put(t, m))
    t.rev = changes.rev
  }

  const sync = (id: string): Promise<void> => read(id, (t) => (t.low === null ? reload(id, t) : catchUp(id, t)))

  async function take(t: Talk, m: MessageDto): Promise<void> {
    if (t.low === null || m.rev <= t.rev) return // it is already in, or was removed since
    if (m.rev > t.rev + 1) return catchUp(m.conversationId, t) // something was missed
    put(t, m)
    t.rev = m.rev
  }

  function open(id: string): void {
    shown = id
    talk(id)
    void sync(id)
  }
  function close(id: string): void {
    if (shown === id) shown = null
  }
  /** After every new connection: notices may have been missed. */
  function connected(): void {
    if (shown) void sync(shown)
  }
  function notice(m: MessageDto): void {
    if (m.conversationId === shown) void read(m.conversationId, (t) => take(t, m))
  }
  function reset(id: string): void {
    if (id === shown) void sync(id)
  }

  function older(id: string): Promise<void> {
    const t = talk(id)
    if (!t.low || t.loadingOlder) return Promise.resolve()
    t.loadingOlder = true
    return read(id, async () => {
      if (!t.low) return // loaded again meanwhile
      const page = await answer(api.messages(id, t.low))
      t.low = page.more ? Math.min(...page.messages.map((m) => m.seq)) : 0
      page.messages.forEach((m) => put(t, m))
    }).finally(() => (t.loadingOlder = false))
  }

  // ---- writing ----

  function send(id: string, text: string): Promise<void> {
    const nonce = crypto.randomUUID()
    talk(id).unsent.push({ nonce, text, failed: null })
    return deliver(id, nonce)
  }

  /** One after the other, so that they arrive in the order they were written. */
  function deliver(id: string, nonce: string): Promise<void> {
    const find = (): Unsent | undefined => talk(id).unsent.find((u) => u.nonce === nonce)
    const first = find()
    if (first) first.failed = null
    return after(sending, id, async () => {
      const u = find()
      if (!u) return
      const mine = account
      try {
        const m = await answer(api.sendMessage(id, nonce, u.text))
        await read(id, async (t) => {
          await take(t, m)
          if (t.low !== null) t.unsent = t.unsent.filter((x) => x.nonce !== nonce)
        })
      } catch (e) {
        const still = mine === account ? find() : undefined
        if (still) still.failed = e instanceof Error ? e.message : 'It was not sent.'
      }
    })
  }

  function forget(id: string, nonce: string): void {
    const t = talk(id)
    t.unsent = t.unsent.filter((u) => u.nonce !== nonce)
  }

  async function edit(id: string, messageId: string, text: string): Promise<void> {
    const m = await answer(api.editMessage(id, messageId, text))
    await read(id, (t) => take(t, m))
  }
  async function remove(id: string, messageId: string): Promise<void> {
    await answer(api.deleteMessage(id, messageId))
    await sync(id)
  }

  /** Signed out: the next account must not see any of this. */
  function clear(): void {
    account++
    shown = null
    clearTimeout(retry)
    reading = new Map()
    sending = new Map()
    talks.value = {}
  }

  return { talks, talk, open, close, connected, notice, reset, older, send, deliver, forget, edit, remove, clear }
})
