// Who is in which conversation, with notices late or in the wrong order (docs/messages-design.md, 2.3, rule 10).
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { ConversationDto, MessageDto } from '@/lib/api'
import { useConversationsStore } from '@/stores/conversations'

const h = vi.hoisted(() => ({ list: [] as unknown[], waiting: null as Array<() => void> | null, calls: 0 }))
vi.mock('@/lib/api', async (orig) => ({
  ...(await orig<typeof import('@/lib/api')>()),
  api: {
    conversations: async () => {
      h.calls++
      const now = h.list
      if (h.waiting) await new Promise<void>((r) => h.waiting!.push(r))
      return now
    },
    openPrivate: async () => {
      if (h.waiting) await new Promise<void>((r) => h.waiting!.push(r))
      return group(0, 'x', { kind: 'private' })
    },
  },
}))

const person = (id: string) => ({ id, username: id, displayName: null, avatarKey: null })
const group = (rev: number, name: string | null = null, over: Partial<ConversationDto> = {}): ConversationDto => ({
  id: 'g', rev, kind: 'group', name, creatorId: 'ann', people: [person('ann'), person('me')], createdAt: '2026-12-31T10:00:00Z', last: null, ...over,
})
const message = (seq: number, rev: number, content = `m${seq}`): MessageDto => ({
  id: `m${seq}`, conversationId: 'g', seq, rev, nonce: `n${seq}`, content, author: person('ann'), createdAt: '2026-12-31T11:00:00Z',
  editedAt: null, isDeleted: false, event: null, target: null,
})

let store: ReturnType<typeof useConversationsStore>
beforeEach(() => {
  setActivePinia(createPinia())
  store = useConversationsStore()
  h.list = []
  h.waiting = null
  h.calls = 0
})
const flush = () => new Promise((r) => setTimeout(r))
const answer = async (n = 0) => {
  h.waiting!.splice(n, 1)[0]!()
  await flush()
}

describe('notices in the wrong order', () => {
  it('a late "updated" does not bring back a group that you left', () => {
    store.updated(group(1))
    store.removed('g', 3)
    store.updated(group(2, 'late'))
    expect(store.list).toEqual([])
    store.updated(group(4, 'back'))
    expect(store.find('g')?.name).toBe('back')
  })

  it('a late "removed" does not hide a group that you were just added to again', () => {
    store.updated(group(1))
    store.updated(group(4))
    store.removed('g', 3)
    expect(store.find('g')).not.toBeNull()
  })

  it('remembers a removal that came before the group was known at all', () => {
    store.removed('g', 3)
    store.updated(group(2))
    expect(store.list).toEqual([])
  })

  it('a late name does not replace a newer one, and the newest message stays', () => {
    store.updated(group(1))
    store.heard(message(1, 2))
    store.updated(group(4, 'new'))
    store.updated(group(3, 'old'))
    expect(store.find('g')).toMatchObject({ name: 'new', last: { content: 'm1' } })
  })
})

describe('the list', () => {
  it('does not undo what was heard while it was on its way', async () => {
    store.updated(group(1))
    h.list = [group(1)]
    h.waiting = []
    void store.load()
    store.removed('g', 2)
    await answer()
    expect(store.list).toEqual([])

    h.list = []
    void store.load()
    store.updated(group(3))
    await answer()
    expect(store.find('g')).not.toBeNull()

    h.list = [group(3, null, { last: message(1, 3) })]
    void store.load()
    store.heard(message(2, 4))
    await answer()
    expect(store.find('g')?.last?.content).toBe('m2')
  })

  it('keeps a group that you were removed from and added to again meanwhile', async () => {
    store.updated(group(1))
    h.waiting = []
    void store.load() // read while you were out
    store.removed('g', 2)
    store.updated(group(3))
    await answer()
    expect(store.find('g')).not.toBeNull()
  })

  it('drops what is gone, but not a private one without messages that is open', async () => {
    store.updated(group(1))
    store.updated(group(0, null, { id: 'p', kind: 'private' }))
    await store.load()
    expect(store.list.map((c) => c.id)).toEqual(['p'])
  })

  it('forgets a message that went with its account, also when its notice comes late', async () => {
    store.updated(group(1))
    store.heard(message(1, 2))
    store.heard(message(2, 3, 'hers'))
    h.list = [group(4, null, { last: message(1, 2) })]
    await store.load()
    expect(store.find('g')?.last?.content).toBe('m1')
    store.heard(message(2, 3, 'hers'))
    expect(store.find('g')?.last?.content).toBe('m1')
  })

  it('keeps the answer to the newest question', async () => {
    h.waiting = []
    h.list = [group(1, 'first')]
    void store.load()
    h.list = [group(2, 'second')]
    void store.load()
    await answer(1)
    await answer()
    expect(store.find('g')?.name).toBe('second')
  })

  it('is asked for when a message comes from a conversation it does not know', async () => {
    h.list = [group(5, null, { last: message(1, 5) })]
    store.heard(message(1, 5))
    await flush()
    expect(store.find('g')?.last?.content).toBe('m1')
    store.removed('g', 7)
    store.heard(message(2, 6)) // from before the removal
    expect(h.calls).toBe(1)
  })

  it('shows changes to the newest message, not to older ones', () => {
    store.updated(group(1))
    store.heard(message(2, 3))
    store.heard(message(1, 4, 'older, changed'))
    expect(store.find('g')?.last?.content).toBe('m2')
    store.heard(message(2, 5, 'changed'))
    store.heard(message(2, 3))
    expect(store.find('g')?.last?.content).toBe('changed')
  })
})

it('never shows one account the conversations of another, also when an answer comes late', async () => {
  h.list = [group(1)]
  h.waiting = []
  void store.load()
  const opening = store.openPrivate('x').catch((err: Error) => err.message)
  store.clear()
  await answer()
  await answer()
  expect(await opening).toBe('Signed out.')
  expect(store.list).toEqual([])
})
