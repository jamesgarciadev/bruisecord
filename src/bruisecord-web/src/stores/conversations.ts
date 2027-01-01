import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { api, type ConversationDto, type MessageDto } from '@/lib/api'

interface Known {
  /** How new `now` is. Kept after a removal too, so that a late notice can't bring the conversation back. */
  rev: number
  /** Null: we are not in it any more. */
  now: ConversationDto | null
  /** The `rev` of the last list it came with. That list's `last` already counts every message up to here. */
  listed: number
}

/**
 * Our private conversations and groups: who is in them, and the newest message of each. Notices can come late or in the wrong
 * order, and only their `rev` shows which one is newer (docs/messages-design.md, 2.3, rule 10).
 */
export const useConversationsStore = defineStore('conversations', () => {
  const known = ref<Record<string, Known>>({})
  const loaded = ref(false)
  const failed = ref(false)
  /** Goes up with every question for the list, and when signing out. */
  let latest = 0
  let account = 0

  const time = (c: ConversationDto): number => Date.parse(c.last?.createdAt ?? c.createdAt)
  const list = computed(() =>
    Object.values(known.value).flatMap((k) => (k.now ? [k.now] : [])).sort((a, b) => time(b) - time(a)),
  )
  const find = (id: string): ConversationDto | null => known.value[id]?.now ?? null

  /** What a notice or an answer says. Those come without the newest message. */
  function updated(c: ConversationDto): void {
    const had = known.value[c.id]
    if (had && c.rev <= had.rev) return
    known.value[c.id] = { rev: c.rev, now: { ...c, last: had?.now?.last ?? null }, listed: had?.listed ?? -1 }
  }

  function removed(id: string, rev: number): void {
    const had = known.value[id]
    if (had && rev <= had.rev) return
    known.value[id] = { rev, now: null, listed: had?.listed ?? -1 }
  }

  function listed(c: ConversationDto): void {
    const heard = find(c.id)?.last
    updated(c)
    const k = known.value[c.id]!
    if (!k.now) return // removed since
    k.listed = Math.max(k.listed, c.rev)
    k.now.last = heard && heard.rev > c.rev ? heard : c.last
  }

  async function load(): Promise<void> {
    const mine = ++latest
    // A private one without messages isn't in the list, but may be open here. Judged now: its first message or call can arrive
    // before an answer that doesn't know of it yet.
    const before = Object.entries(known.value).flatMap(([id, k]) =>
      k.now && (k.now.kind === 'group' || k.now.last) ? [[id, k.rev] as const] : [],
    )
    try {
      const answer = await api.conversations()
      if (mine !== latest) return // a newer question, or another account by now
      answer.forEach(listed)
      const there = new Set(answer.map((c) => c.id))
      for (const [id, rev] of before) {
        const k = known.value[id]!
        if (!there.has(id) && k.rev === rev) k.now = null
      }
      loaded.value = true
      failed.value = false
    } catch {
      if (mine === latest) failed.value = true
    }
  }

  /** A message in one of them was written, changed or deleted. */
  function heard(m: MessageDto): void {
    const k = known.value[m.conversationId]
    if (!k?.now) {
      if (!k || m.rev > k.rev) void load() // the notice about the conversation itself was missed
      return
    }
    if (m.rev <= k.listed) return
    const last = k.now.last
    if (!last || m.seq > last.seq || (m.seq === last.seq && m.rev > last.rev)) k.now.last = m
  }

  /** Signed out: the next account must not see any of this. */
  function clear(): void {
    account++
    latest++
    known.value = {}
    loaded.value = false
    failed.value = false
  }

  // ---- changing ----

  async function take(request: Promise<ConversationDto>): Promise<string> {
    const mine = account
    const c = await request
    if (mine !== account) throw new Error('Signed out.')
    updated(c)
    return c.id
  }
  const fetch = (id: string) => take(api.conversation(id))
  const openPrivate = (userId: string) => take(api.openPrivate(userId))
  const createGroup = (userIds: string[], name: string) => take(api.createGroup(userIds, name))
  const rename = (id: string, name: string) => take(api.renameGroup(id, name))
  const add = (id: string, userId: string) => take(api.addToGroup(id, userId))
  /** Yourself: leave. The notice does the rest, on every device. */
  const remove = (id: string, userId: string) => api.removeFromGroup(id, userId)

  return { list, loaded, failed, find, load, updated, removed, heard, clear, fetch, openPrivate, createGroup, rename, add, remove }
})
