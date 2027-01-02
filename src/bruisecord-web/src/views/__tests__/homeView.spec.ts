// The home page: friends, Active Now, and + for a new server. Only the connection, the call and the server's answers are fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'

import type { ConversationDto, FriendDto, MessageDto } from '@/lib/api'
import { watchSession } from '@/lib/session'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useInviteStore } from '@/stores/invite'
import { useMessagesStore } from '@/stores/messages'
import { useNoticesStore } from '@/stores/notices'
import HomeView from '@/views/HomeView.vue'

const h = vi.hoisted(() => ({ handlers: new Map<string, (p: unknown) => void>() }))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h,
  disconnectGateway: async () => undefined,
  gateway: {},
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    h.handlers.set(name, fn)
    return () => h.handlers.delete(name)
  },
}))
vi.mock('@/stores/voice', () => ({
  useVoiceStore: () => ({ status: 'idle', channelId: null, participants: [], lastLeft: null, inRoom: false, leave: () => {} }),
}))

const friend = (id: string, presence = 'Online', over: Partial<FriendDto> = {}): FriendDto =>
  ({ id, username: id, displayName: null, avatarKey: null, presence, ...over })
const channel = (id: string, guildId: string, name: string) => ({ id, guildId, type: 'voice', name, position: 0, parentId: null })
const inVoice = (userId: string, channelId: string, guildId = 'g1') => ({ userId, guildId, channelId })
const send = (name: string, payload: unknown) => h.handlers.get(name)!(payload)

let friends: FriendDto[] | null
let answers: Array<() => void> | null
let created: unknown[]
let talks: ConversationDto[]
let asked: Array<[string, string, unknown]>

beforeEach(() => {
  setActivePinia(createPinia())
  h.handlers.clear()
  friends = []
  answers = null
  created = []
  talks = []
  asked = []
  vi.stubGlobal('confirm', () => true)
  vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) })
    if (path === '/api/friends') {
      const now = friends
      if (answers) await new Promise<void>((r) => answers!.push(r))
      return now ? reply(200, now) : reply(500, { detail: 'down' })
    }
    if (path.startsWith('/api/conversations')) {
      const [, , , id, what] = path.split('?')[0]!.split('/')
      if (init.method !== 'GET') asked.push([init.method, path, init.body && JSON.parse(init.body)])
      if (what === 'messages' || what === 'changes') return reply(200, { rev: 0, more: false, reset: false, messages: [] })
      if (!id) return reply(200, talks.filter((c) => c.kind === 'group' || c.last))
      if (init.method === 'DELETE') return { ok: true, status: 204, statusText: '', text: async () => '' }
      const c = talks.find((t) => t.id === (id === 'private' ? 'p' : id === 'groups' ? 'new' : id))
      return c ? reply(200, c) : reply(404, { detail: 'Not found.' })
    }
    if (path === '/api/guilds' && init.method === 'POST') {
      const body = JSON.parse(init.body!) as { name: string }
      created.push(body)
      return body.name === 'bad' ? reply(400, { detail: 'Not that name.' }) : reply(200, { id: 'new', name: body.name, iconKey: null, ownerId: 'me' })
    }
    return reply(200, [])
  })
})
enableAutoUnmount(afterEach)
afterEach(() => {
  document.body.innerHTML = ''
  vi.useRealTimers()
})

const person = (id: string) => ({ id, username: id, displayName: null, avatarKey: null })
const talk = (id: string, people: string[], over: Partial<ConversationDto> = {}): ConversationDto => ({
  id, rev: 1, kind: 'group', name: null, creatorId: people[0]!, people: people.map(person), createdAt: '2026-12-31T10:00:00Z', last: null, ...over,
})
const said = (id: string, who: string, content: string, minute = 0): MessageDto => ({
  id: `${id}${minute}`, conversationId: id, seq: minute + 1, rev: minute + 1, nonce: `${id}${minute}`, author: person(who), content,
  createdAt: `2026-12-31T11:0${minute}:00Z`, editedAt: null, isDeleted: false, event: null, target: null,
})

