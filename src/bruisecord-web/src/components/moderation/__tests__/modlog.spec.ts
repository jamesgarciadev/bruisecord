// The mod-log channel: what it shows, live updates, and how it sits in the server page.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

import ModLog from '@/components/moderation/ModLog.vue'
import type { AuditLogEntryDto, ChannelDto, MemberDto } from '@/lib/api'
import type { ParticipantView } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import GuildView from '@/views/GuildView.vue'

const h = vi.hoisted(() => ({ handlers: new Map<string, Set<(p: unknown) => void>>(), voice: null as unknown }))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => undefined,
  gateway: {},
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    if (!h.handlers.has(name)) h.handlers.set(name, new Set())
    h.handlers.get(name)!.add(fn)
    return () => h.handlers.get(name)!.delete(fn)
  },
}))
vi.mock('@/stores/voice', () => ({ useVoiceStore: () => h.voice }))
const emitEvent = (name: string, payload: unknown): void => h.handlers.get(name)?.forEach((fn) => fn(payload))

const entry = (n: number, over: Partial<AuditLogEntryDto> = {}): AuditLogEntryDto => ({
  id: `e${String(n).padStart(3, '0')}`,
  guildId: 'g1',
  actorId: 'me',
  action: 'member.kick',
  targetUserId: 'ann',
  channelId: null,
  reason: null,
  changes: { actor: 'Me', target: `T${n}` },
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(),
  ...over,
})
const member = (over: Partial<MemberDto> = {}): MemberDto => ({
  guildId: 'g1', userId: 'ann', username: 'ann', displayName: 'Ann', nickname: null, role: 'Member', presence: 'Online',
  avatarKey: null, joinedAt: '', serverMuted: false, serverDeafened: false, ...over,
})

/** Answers by path; a function so that it can wait. */
let replies: Array<[string, () => unknown]>
let asked: string[]
beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  h.handlers.clear()
  asked = []
  replies = []
  vi.stubGlobal('fetch', async (path: string) => {
    asked.push(path)
    const body = await replies.find(([part]) => path.includes(part))?.[1]()
    return { ok: true, status: 200, statusText: '', text: async () => JSON.stringify(body ?? []) }
  })
})
const rows = (w: { findAll: (s: string) => Array<{ text: () => string }> }): string[] =>
  w.findAll('[data-entry] > span:first-child').map((r) => r.text().replace('Me kicked ', ''))

describe('ModLog', () => {
  const open = () => mount(ModLog, { props: { guildId: 'g1' } })

  it('L2: shows new entries at the top as they happen, each once', async () => {
    replies = [['audit-log', () => [entry(2), entry(1)]]]
    const w = open()
    await flushPromises()
    emitEvent('audit.entry.created', entry(3))
    emitEvent('audit.entry.created', entry(3))
    emitEvent('audit.entry.created', entry(9, { guildId: 'other' }))
    await flushPromises()
    expect(rows(w)).toEqual(['T3', 'T2', 'T1'])
  })

  it('L2: an entry that arrives while the page is loading is neither lost nor doubled', async () => {
    let answer!: (v: unknown) => void
    replies = [['audit-log', () => new Promise((r) => (answer = r))]]
    const w = open()
    await flushPromises()
    emitEvent('audit.entry.created', entry(3))
    emitEvent('audit.entry.created', entry(4))
    answer([entry(3), entry(2)])
    await flushPromises()
    expect(rows(w)).toEqual(['T4', 'T3', 'T2'])
  })

  it('loads again after a reconnect, because entries in between were missed', async () => {
    let page = [entry(1)]
    replies = [['audit-log', () => page]]
    const w = open()
    await flushPromises()
    page = [entry(3), entry(2), entry(1)]
    emitEvent('ready', {})
    await flushPromises()
    expect(rows(w)).toEqual(['T3', 'T2', 'T1'])
  })

  it('loads older entries from the oldest shown, also after live ones came in', async () => {
    replies = [
      ['before=', () => [entry(1)]],
      ['audit-log', () => Array.from({ length: 50 }, (_, i) => entry(51 - i))],
    ]
    const w = open()
    await flushPromises()
    emitEvent('audit.entry.created', entry(60))
    await flushPromises()
    await w.find('[data-test="older"]').trigger('click')
    await flushPromises()
    expect(asked[asked.length - 1]).toBe('/api/guilds/g1/audit-log?before=e002')
    expect(rows(w)).toHaveLength(52)
    expect([rows(w)[0], rows(w)[51]]).toEqual(['T60', 'T1'])
    expect(w.find('[data-test="older"]').exists()).toBe(false)
  })

  it('tells what happened as sentences, with reasons', async () => {
    const changes = { actor: 'Me', target: 'Ann' }
    const cases: Array<[Partial<AuditLogEntryDto>, string]> = [
      [{ action: 'member.server_mute', changes, reason: 'too loud' }, 'Me server-muted Ann'],
      [{ action: 'member.role_update', changes: { ...changes, before: 'Member', after: 'Admin' } }, "Me changed Ann's role from Member to Admin"],
      [{ action: 'member.voice_disconnect', changes: { ...changes, channel: 'General' } }, 'Me disconnected Ann from General'],
      [{ action: 'member.something_new', changes }, 'Me: member.something_new (Ann)'],
      [{ action: 'member.voice_move', changes: { ...changes, from: 'A', to: 'B', outcome: 'moved' } }, 'Me moved Ann from A to B'],
      [{ action: 'member.voice_move', changes: { ...changes, from: 'A', to: 'B', outcome: 'left' } }, "Me tried to move Ann from A to B (they left but didn't arrive)"],
      [{ action: 'member.room_mute', changes: { ...changes, channel: 'General' } }, 'Me muted Ann in General'],
      [{ action: 'member.room_unmute', changes: { ...changes, channel: 'General' } }, 'Me lifted the room mute of Ann in General'],
    ]
    replies = [['audit-log', () => cases.map(([over], i) => entry(50 - i, over))]]
    const w = open()
    await flushPromises()
    const text = w.findAll('[data-entry]').map((r) => r.text())
    cases.forEach(([, sentence], i) => expect(text[i]).toContain(sentence))
    expect(text[0]).toContain('Reason: too loud')
  })

  it('says so when it is empty or cannot be loaded, and stops listening when closed', async () => {
    const w = open()
    await flushPromises()
    expect(w.text()).toContain('Nothing has been logged yet.')
    w.unmount()
    expect(h.handlers.get('audit.entry.created')?.size).toBe(0)
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 403, statusText: '', text: async () => '{"detail":"Only Moderator+ can view the audit log."}' }))
    const refused = open()
    await flushPromises()
    expect(refused.text()).toContain('Only Moderator+ can view the audit log.')
  })
})

