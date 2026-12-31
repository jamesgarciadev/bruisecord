// The page of a server: opening one that is gone or that we were never in, and who is online or in voice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

import type { ReadyDto } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useNoticesStore } from '@/stores/notices'
import GuildView from '@/views/GuildView.vue'
import HomeView from '@/views/HomeView.vue'

const h = vi.hoisted(() => ({ handlers: new Map<string, (p: unknown) => void>(), connection: {} }))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h.connection,
  disconnectGateway: async () => undefined,
  gateway: {},
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    h.handlers.set(name, fn)
    return () => h.handlers.delete(name)
  },
}))
const voice = vi.hoisted(() => ({ now: {} as { status: string; channelId: string | null; participants: unknown[] } }))
vi.mock('@/stores/voice', () => {
  voice.now = reactive({ status: 'idle', channelId: null, participants: [], lastLeft: null, leave: () => {} })
  return { useVoiceStore: () => voice.now }
})

const NOTICE = "That server no longer exists, or you're not in it."
const send = (name: string, payload: unknown) => h.handlers.get(name)!(payload)
const ready = (...ids: string[]) => send('ready', {
  guilds: ids.map((id) => ({ id, name: id, iconKey: null, ownerId: 'x' })), channels: [], presences: [], voiceStates: [], lockIns: [],
} as unknown as ReadyDto)

async function open(id: string) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', name: 'home', component: { template: '<i/>' } }, { path: '/guild/:guildId', name: 'guild', component: GuildView }],
  })
  await router.push(`/guild/${id}`)
  const view = shallowMount(GuildView, { global: { plugins: [router] } })
  await flushPromises()
  return { router, view, at: () => router.currentRoute.value.path }
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  setActivePinia(createPinia())
  h.handlers.clear()
  h.connection = {}
  vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, statusText: '', text: async () => '[]' }))
  useAuthStore().user = { id: 'me', username: 'me' } as never
})

describe('a link to a server that is gone', () => {
  it.each([[[]], [['g1']]])('goes home and says why, once the list is here (servers: %s)', async (mine: string[]) => {
    const { at } = await open('gone')
    expect(at()).toBe('/guild/gone') // the list can take a while; don't judge before
    expect(useNoticesStore().text).toBe('')
    ready(...mine)
    await flushPromises()
    expect(at()).toBe('/')
    expect(useNoticesStore().text).toBe(NOTICE)
  })

  it('leaves a good link alone, also when the list comes late', async () => {
    const { at } = await open('g1')
    ready('g1')
    await flushPromises()
    expect(at()).toBe('/guild/g1')
    expect(useNoticesStore().text).toBe('')
  })

  it('also works when moving from a good server to one that is gone', async () => {
    const { router, at } = await open('g1')
    ready('g1')
    await flushPromises()
    await router.push('/guild/gone')
    await flushPromises()
    expect(at()).toBe('/')
    expect(useNoticesStore().text).toBe(NOTICE)
  })

  it('a server that disappears while open still moves on to the next one, without this message', async () => {
    const { at } = await open('g1')
    ready('g1', 'g2')
    await flushPromises()
    send('guild.deleted', { id: 'g1' })
    await flushPromises()
    expect(at()).toBe('/guild/g2')
    expect(useNoticesStore().text).toBe('')
  })

  it('does not judge by the list of an earlier login', async () => {
    const first = await open('g1')
    ready('g1')
    await flushPromises()
    first.view.unmount()
    h.connection = {} // signed out and in again as someone else
    const { at } = await open('g2')
    expect(at()).toBe('/guild/g2')
    ready('g2')
    await flushPromises()
    expect(at()).toBe('/guild/g2')
    expect(useNoticesStore().text).toBe('')
  })
})