async function open({ at = '/', role = 'Member', ready = true, voiceStates = [] as unknown[], guilds = ['g1', 'g2'] } = {}) {
  useAuthStore().user = { id: 'me', username: 'me', status: 'Online', instanceRole: role } as never
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: HomeView, meta: { requiresAuth: true } },
      { path: '/messages/:conversationId', name: 'conversation', component: HomeView, meta: { requiresAuth: true } },
      { path: '/guild/:guildId', name: 'guild', component: { template: '<i/>' }, meta: { requiresAuth: true } },
      { path: '/login', name: 'login', component: { template: '<i/>' } },
    ],
  })
  watchSession(router)
  await router.push(at)
  const w = mount(HomeView, { global: { plugins: [router], stubs: { VoiceSettingsPane: true } }, attachTo: document.body })
  await flushPromises()
  if (ready) {
    send('ready', {
      guilds: guilds.map((id) => ({ id, name: `Server ${id}`, iconKey: null, ownerId: 'x' })),
      channels: [channel('v1', 'g1', 'Lounge'), channel('v2', 'g2', 'Dota')], presences: [], lockIns: [], voiceStates,
    })
    await flushPromises()
  }
  const names = () => w.findAll('[data-friend]').map((f) => f.attributes('data-friend'))
  const tab = async (name: string) => {
    await w.findAll('[role=tab]').find((t) => t.text().startsWith(name))!.trigger('click')
  }
  const press = async (text: string) => {
    const b = [...document.body.querySelectorAll('button')].find((x) => x.textContent?.trim() === text)
    if (!b) throw new Error(`no button "${text}"`)
    b.click()
    await flushPromises()
  }
  return { w, router, names, tab, press, status: (id: string) => w.get(`[data-friend=${id}] [data-status]`).text() }
}

describe('friends', () => {
  it('starts with who is online, and shows everyone under All', async () => {
    friends = [friend('dan', 'Offline'), friend('bob', 'DoNotDisturb'), friend('ann')]
    const { names, tab, status } = await open()
    expect(names()).toEqual(['ann', 'bob'])
    expect([status('ann'), status('bob')]).toEqual(['Online', 'Do Not Disturb'])
    await tab('All')
    expect(names()).toEqual(['ann', 'bob', 'dan'])
    expect(status('dan')).toBe('Offline')
  })

  it('finds them by display name and username', async () => {
    friends = [friend('ann', 'Online', { displayName: 'Queen' }), friend('bob', 'Online', { displayName: 'King' })]
    const { w, names } = await open()
    const search = w.get('input[type=search]')
    await search.setValue(' QUEEN ')
    expect(names()).toEqual(['ann'])
    await search.setValue('bob')
    expect(names()).toEqual(['bob'])
    await search.setValue('zzz')
    expect(names()).toEqual([])
    expect(w.text()).toContain('Nobody found')
  })

  it('follows them coming online and going', async () => {
    friends = [friend('ann', 'Offline')]
    const { w, names } = await open()
    expect(names()).toEqual([])
    expect(w.text()).toContain('Nobody is online right now')
    send('presence.updated', { userId: 'ann', presence: 'Idle', customStatusText: null })
    await flushPromises()
    expect(names()).toEqual(['ann'])
  })

  it('asks again, once, when people join or leave a server', async () => {
    const { names } = await open()
    vi.useFakeTimers()
    friends = [friend('ann')]
    for (let i = 0; i < 5; i++) send('guild.member.added', { guildId: 'g1', userId: `x${i}` })
    await vi.advanceTimersByTimeAsync(1000)
    expect(names()).toEqual(['ann'])
  })

  it('says In voice only for a channel you can see, and never about someone who looks offline', async () => {
    friends = [friend('ann'), friend('bob'), friend('cat', 'Offline')]
    const { w, tab, status } = await open({ voiceStates: [inVoice('ann', 'v1'), inVoice('bob', 'elsewhere', 'g9'), inVoice('cat', 'v1')] })
    await tab('All')
    expect([status('ann'), status('bob'), status('cat')]).toEqual(['In voice', 'Online', 'Offline'])
    expect(w.get('[data-active-now]').text()).not.toContain('cat')
  })

  it('says In voice for the call of a conversation you share, but not which, and never about someone who looks offline', async () => {
    friends = ['ann', 'bob', 'dan', 'eve'].map((id) => friend(id)).concat(friend('cat', 'Offline'))
    talks = [talk('g', ['me', 'ann', 'cat', 'eve']), talk('h', ['me', 'bob', 'dan'])]
    const call = (userId: string, channelId: string | null) => ({ userId, guildId: null, channelId, conversationId: 'g' })
    const { w, tab, status } = await open({ voiceStates: [call('ann', 'g'), call('cat', 'g'), call('bob', 'elsewhere'), call('dan', 'g')] })
    await tab('All')
    expect(['ann', 'bob', 'cat', 'dan', 'eve'].map(status)).toEqual(['In voice', 'Online', 'Offline', 'Online', 'Online'])
    expect(w.get('[data-active-now]').text()).toContain('Nobody is in a voice channel')
    send('voice.state.updated', call('ann', null))
    send('voice.state.updated', call('eve', 'g'))
    await flushPromises()
    expect([status('ann'), status('eve')]).toEqual(['Online', 'In voice'])
    send('conversation.removed', { conversationId: 'g', rev: 5 })
    await flushPromises()
    expect(status('eve')).toBe('Online')
  })

  it('does not say that someone is still in a call who left it while you were out of the group', async () => {
    friends = [friend('ann')]
    talks = [talk('g', ['me', 'ann'])]
    const { status } = await open({ voiceStates: [{ userId: 'ann', guildId: null, channelId: 'g', conversationId: 'g' }] })
    expect(status('ann')).toBe('In voice')
    send('conversation.removed', { conversationId: 'g', rev: 5 })
    send('conversation.updated', talk('g', ['me', 'ann'], { rev: 6 }))
    await flushPromises()
    expect(status('ann')).toBe('Online')
  })

  it('can be written to, and called with the button next to it (friendCards.spec.ts)', async () => {
    friends = [friend('ann')]
    talks = [talk('p', ['ann', 'me'], { kind: 'private', rev: 0, creatorId: null })]
    const { w, router } = await open()
    expect(w.get('[data-friend=ann]').findAll('button').map((b) => b.attributes('title'))).toEqual(['Message ann', 'Call ann'])
    await w.get('[data-friend=ann] button').trigger('click')
    await flushPromises()
    expect(asked).toEqual([['POST', '/api/conversations/private/ann', undefined]])
    expect(router.currentRoute.value.path).toBe('/messages/p')
    expect(w.get('h1').text()).toBe('ann')
    expect(w.find('textarea[name=message]').exists()).toBe(true)
  })
})

