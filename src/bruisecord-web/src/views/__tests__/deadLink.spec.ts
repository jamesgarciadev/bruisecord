// Opening the address of a server that is gone, or that we were never in.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

import type { ReadyDto } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useNoticesStore } from '@/stores/notices'
import GuildView from '@/views/GuildView.vue'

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
vi.mock('@/stores/voice', () => ({
  useVoiceStore: () => reactive({ channelId: null, participants: [], lastLeft: null, leave: () => {} }),
}))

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