it('shows messages of a text channel as they come, and catches up after a new connection', async () => {
  useAuthStore().user = { id: 'me', username: 'me', status: 'Online' } as never
  const message = (seq: number, content: string) => ({
    id: `m${seq}`, conversationId: 't1', seq, rev: seq, nonce: `n${seq}`, content, createdAt: '2026-12-31T10:00:00Z', editedAt: null, isDeleted: false,
    author: { id: 'ann', username: 'ann', displayName: null, avatarKey: null }, event: null, target: null,
  })
  const rows = [message(1, 'first')]
  vi.stubGlobal('fetch', async (url: string) => ({
    ok: true, status: 200, statusText: '',
    text: async () => JSON.stringify(url.includes('/conversations/t1/') ? { rev: rows.length, more: false, reset: false, messages: rows } : []),
  }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/guild/:guildId', name: 'guild', component: GuildView }] })
  await router.push('/guild/g1')
  const w = mount(GuildView, { shallow: true, global: { plugins: [router], stubs: { AppShell: { template: '<div><slot /></div>' }, ConversationView: false, MessageText: false } } })
  await flushPromises()
  const ready = async () => {
    send('ready', {
      guilds: [{ id: 'g1', name: 'g1', iconKey: null, ownerId: 'x' }], presences: [], lockIns: [], voiceStates: [],
      channels: [{ id: 't1', guildId: 'g1', type: 'text', name: 'general', position: 0, parentId: null, conversationId: 't1', isReadOnly: false }],
    })
    await flushPromises()
  }
  await ready()
  expect(w.text()).toContain('first')
  rows.push(message(2, 'second'))
  send('message.created', rows[1])
  await flushPromises()
  expect(w.text()).toContain('second')
  rows.push(message(3, 'missed'))
  await ready()
  expect(w.text()).toContain('missed')
})

describe('who is online and who is in voice', () => {
  const member = (userId: string, presence = 'Online') => ({
    guildId: 'g1', userId, username: userId, displayName: userId, nickname: null, role: 'Member', presence, avatarKey: null, joinedAt: '',
  })
  const inVoice = (userId: string, channelId: string, guildId = 'g1') => ({
    userId, guildId, channelId, sessionId: 's', selfMute: false, selfDeaf: false, selfVideo: false, selfStream: false,
    serverMute: false, serverDeaf: false, roomMute: false, joinedAt: '',
  })
  const channel = (id: string, guildId: string, type: string) => ({ id, guildId, type, name: id, position: 0, parentId: null })

  async function look(status = 'Online') {
    useAuthStore().user = { id: 'me', username: 'me', status } as never
    vi.stubGlobal('fetch', async (url: string) => ({
      ok: true, status: 200, statusText: '',
      text: async () => JSON.stringify(url.includes('/members') ? [member('me'), member('ann'), member('bob', 'DoNotDisturb'), member('cat', 'Offline'), member('dan')] : []),
    }))
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', name: 'home', component: { template: '<i/>' } }, { path: '/guild/:guildId', name: 'guild', component: GuildView }],
    })
    await router.push('/guild/g1')
    const AppShell = { template: '<div><div id="me"><slot name="user-panel" /></div><div id="members"><slot name="members" /></div></div>' }
    const w = mount(GuildView, { shallow: true, global: { plugins: [router], stubs: { AppShell, StatusLine: false, UserPanel: false } } })
    await flushPromises()
    send('ready', {
      guilds: ['g1', 'g2'].map((id) => ({ id, name: id, iconKey: null, ownerId: 'x' })),
      channels: [channel('v1', 'g1', 'voice'), channel('v2', 'g2', 'voice')], presences: [], lockIns: [],
      voiceStates: [inVoice('bob', 'v1'), inVoice('dan', 'v2', 'g2')],
    })
    await flushPromises()
    const line = (el: string) => {
      const s = w.get(`${el} [data-status]`)
      return `${s.element.children.length > 1 ? 'speaker ' : ''}${s.text()}`
    }
    return { me: () => line('#me'), dot: () => w.get('#me [data-dot]').classes(), of: (id: string) => line(`#members [data-member=${id}]`), w }
  }

  beforeEach(() => Object.assign(voice.now, { status: 'idle', channelId: null, participants: [] }))

  it('says In voice in your own panel only while the call is really connected', async () => {
    const { me } = await look()
    expect(me()).toBe('Online')
    voice.now.status = 'connecting'
    await flushPromises()
    expect(me()).toBe('Online')
    voice.now.status = 'connected'
    await flushPromises()
    expect(me()).toBe('speaker In voice')
    voice.now.status = 'reconnecting'
    await flushPromises()
    expect(me()).toBe('Reconnecting…')
    voice.now.status = 'idle'
    await flushPromises()
    expect(me()).toBe('Online')
  })

  it('does not claim to be online while the connection to the server is lost', async () => {
    const { me, dot } = await look()
    useGuildsStore().lost = true
    await flushPromises()
    expect(me()).toBe('Reconnecting…')
    expect(dot()).toContain('bg-status-offline')
    send('ready', { guilds: [{ id: 'g1', name: 'g1' }], channels: [], presences: [], voiceStates: [], lockIns: [] })
    await flushPromises()
    expect(me()).toBe('Online')
  })

  it('shows your panel on the home page too, with the settings', async () => {
    useAuthStore().user = { id: 'me', username: 'james', displayName: 'James', status: 'Online' } as never
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', name: 'home', component: HomeView }] })
    await router.push('/')
    const w = mount(HomeView, { shallow: true, global: { plugins: [router], stubs: { AppShell: false, StatusLine: false, UserPanel: false } } })
    await flushPromises()
    expect(w.text()).not.toContain('Not signed in')
    const panel = w.get('[data-user-panel]')
    expect(panel.text()).toContain('James')
    expect(panel.get('[data-status]').text()).toBe('Online')
    await panel.get('button[title="User settings"]').trigger('click')
    expect(w.findComponent({ name: 'SettingsOverlay' }).exists()).toBe(true)
  })

  it('puts a green ring around everyone whose microphone is heard, you included', async () => {
    const { w } = await look()
    const rings = () => w.findAll('[data-avatar]').filter((a) => a.classes().includes('ring-status-online')).map((a) => a.attributes('data-avatar'))
    const heard = (...ids: string[]) => ['me', 'ann', 'bob'].map((identity) => ({ sid: identity, identity, name: identity, speaking: ids.includes(identity) }))
    voice.now.participants = heard()
    await flushPromises()
    expect(w.findAll('[data-avatar]').length).toBeGreaterThan(5) // the members and your own panel
    expect(rings()).toEqual([])
    voice.now.participants = heard('bob')
    await flushPromises()
    expect(rings()).toEqual(['bob'])
    voice.now.participants = heard('me')
    await flushPromises()
    expect(rings()).toEqual(['me', 'me']) // in your panel and in the list
    voice.now.participants = []
    await flushPromises()
    expect(rings()).toEqual([])
  })

  it('keeps the colour of Do Not Disturb in a call', async () => {
    const { me, dot } = await look('DoNotDisturb')
    expect(me()).toBe('Do Not Disturb')
    voice.now.status = 'connected'
    await flushPromises()
    expect(me()).toBe('speaker In voice')
    expect(dot()).toContain('bg-status-dnd')
  })

  it('shows it for the others too, but nothing about calls in other servers', async () => {
    const { of } = await look()
    expect([of('ann'), of('bob'), of('cat'), of('dan')]).toEqual(['Online', 'speaker In voice', 'Offline', 'Online'])
    send('voice.state.updated', { ...inVoice('bob', 'v1'), channelId: null })
    send('voice.state.updated', inVoice('ann', 'v1'))
    await flushPromises()
    expect([of('ann'), of('bob')]).toEqual(['speaker In voice', 'Do Not Disturb'])
  })
})