describe('no list', () => {
  it('says how to begin; making codes only for those who may', async () => {
    const member = await open()
    expect(member.w.text()).toContain('No friends yet')
    expect(member.w.text()).not.toContain('Connect a friend')
    member.w.unmount()
    setActivePinia(createPinia())
    const owner = await open({ role: 'Owner' })
    await owner.press('Connect a friend')
    expect(owner.w.text()).toContain('Make a code') // really that page of the settings
  })

  it('does not say there are none while still loading, or when it failed', async () => {
    answers = []
    const { w } = await open()
    expect(w.text()).not.toContain('No friends yet')
    friends = null
    answers.splice(0).forEach((go) => go())
    answers = null
    await flushPromises()
    w.unmount()
    setActivePinia(createPinia())
    const second = await open()
    expect(second.w.text()).toContain("Couldn't load your friends")
    expect(second.w.text()).not.toContain('No friends yet')
    friends = [friend('ann')]
    await second.press('Try again')
    expect(second.names()).toEqual(['ann'])
  })

  it('never shows one account the friends of another, also when an answer comes late', async () => {
    answers = []
    friends = [friend('secret')]
    const { w, names } = await open({ ready: false })
    useMessagesStore().talk('c').draft = 'secret'
    useConversationsStore().updated(talk('secret', ['secret', 'me']))
    useAuthStore().user = null
    useAuthStore().user = { id: 'other', username: 'other', status: 'Online' } as never
    answers.splice(0).forEach((go) => go())
    await flushPromises()
    expect(names()).toEqual([])
    expect(w.text()).not.toContain('secret')
    expect(useMessagesStore().talks).toEqual({})
    expect(useConversationsStore().list).toEqual([])
  })
})

