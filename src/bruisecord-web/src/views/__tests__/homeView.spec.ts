// The home page: friends, Active Now, and + for a new server. Only the connection, the call and the server's answers are fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'

import type { FriendDto } from '@/lib/api'
import { watchSession } from '@/lib/session'
import { useAuthStore } from '@/stores/auth'
import { useInviteStore } from '@/stores/invite'
import { useMessagesStore } from '@/stores/messages'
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

beforeEach(() => {
  setActivePinia(createPinia())
  h.handlers.clear()
  friends = []
  answers = null
  created = []
  vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) })
    if (path === '/api/friends') {
      const now = friends
      if (answers) await new Promise<void>((r) => answers!.push(r))
      return now ? reply(200, now) : reply(500, { detail: 'down' })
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

async function open({ role = 'Member', ready = true, voiceStates = [] as unknown[], guilds = ['g1', 'g2'] } = {}) {
  useAuthStore().user = { id: 'me', username: 'me', status: 'Online', instanceRole: role } as never
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'home', component: HomeView, meta: { requiresAuth: true } },
      { path: '/guild/:guildId', name: 'guild', component: { template: '<i/>' }, meta: { requiresAuth: true } },
      { path: '/login', name: 'login', component: { template: '<i/>' } },
    ],
  })
  watchSession(router)
  await router.push('/')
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

  it('has no message or call button yet', async () => {
    friends = [friend('ann')]
    const { w } = await open()
    expect(w.get('[data-friend=ann]').findAll('button')).toHaveLength(0)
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
    useAuthStore().user = null
    useAuthStore().user = { id: 'other', username: 'other', status: 'Online' } as never
    answers.splice(0).forEach((go) => go())
    await flushPromises()
    expect(names()).toEqual([])
    expect(w.text()).not.toContain('secret')
    expect(useMessagesStore().talks).toEqual({})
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
