// Member events and being removed from a server. Only the gateway connection and REST are faked.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { MemberDto, PublicUser } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useNoticesStore } from '@/stores/notices'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => void>(),
  members: {} as Record<string, unknown[]>,
  connection: {},
}))

vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h.connection,
  onGatewayEvent: (event: string, handler: (payload: unknown) => void) => {
    h.handlers.set(event, handler)
    return () => h.handlers.delete(event)
  },
}))
vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return { ...real, api: { ...real.api, listMembers: async (id: string) => h.members[id] ?? [] } }
})

const member = (guildId: string, userId: string, over: Partial<MemberDto> = {}): MemberDto => ({
  guildId,
  userId,
  username: userId,
  displayName: null,
  nickname: null,
  role: 'Member',
  presence: 'Online',
  avatarKey: null,
  joinedAt: '2026-01-01T00:00:00Z',
  serverMuted: false,
  serverDeafened: false,
  ...over,
})
const send = (event: string, payload: unknown): void => h.handlers.get(event)?.(payload)

/** In servers g1 and g2, both with their member lists loaded. */
async function start() {
  const guilds = useGuildsStore()
  await guilds.start()
  send('ready', {
    guilds: ['g1', 'g2'].map((id) => ({ id, name: `Server ${id}`, iconKey: null, ownerId: 'x' })),
    channels: ['g1', 'g2'].map((id) => ({ id: `voice-${id}`, guildId: id, type: 'voice', name: 'V' })),
    voiceStates: [],
    presences: [],
  })
  await guilds.selectGuild('g1')
  await guilds.selectGuild('g2')
  return guilds
}

beforeEach(() => {
  setActivePinia(createPinia())
  h.handlers.clear()
  h.members = {
    g1: [member('g1', 'me'), member('g1', 'ann')],
    g2: [member('g2', 'me'), member('g2', 'ann')],
  }
  useAuthStore().user = { id: 'me', username: 'me' } as PublicUser
})

describe('member events only touch their own server', () => {
  it('a mute or role change', async () => {
    const guilds = await start()
    send('guild.member.updated', member('g1', 'ann', { role: 'Moderator', serverMuted: true }))
    expect(guilds.membersWithPresence('g1')[1]).toMatchObject({ role: 'Moderator', serverMuted: true })
    expect(guilds.membersWithPresence('g2')[1]).toMatchObject({ role: 'Member', serverMuted: false })
  })

  it('someone joining', async () => {
    const guilds = await start()
    send('guild.member.added', member('g1', 'bob'))
    expect(guilds.memberCount('g1')).toBe(3)
    expect(guilds.memberCount('g2')).toBe(2)
  })

  it('someone coming back shows the status they have now, not the one from before', async () => {
    const guilds = await start()
    send('presence.updated', { userId: 'ann', presence: 'Online', customStatusText: null })
    send('guild.member.removed', member('g1', 'ann'))
    send('guild.member.added', member('g1', 'ann', { presence: 'DoNotDisturb' }))
    expect(guilds.membersWithPresence('g1').find((m) => m.userId === 'ann')!.presence).toBe('DoNotDisturb')
    expect(guilds.presence.ann!.presence).toBe('DoNotDisturb') // the friends list uses this
  })

  it('someone leaving', async () => {
    const guilds = await start()
    send('guild.member.removed', member('g1', 'ann'))
    expect(guilds.memberCount('g1')).toBe(1)
    expect(guilds.memberCount('g2')).toBe(2)
    expect(guilds.guilds).toHaveLength(2)
  })

  it('a list that is not loaded yet stays unloaded, not half filled', async () => {
    const guilds = useGuildsStore()
    await guilds.start()
    send('guild.member.updated', member('g1', 'ann'))
    expect(guilds.memberCount('g1')).toBe(0)
  })
})

describe('being removed from a server', () => {
  it('drops that server, moves to another and says so', async () => {
    const guilds = await start()
    await guilds.selectGuild('g1')
    send('guild.member.removed', member('g1', 'me'))
    expect(guilds.guilds.map((g) => g.id)).toEqual(['g2'])
    expect(guilds.channels.map((c) => c.id)).toEqual(['voice-g2'])
    expect(guilds.activeGuildId).toBe('g2')
    expect(useNoticesStore().text).toBe("You're no longer a member of Server g1.")
  })

  it('loads the member list afresh after coming back', async () => {
    const guilds = await start()
    send('guild.member.removed', member('g1', 'me'))
    h.members.g1 = [member('g1', 'me')]
    await guilds.selectGuild('g1')
    expect(guilds.memberCount('g1')).toBe(1)
  })
})

it('listens again when the connection had to be replaced', async () => {
  const guilds = await start()
  h.connection = {}
  h.handlers.clear() // the new one has no listeners yet
  await guilds.start()
  send('guild.updated', { id: 'g1', name: 'New name', iconKey: null, ownerId: 'x' })
  expect(guilds.guilds[0]?.name).toBe('New name')
})