describe('Active Now', () => {
  it('shows who is in which voice channel, and opens that server without joining', async () => {
    friends = [friend('ann'), friend('bob'), friend('cat')]
    const { w, router } = await open({ voiceStates: [inVoice('ann', 'v2', 'g2'), inVoice('bob', 'v2', 'g2'), inVoice('me', 'v1')] })
    const rooms = w.findAll('[data-active-now] button')
    expect(rooms).toHaveLength(1) // yours has no friends in it
    expect(rooms[0]!.text()).toMatch(/Dota.*Server g2.*ann.*bob/s)
    await rooms[0]!.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/guild/g2')
  })

  it('says so when it is quiet', async () => {
    const { w } = await open()
    expect(w.get('[data-active-now]').text()).toContain('Nobody is in a voice channel')
  })
})

describe('private conversations and groups', () => {
  const rows = (w: { findAll: (s: string) => Array<{ attributes: (n: string) => string | undefined }> }) => w.findAll('[data-conversation]').map((c) => c.attributes('data-conversation'))

  it('lists them newest first, and follows new messages', async () => {
    talks = [talk('p', ['ann', 'me'], { kind: 'private', last: said('p', 'ann', 'hello', 2) }), talk('g', ['me', 'bob', 'cat'], { last: said('g', 'me', 'mine', 1) })]
    const { w } = await open()
    expect(rows(w)).toEqual(['p', 'g'])
    expect(w.get('[data-conversation=p]').text()).toMatch(/ann.*hello/s)
    expect(w.get('[data-conversation=g]').text()).toMatch(/bob, cat.*You: mine/s)
    send('message.created', said('g', 'bob', 'newest', 5))
    await flushPromises()
    expect(rows(w)).toEqual(['g', 'p'])
    expect(w.get('[data-conversation=g]').text()).toContain('newest')
  })

  it('says who called, and how long once it is over', async () => {
    const line = (content: string, rev: number) => ({ ...said('g', 'bob', content, 1), event: 'call', rev })
    talks = [talk('g', ['me', 'bob'], { last: line('', 2) as MessageDto })]
    const { w } = await open()
    const shown = () => w.get('[data-conversation=g] .text-xs').text()
    expect(shown()).toBe('bob started a call')
    send('message.updated', line('0', 3))
    await flushPromises()
    expect(shown()).toBe('bob started a call. It lasted 0 sec')
    send('message.updated', line('3723', 4))
    await flushPromises()
    expect(shown()).toBe('bob started a call. It lasted 1 h 2 min 3 sec')
  })

  it('says at the top of each who can read it', async () => {
    talks = [talk('p', ['ann', 'me'], { kind: 'private' }), talk('g', ['me', 'bob'])]
    for (const id of ['p', 'g']) {
      const { w } = await open({ at: `/messages/${id}` })
      expect(w.get('[data-who-can-read]').text()).toContain('Whoever runs this server can also read it')
      w.unmount()
    }
  })

  it('does not offer to write to someone who is no friend any more', async () => {
    friends = [friend('bob')]
    talks = [talk('p', ['ann', 'me'], { kind: 'private', last: said('p', 'ann', 'x') }), talk('g', ['me', 'ann'])]
    const { w, router } = await open({ at: '/messages/p' })
    expect(w.find('textarea').exists()).toBe(false)
    expect(w.text()).toContain("You can't write to each other now")
    await router.push('/messages/g') // in a group you needn't all be friends
    await flushPromises()
    expect(w.find('textarea').exists()).toBe(true)
  })

  it('goes home when you are removed, and says so; a late notice does not bring it back', async () => {
    talks = [talk('g', ['ann', 'me'], { name: 'Film', rev: 3 })]
    const { w, router } = await open({ at: '/messages/g' })
    talks = []
    send('conversation.removed', { conversationId: 'g', rev: 5 })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    expect(useNoticesStore().text).toContain('Film')
    send('conversation.updated', talk('g', ['ann', 'me'], { rev: 4 }))
    await flushPromises()
    expect(rows(w)).toEqual([])
  })

  it('goes home from an address that is not yours', async () => {
    const { router } = await open({ at: '/messages/nope' })
    expect(router.currentRoute.value.path).toBe('/')
    expect(useNoticesStore().text).toContain('not available')
  })

  it('leaves without a message about being removed', async () => {
    talks = [talk('g', ['ann', 'me'])]
    const { w, router } = await open({ at: '/messages/g' })
    await w.get('button[title="Leave group"]').trigger('click')
    expect(asked).toEqual([['DELETE', '/api/conversations/g/members/me', undefined]])
    send('conversation.removed', { conversationId: 'g', rev: 5 })
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/')
    expect(useNoticesStore().text).toBe('')
  })

  it('lets only whoever made it remove people; everyone can rename it', async () => {
    talks = [talk('mine', ['me', 'ann']), talk('hers', ['ann', 'me', 'bob'])]
    const { w, router } = await open({ at: '/messages/hers' })
    expect(w.findAll('[data-person] button')).toHaveLength(0)
    await w.get('button[title="Rename group"]').trigger('click')
    await w.get('input[name=group-name]').setValue('Film')
    await w.get('input[name=group-name]').trigger('submit')
    await router.push('/messages/mine')
    await flushPromises()
    await w.get('[data-person=ann] button').trigger('click')
    await flushPromises()
    expect(w.findAll('[data-person=me] button')).toHaveLength(0)
    expect(asked).toEqual([['PATCH', '/api/conversations/hers', { name: 'Film' }], ['DELETE', '/api/conversations/mine/members/ann', undefined]])
  })

  const pick = async (...ids: string[]) => {
    for (const id of ids) {
      document.querySelector<HTMLInputElement>(`input[type=checkbox][value="${id}"]`)!.click()
      await flushPromises()
    }
  }

  it('makes a new group from a private conversation, which stays private', async () => {
    friends = ['ann', 'bob', 'cat'].map((id) => friend(id))
    talks = [talk('p', ['ann', 'me'], { kind: 'private' }), talk('new', ['me', 'ann', 'bob'])]
    const { w, router, press } = await open({ at: '/messages/p' })
    await w.get('button[title="Add friends"]').trigger('click')
    expect(document.body.textContent).toContain('Your private messages stay between you two')
    expect(document.querySelector('input[type=checkbox][value=ann]')).toBeNull()
    await pick('bob')
    await press('Create group')
    expect(asked).toEqual([['POST', '/api/conversations/groups', { userIds: ['ann', 'bob'], name: '' }]])
    expect(router.currentRoute.value.path).toBe('/messages/new')
  })

  it('adds friends to a group, at most ten people', async () => {
    friends = 'abcdefghijkl'.split('').map((id) => friend(id))
    talks = [talk('g', ['me', 'a', 'b', 'c', 'd', 'e', 'f', 'g'])]
    const { w, press } = await open({ at: '/messages/g' })
    await w.get('button[title="Add friends"]').trigger('click')
    expect(document.body.textContent).toContain('They only see messages from now on')
    await pick('h', 'i')
    expect(document.querySelector<HTMLInputElement>('input[type=checkbox][value=j]')!.disabled).toBe(true)
    await press('Add')
    expect(asked.map((a) => a[1])).toEqual(['/api/conversations/g/members/h', '/api/conversations/g/members/i'])
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
})

describe('+ below the servers', () => {
  const plus = 'button[title="Add a server"]'

  it('comes after the servers and creates one', async () => {
    const { w, router, press } = await open()
    const rail = w.get('nav[aria-label=Servers]').findAll('button').map((b) => b.attributes('title'))
    expect(rail).toEqual(['Server g1', 'Server g2', 'Add a server'])
    await w.get(plus).trigger('click')
    const name = document.querySelector<HTMLInputElement>('input[name=server-name]')!
    name.value = 'bad'
    name.dispatchEvent(new Event('input'))
    await flushPromises()
    await press('Create')
    expect(document.body.textContent).toContain('Not that name.')
    name.value = ' Crib '
    name.dispatchEvent(new Event('input'))
    await flushPromises()
    await press('Create')
    expect(created).toEqual([{ name: 'bad' }, { name: 'Crib' }])
    expect(router.currentRoute.value.path).toBe('/guild/new')
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })

  it.each(['abc123', ' https://mist.example/invite/abc123 ', 'https://mist.example/invite/abc123/?x=1'])('joins with a code or a link: %s', async (typed) => {
    const { w, router, press } = await open()
    await w.get(plus).trigger('click')
    const code = document.querySelector<HTMLInputElement>('input[name=invite]')!
    code.value = typed
    code.dispatchEvent(new Event('input'))
    await flushPromises()
    await press('Join')
    expect(useInviteStore().code).toBe('abc123') // the window that shows the server before joining
    expect(router.currentRoute.value.path).toBe('/')
  })

  it('closes with Escape', async () => {
    const { w } = await open()
    await w.get(plus).trigger('click')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
})