describe('the server page', () => {
  const channel = (id: string, type: string, name: string) =>
    ({ id, guildId: 'g1', type, name, position: 0, parentId: null }) as unknown as ChannelDto
  const person = (identity: string, over: Partial<ParticipantView> = {}): ParticipantView => ({
    sid: identity, identity, name: identity, isYou: false, speaking: false, micMuted: false, moderatorMuted: false, ...over,
  })

  async function open(role: string, voice: object = {}) {
    h.voice = reactive({
      channelId: null, status: 'idle', participants: [], remoteViews: [], inRoom: false, micLock: '', micMuted: false,
      deafened: false, serverMuted: false, serverDeafened: false, warnMsg: '', errorMsg: '', soundLocked: false,
      audioState: '', lastLeft: null, join: vi.fn<() => void>(), leave: vi.fn<() => void>(), ...voice,
    })
    replies = [
      ['/members', () => [member({ userId: 'me', displayName: 'Me', role }), member()]],
      ['audit-log', () => [entry(1)]],
    ]
    useAuthStore().user = { id: 'me', username: 'me', displayName: 'Me', status: 'Online' } as never
    useGuildsStore().hydrate({
      guilds: [{ id: 'g1', name: 'Test', iconKey: null, ownerId: 'x' }],
      channels: [channel('t1', 'text', 'general'), channel('v1', 'voice', 'Lounge')],
      presences: [], voiceStates: [],
    } as never)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/', component: { template: '<i/>' } }, { path: '/g/:guildId', name: 'guild', component: GuildView }],
    })
    await router.push('/g/g1')
    const w = mount(GuildView, { global: { plugins: [router], stubs: { teleport: true } } })
    await flushPromises()
    return w
  }
  type Page = Awaited<ReturnType<typeof open>>
  const link = (w: Page) => w.findAll('button').find((b) => b.text() === 'mod-log')

  it('L1: a member has no mod-log, and nothing asks for it', async () => {
    const w = await open('Member')
    expect(w.text()).toContain('general')
    expect(link(w)).toBeUndefined()
    expect(asked.some((p) => p.includes('audit-log'))).toBe(false)
  })

  it.each(['Moderator', 'Admin', 'Owner'])('L2: a %s opens it like a channel', async (role) => {
    const w = await open(role)
    await link(w)!.trigger('click')
    await flushPromises()
    expect(rows(w)).toEqual(['T1'])
    await w.findAll('button').find((b) => b.text().endsWith('general'))!.trigger('click')
    expect(w.findAll('[data-entry]')).toHaveLength(0)
  })

  it('L3: a demoted moderator loses it without reloading', async () => {
    const w = await open('Moderator')
    await link(w)!.trigger('click')
    await flushPromises()
    emitEvent('guild.member.updated', member({ userId: 'me', displayName: 'Me', role: 'Member' }))
    await flushPromises()
    expect(link(w)).toBeUndefined()
    expect(w.findAll('[data-entry]')).toHaveLength(0)
    expect(h.handlers.get('audit.entry.created')?.size).toBe(0)
  })

  it('Shared Lock In: numbers in the channel list, and the invitation on every channel', async () => {
    const w = await open('Member', {
      channelId: 'v1', status: 'connected', inRoom: true, participants: [person('me', { isYou: true }), person('ann')], remoteViews: [person('ann')],
    })
    useLockInGroupStore().enter('v1')
    useGuildsStore().setLockIns('v1', [{ id: 'g', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'me', state: 'invited' }] }])
    await flushPromises()
    expect(w.findAll('aside [aria-label="Lock In 1"], nav [aria-label="Lock In 1"]').length || w.findAll('[aria-label="Lock In 1"]').length).toBe(1)
    expect(w.text()).toContain('Ann wants to lock in with you.') // while looking at a text channel
    useGuildsStore().setLockIns('v1', [{ id: 'g', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'me', state: 'joined' }] }])
    await flushPromises()
    asked = []
    const ends = w.findAll('button').filter((b) => /End Lock In/.test(`${b.text()} ${b.attributes('title')} ${b.attributes('aria-label')}`))
    expect(ends).toHaveLength(3) // sidebar, main pane, phone bar
    for (const end of ends) {
      useGuildsStore().setLockIns('v1', [])
      useGuildsStore().setLockIns('v1', [{ id: 'g', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'me', state: 'joined' }] }])
      asked = []
      await end.trigger('click')
      await flushPromises()
      expect(asked).toEqual(['/api/channels/v1/lock-in/g/me'])
    }
  })

  it('Shared Lock In follows the gateway: ready, updates and invitations', async () => {
    const w = await open('Member')
    const guilds = useGuildsStore()
    await guilds.start()
    const shared = useLockInGroupStore()
    shared.enter('v1')
    const groups = (state: string) => [{ id: 'g', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'bob', state: 'joined' }, { userId: 'me', state }] }]
    emitEvent('ready', {
      guilds: guilds.guilds, presences: [], voiceStates: [], lockIns: [{ channelId: 'v1', groups: groups('invited') }],
      channels: [channel('c1', 'category', 'Voice'), { ...channel('v1', 'voice', 'Lounge'), parentId: 'c1' }],
    })
    expect(shared.invitations.map((i) => i.from)).toEqual(['ann'])
    emitEvent('lockin.invited', { channelId: 'v1', groupId: 'g', fromUserId: 'bob' })
    expect(shared.invitations.map((i) => i.from)).toEqual(['bob'])
    emitEvent('lockin.updated', { channelId: 'v1', groups: groups('joined') })
    expect(shared.mine?.id).toBe('g')
    Object.assign(h.voice as object, { channelId: 'v1', participants: [person('ann')] })
    await flushPromises()
    expect(w.findAll('[aria-label="Lock In 1"]')).toHaveLength(1) // a channel inside a category
    emitEvent('lockin.updated', { channelId: 'v1', groups: [] })
    expect(shared.mine).toBeNull()
  })

  it('the mic buttons show when the mic is still starting', async () => {
    const w = await open('Member', { channelId: 'v1', status: 'connected', inRoom: true, participants: [person('me', { isYou: true })], micStarting: true })
    const starting = () => w.findAll('button[title="Microphone is starting. Click to mute"]')
    expect(starting().length).toBeGreaterThan(0)
    for (const b of starting()) expect(b.find('svg').classes()).toContain('animate-pulse')
    ;(h.voice as { micStarting: boolean }).micStarting = false
    await flushPromises()
    expect(starting()).toHaveLength(0)
    expect(w.findAll('button[title="Mute"]').length).toBeGreaterThan(0)
    expect(w.find('button[title="Mute"] svg').classes()).not.toContain('animate-pulse')
  })

  it('a right-click in the voice channel opens the menu for that person and channel', async () => {
    const w = await open('Moderator', {
      channelId: 'v1', status: 'connected', inRoom: true, participants: [person('me', { isYou: true }), person('ann')], remoteViews: [person('ann')],
    })
    await w.findAll('button').find((b) => b.text().endsWith('Lounge'))!.trigger('click')
    await w.findAll('ul[aria-label="In this channel"] li')[1]!.trigger('contextmenu')
    const menu = w.find('[role="menu"][aria-label="Actions for Ann"]')
    expect(menu.text()).toContain('Room Mute') // only offered with a channel
  })
})
