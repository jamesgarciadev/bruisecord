// The call button and the call area of a conversation. Only the call itself is fake; stores/voice.switching.test.ts has the real one.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, reactive } from 'vue'

import ConversationPage from '@/components/conversations/ConversationPage.vue'
import type { ConversationDto } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore } from '@/stores/friends'
import { useGuildsStore } from '@/stores/guilds'

const h = vi.hoisted(() => ({ voice: {} as Record<string, unknown>, join: vi.fn<(id: string, joinOnly?: boolean) => void>(), leave: vi.fn<() => void>() }))
vi.mock('@/stores/voice', () => ({ useVoiceStore: () => h.voice }))
vi.mock('vue-router', () => ({ useRouter: () => ({ replace: () => undefined }) }))

const person = (id: string) => ({ id, username: id, displayName: null, avatarKey: null })
const talk = (people: string[], over: Partial<ConversationDto> = {}): ConversationDto => ({
  id: 'c', rev: 1, kind: 'group', name: null, creatorId: 'me', people: people.map(person), createdAt: '2027-01-01T00:00:00Z', last: null, ...over,
})
const inCall = (userId: string, channelId = 'c'): void => {
  useGuildsStore().voiceStates[userId] = { userId, channelId } as never
}

let friends: string[]
beforeEach(() => {
  setActivePinia(createPinia())
  h.join.mockReset()
  h.leave.mockReset()
  h.voice = reactive({ status: 'idle', channelId: null, participants: [], unanswered: null, inRoom: false, warnMsg: '', soundLocked: false, join: h.join, leave: h.leave })
  friends = ['ann']
  useAuthStore().user = { id: 'me', username: 'me' } as never
  vi.stubGlobal('fetch', async (path: string) => ({
    ok: true, status: 200, statusText: '',
    text: async () => JSON.stringify(path === '/api/friends' ? friends.map((id) => ({ ...person(id), presence: 'Online' })) : { rev: 0, more: false, reset: false, messages: [] }),
  }))
})
enableAutoUnmount(afterEach)

async function open(c: ConversationDto) {
  useConversationsStore().updated(c)
  await useFriendsStore().load()
  const w = mount(ConversationPage, { props: { conversationId: 'c' }, attachTo: document.body })
  await flushPromises()
  const button = () => w.find('[data-call-button]')
  return { w, button, label: () => (button().exists() ? button().text() : null), area: () => w.find('[data-call]') }
}
const PRIVATE = talk(['ann', 'me'], { kind: 'private', creatorId: null })

describe('the call button', () => {
  it.each([['private', PRIVATE], ['group', talk(['ann', 'me', 'bob'])]])('calls, or joins once someone is in it: %s', async (_, c) => {
    const { button, label } = await open(c)
    expect(label()).toBe('Call')
    await button().trigger('click')
    expect(h.join.mock.calls).toEqual([['c', false]])
    inCall('ann')
    await nextTick()
    expect(label()).toBe('Join call')
    await button().trigger('click')
    expect(h.join.mock.calls[1]).toEqual(['c', true])
  })

  it('does not join for someone in another call, for you on another device, or for someone who is not in here', async () => {
    const { label } = await open(talk(['ann', 'me']))
    inCall('ann', 'other')
    inCall('me')
    inCall('stranger')
    await nextTick()
    expect(label()).toBe('Call')
  })

  it('is not there where you may not write, alone in a group, or in this call', async () => {
    friends = []
    const closed = await open(PRIVATE)
    inCall('ann')
    await nextTick()
    expect(closed.label()).toBeNull()
    closed.w.unmount()
    setActivePinia(createPinia())
    useAuthStore().user = { id: 'me', username: 'me' } as never
    const alone = await open(talk(['me']))
    expect(alone.label()).toBeNull()
    useConversationsStore().updated(talk(['me', 'ann'], { rev: 2 })) // you needn't be friends in a group
    await nextTick()
    expect(alone.label()).toBe('Call')
    Object.assign(h.voice, { channelId: 'c', status: 'connecting', inRoom: true })
    await nextTick()
    expect(alone.label()).toBeNull()
  })

  it('says that it leaves the call you are in', async () => {
    Object.assign(h.voice, { channelId: 'other', status: 'connected', inRoom: true })
    const { label } = await open(PRIVATE)
    expect(label()).toBe('Leave call and start one here')
    inCall('ann')
    await nextTick()
    expect(label()).toBe('Leave call and join this one')
  })
})

describe('the call area', () => {
  const participant = (identity: string, isYou = false) => ({ sid: identity, identity, name: identity, isYou, speaking: false, micMuted: false, moderatorMuted: false })

  it('is not there without a call', async () => {
    expect((await open(PRIVATE)).area().exists()).toBe(false)
  })

  it('shows who is in it to someone who is not, and nothing to leave', async () => {
    const { w, area } = await open(talk(['ann', 'me', 'bob', 'cat']))
    inCall('ann')
    inCall('cat')
    await nextTick()
    expect(area().text()).toBe('In the call: ann, cat')
    expect(area().findAll('button')).toHaveLength(0)
    expect(w.find('textarea').exists()).toBe(true)
  })

  it('shows who is in it with you, without Lock In, and Leave call; the messages stay', async () => {
    Object.assign(h.voice, { channelId: 'c', status: 'connected', inRoom: true, participants: [participant('me', true), participant('ann')] })
    const { w, area } = await open(PRIVATE)
    expect(area().findAll('[data-name]').map((n) => n.text())).toEqual(['me', 'ann'])
    expect(area().text()).not.toContain('Lock In')
    // The list scrolls within a height of its own, and what matters is outside it.
    const list = area().get('.overflow-y-auto')
    expect(list.classes().some((c) => c.startsWith('max-h-'))).toBe(true)
    expect(list.text()).not.toContain('Leave call')
    expect(w.find('textarea').exists()).toBe(true)
    await area().findAll('button').find((b) => b.text() === 'Leave call')!.trigger('click')
    expect(h.leave).toHaveBeenCalledOnce()
  })

  it.each([['connecting', 'Connecting…'], ['reconnecting', 'Reconnecting…']])('says when it is %s, and can be left then too', async (status, text) => {
    Object.assign(h.voice, { channelId: 'c', status, inRoom: true, unanswered: 'waiting' })
    const { area } = await open(PRIVATE)
    expect(area().get('[data-call-state]').text()).toBe(text)
    expect(area().text()).toContain('Leave call')
  })
})
