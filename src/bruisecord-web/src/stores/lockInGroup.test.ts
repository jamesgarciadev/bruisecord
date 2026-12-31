// Shared Lock In in the browser (docs/shared-lock-in-design.md): following the server's group, and leaving it.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import type { LockInGroupDto } from '@/lib/api'
import { playInviteTone } from '@/lib/sounds'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useNoticesStore } from '@/stores/notices'

vi.mock('@/lib/sounds', async (orig) => ({
  ...(await orig<typeof import('@/lib/sounds')>()),
  playInviteTone: vi.fn<() => void>(),
}))

interface Call { method: string; path: string; body: unknown }
let calls: Call[]
/** Answers the next requests; the default is a success. */
let reply: (c: Call) => Promise<{ status: number; body?: unknown }> | { status: number; body?: unknown }

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.mocked(playInviteTone).mockClear()
  calls = []
  reply = () => ({ status: 200, body: { group: null, skipped: [] } })
  vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
    if (path === '/api/conversations') return { ok: true, status: 200, statusText: '', text: async () => '[]' } // asked for with every connection
    const call = { method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    const { status, body } = await reply(call)
    return { ok: status < 400, status, statusText: '', text: async () => (body === undefined ? '' : JSON.stringify(body)) }
  })
  useAuthStore().user = { id: 'me' } as never
  const guilds = useGuildsStore()
  guilds.hydrate({
    guilds: [], presences: [], voiceStates: [], lockIns: [],
    channels: ['A', 'B'].map((id) => ({ id, guildId: 'g', type: 'voice', name: id, position: 0, parentId: null })),
  } as never)
  vi.spyOn(guilds, 'voiceStateName').mockImplementation((id: string) => id.toUpperCase())
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}
/** 'ann' joined, 'ann?' invited, 'ann-' declined. The first one is the starter. */
const group = (id: string, ...people: string[]): LockInGroupDto => ({
  id,
  starterId: people[0]!.replace(/[?-]$/, ''),
  people: people.map((p) => ({ userId: p.replace(/[?-]$/, ''), state: p.endsWith('?') ? 'invited' : p.endsWith('-') ? 'declined' : 'joined' })),
})
/** The server's `lockin.updated`. */
const server = (channel: string, ...groups: LockInGroupDto[]): void => useGuildsStore().setLockIns(channel, groups)
const heard = (...ids: string[]): number[] => ids.map((id) => useAudioStore().effectiveVolume(id))
const notice = (): string => useNoticesStore().text
const sent = (): string[] => calls.map((c) => `${c.method} ${c.path.replace('/api/channels/', '')}`)
function inChannel(id = 'A') {
  const shared = useLockInGroupStore()
  shared.enter(id)
  return { shared, lockIn: useLockInStore() }
}

describe('starting', () => {
  it('G1: works for the starter at once, then invites, then follows the group', async () => {
    const { shared, lockIn } = inChannel()
    let answer!: (v: { status: number; body: unknown }) => void
    reply = () => new Promise((r) => (answer = r))
    shared.start(['ann', 'bob'])
    expect(heard('ann', 'bob', 'cy')).toEqual([1, 1, 0])
    await settle()
    expect(calls).toEqual([{ method: 'POST', path: '/api/channels/A/lock-in', body: { userIds: ['ann', 'bob'] } }])
    lockIn.toggleMute('others') // their own bars, before the answer
    server('A', group('1', 'me', 'ann?', 'bob?'))
    answer({ status: 200, body: { group: group('1', 'me', 'ann?', 'bob?'), skipped: [] } })
    await settle()
    expect(shared.mine?.id).toBe('1')
    expect(heard('ann', 'bob', 'cy')).toEqual([1, 1, 0.3]) // and not reset by it
    expect(notice()).toBe('')
  })

  it('says who could not be added, and stops hearing them', async () => {
    const { shared } = inChannel()
    reply = () => {
      server('A', group('1', 'me', 'ann?'))
      return { status: 200, body: { group: group('1', 'me', 'ann?'), skipped: [{ userId: 'bob', reason: 'in_another' }, { userId: 'cy', reason: 'not_here' }] } }
    }
    shared.start(['ann', 'bob', 'cy'])
    await settle()
    expect(heard('ann', 'bob', 'cy')).toEqual([1, 0, 0])
    expect(notice()).toBe('BOB is in another Lock In. CY is no longer here.')
  })

  it.each([500, 404, 503, 429])('still works for the starter alone if the API answers %i', async (status) => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status, body: { detail: 'x' } })
    shared.start(['ann'])
    await settle()
    expect([lockIn.on, ...heard('ann', 'bob')]).toEqual([true, 1, 0])
    expect(notice()).toBe("Couldn't invite the others. Your own Lock In still works.")
  })

  it('and if nobody could be added', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 200, body: { group: null, skipped: [{ userId: 'ann', reason: 'in_another' }] } })
    shared.start(['ann'])
    await settle()
    expect([lockIn.on, shared.mine]).toEqual([true, null])
    expect(notice()).toBe('ANN is in another Lock In.')
  })

  it.each(['start', 'join'])('%s while the server still has them in another Lock In: offers to leave that one and go on', async (what) => {
    const { shared, lockIn } = inChannel()
    server('B', group('9', 'cy', 'me'))
    server('A', group('1', 'ann', 'me?'))
    let left = false
    reply = (c) => {
      if (c.method === 'DELETE') { left = true; return { status: 204 } }
      if (!left) return { status: 409, body: { detail: 'You are already in a Lock In. Leave it first.' } }
      return { status: 200, body: { group: null, skipped: [] } }
    }
    const go = what === 'start' ? 'POST A/lock-in' : 'POST A/lock-in/1/join'
    if (what === 'start') shared.start(['ann'])
    else void shared.join('1')
    await settle()
    expect(lockIn.on).toBe(false)
    expect([notice(), useNoticesStore().action?.label]).toEqual(["You're still in another Lock In.", 'Leave it and continue'])
    useNoticesStore().act()
    await settle()
    expect(sent()).toEqual([go, 'DELETE B/lock-in/9/me', go])
    expect([notice(), lockIn.on]).toEqual(['', what === 'start']) // joining waits for the server's list
  })

  it('and that offer does nothing in another channel', async () => {
    const { shared } = inChannel()
    server('B', group('9', 'cy', 'me'))
    reply = () => ({ status: 409, body: { detail: 'x' } })
    shared.start(['ann'])
    await settle()
    const { run } = useNoticesStore().action!
    shared.exit(true)
    calls = []
    run()
    await settle()
    expect(calls).toEqual([])
  })

  it('but not if this user is in a Lock In in another tab: one at a time', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 409, body: { detail: 'You are already in a Lock In. Leave it first.' } })
    shared.start(['ann'])
    await settle()
    expect(lockIn.on).toBe(false)
    expect(notice()).toBe('You are already in a Lock In. Leave it first.')
  })

  it('ended before the server answered: leaves the group it made, and never locks in again', async () => {
    const { shared, lockIn } = inChannel()
    let answer!: () => void
    reply = (c) => (c.method === 'POST' ? new Promise((r) => (answer = () => r({ status: 200, body: { group: group('1', 'me', 'ann?'), skipped: [] } }))) : { status: 204 })
    shared.start(['ann'])
    await settle()
    shared.end()
    server('A', group('1', 'me', 'ann?')) // the event can be faster than the answer
    expect([lockIn.on, shared.mine]).toEqual([false, null])
    answer()
    await settle()
    expect(sent()).toEqual(['POST A/lock-in', 'DELETE A/lock-in/1/me'])
    expect([lockIn.on, shared.mine]).toEqual([false, null])
  })

  it('ended while it was still waiting its turn: never sent, and the next group works', async () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'me', 'ann'))
    const open: Array<() => void> = []
    reply = () => new Promise((r) => open.push(() => r({ status: 204 })))
    shared.end()
    shared.start(['bob'])
    await settle()
    shared.end()
    open[0]!()
    await settle()
    expect(sent()).toEqual(['DELETE A/lock-in/1/me'])
    server('A', group('2', 'cy', 'me'))
    expect([lockIn.on, shared.mine?.id]).toEqual([true, '2'])
  })

  it('ending and starting again sends the requests in that order', async () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'me', 'ann'))
    const open: Array<() => void> = []
    reply = () => new Promise((r) => open.push(() => r({ status: 200, body: { group: null, skipped: [] } })))
    shared.end()
    shared.start(['bob'])
    await settle()
    expect(sent()).toEqual(['DELETE A/lock-in/1/me'])
    open[0]!()
    await settle()
    expect(sent()).toEqual(['DELETE A/lock-in/1/me', 'POST A/lock-in'])
    server('A', group('2', 'me', 'bob?'))
    expect([lockIn.on, ...heard('ann', 'bob')]).toEqual([true, 0, 1])
  })
})

describe('being invited', () => {
  it('G1: changes nothing they hear; it only shows, with a sound', () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'ann', 'bob', 'me?'))
    useGuildsStore().lockInInvited = { channelId: 'A', groupId: '1', fromUserId: 'bob' }
    expect(shared.invitations.map((i) => [i.group.id, i.from])).toEqual([['1', 'bob']])
    expect(playInviteTone).toHaveBeenCalledOnce()
    expect([lockIn.on, ...heard('ann', 'bob', 'cy')]).toEqual([false, 1, 1, 1])
  })

  it('no sound with interface sounds off; after a reload it names the starter', () => {
    useAudioStore().setConnectionSounds(false)
    const { shared } = inChannel()
    server('A', group('1', 'ann', 'me?'))
    useGuildsStore().lockInInvited = { channelId: 'A', groupId: '1', fromUserId: 'ann' }
    expect(playInviteTone).not.toHaveBeenCalled()
    setActivePinia(createPinia())
    useAuthStore().user = { id: 'me' } as never
    useLockInGroupStore().enter('A')
    server('A', group('1', 'ann', 'me?'))
    expect(useLockInGroupStore().invitations[0]?.from).toBe('ann')
    expect(shared).toBeDefined()
  })

  it('G2: joining hears the group and mutes the rest; leaving puts everything back', async () => {
    const { shared, lockIn } = inChannel()
    useAudioStore().setParticipantVolume('cy', 0.4)
    server('A', group('1', 'ann', 'bob?', 'me?'))
    reply = () => ({ status: 204 })
    void shared.join('1')
    await settle()
    expect(lockIn.on).toBe(false) // only the server's list decides
    server('A', group('1', 'ann', 'bob?', 'me'))
    expect(heard('ann', 'bob', 'cy')).toEqual([1, 1, 0])
    shared.end()
    await settle()
    expect(heard('ann', 'bob', 'cy')).toEqual([1, 1, 0.4])
    expect(sent()).toEqual(['POST A/lock-in/1/join', 'DELETE A/lock-in/1/me'])
    expect(notice()).toBe('')
  })

  it('joining from their own unshared Lock In mutes everyone else, whatever their bars were', async () => {
    const { shared, lockIn } = inChannel()
    lockIn.start(['cy'])
    lockIn.toggleMute('others')
    server('A', group('1', 'ann', 'me?'))
    reply = () => ({ status: 204 })
    void shared.join('1')
    await settle()
    server('A', group('1', 'ann', 'me'))
    expect(heard('ann', 'cy')).toEqual([1, 0])
  })

  it('G12: "Not now" keeps their sound and a way back in', async () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'ann', 'me?'))
    reply = () => ({ status: 204 })
    void shared.decline('1')
    await settle()
    server('A', group('1', 'ann', 'me-'))
    expect(sent()).toEqual(['POST A/lock-in/1/decline'])
    expect([lockIn.on, shared.invitations.length, shared.declined.map((g) => g.id)]).toEqual([false, 0, ['1']])
  })

  it('a refused join says why and changes nothing', async () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'ann', 'me?'))
    reply = () => ({ status: 409, body: { detail: 'You are already in another Lock In. Leave it first.' } })
    await shared.join('1')
    expect([lockIn.on, notice(), shared.busy]).toEqual([false, 'You are already in another Lock In. Leave it first.', false])
  })
})

describe('in a group', () => {
  it('G3: hears only their own group', () => {
    inChannel()
    server('A', group('1', 'ann', 'bob'), group('2', 'cy', 'me'), group('3', 'dee', 'eve'))
    expect(heard('ann', 'bob', 'cy', 'dee', 'eve')).toEqual([0, 0, 1, 0, 0])
  })

  it('G12: still hears someone who said "not now"; picks up who comes and goes, without touching the bars', () => {
    const { lockIn } = inChannel()
    server('A', group('1', 'me', 'ann-', 'bob'))
    lockIn.setVolume('others', 0.2)
    lockIn.setVolume('chosen', 1.3)
    server('A', group('1', 'me', 'ann-', 'cy?'))
    expect(heard('ann', 'bob', 'cy')).toEqual([1.3, 0.2, 1.3])
  })

  it('G4b: says when someone went to another group', () => {
    inChannel()
    server('A', group('1', 'me', 'ann', 'bob'))
    server('A', group('1', 'me', 'ann'), group('2', 'cy', 'bob'))
    expect(notice()).toBe('BOB joined another Lock In.')
    useNoticesStore().clear()
    server('A', group('1', 'me', 'dee')) // just left: the list shows it
    expect(notice()).toBe('')
  })

  it('G7: when it ends, or they are removed, they hear everyone and are told', () => {
    const { lockIn } = inChannel()
    server('A', group('1', 'ann', 'me'))
    server('A')
    expect([lockIn.on, notice()]).toEqual([false, 'Your Lock In has ended. You can hear everyone again.'])
    server('A', group('2', 'ann', 'bob', 'me'))
    server('A', group('2', 'ann', 'bob'))
    expect([lockIn.on, notice()]).toEqual([false, 'You were removed from the Lock In. You can hear everyone again.'])
  })

  it('G11: a tab in another channel is not affected', () => {
    const { shared, lockIn } = inChannel('B')
    server('A', group('1', 'ann', 'me'), group('2', 'bob', 'me?'))
    useGuildsStore().lockInInvited = { channelId: 'A', groupId: '2', fromUserId: 'bob' }
    expect([lockIn.on, shared.mine, shared.invitations.length]).toEqual([false, null, 0])
    expect(playInviteTone).not.toHaveBeenCalled()
  })

  it('picking: members invite, the starter removes, and others are shown as taken or full', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 200, body: { group: null, skipped: [] } })
    server('A', group('1', 'me', 'ann', 'bob'), group('2', 'cy', 'dee?'))
    expect([shared.pickProblem('cy'), shared.pickProblem('dee'), shared.pickProblem('ann')]).toEqual(['In another Lock In', '', ''])
    void shared.toggle('dee')
    void shared.toggle('ann')
    await settle()
    expect(sent()).toEqual(['POST A/lock-in/1/invites', 'DELETE A/lock-in/1/people/ann'])
    expect(calls[0]?.body).toEqual({ userIds: ['dee'] })
    expect(lockIn.picks).toEqual(['ann', 'bob']) // until the server says so

    server('A', group('1', 'ann', 'me', 'bob'))
    expect(shared.pickProblem('ann')).toBe('Only the person who started it can remove someone')
    server('A', group('1', 'me', 'ann'))
    expect(shared.pickProblem('ann')).toBe('The last one: end the Lock In instead')
    server('A', group('1', 'me', ...'abcdefghi'))
    expect(shared.pickProblem('z')).toBe('A Lock In can have at most 10 people')
  })

  it('someone in a group in another channel counts as taken too', () => {
    const { shared } = inChannel()
    server('B', group('9', 'cy', 'ann'))
    expect([shared.pickProblem('ann'), shared.numberOf('B', 'ann'), shared.numberOf('A', 'ann')]).toEqual(['In another Lock In', 1, 0])
  })

  it('someone whose place is only being held elsewhere can be picked', () => {
    const { shared } = inChannel()
    const held = group('9', 'cy', 'bob')
    held.people[1]!.away = true
    server('B', held)
    expect([shared.pickProblem('bob'), shared.pickProblem('cy')]).toEqual(['', 'In another Lock In'])
  })

  it('unshared: picking stays local, as before', async () => {
    const { shared, lockIn } = inChannel()
    lockIn.start(['ann'])
    void shared.toggle('bob')
    await settle()
    expect([lockIn.picks, calls]).toEqual([['ann', 'bob'], []])
  })

  it('numbers the groups of a channel, for those who joined', () => {
    const { shared } = inChannel()
    server('A', group('1', 'ann', 'bob?'), group('2', 'cy', 'me'))
    expect(['ann', 'bob', 'cy', 'me'].map((id) => shared.numberOf('A', id))).toEqual([1, 0, 2, 2])
  })
})

describe('leaving the channel', () => {
  it('G6: on purpose: out of the group and off every list there, at once', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 204 })
    server('A', group('1', 'ann', 'me'), group('2', 'bob', 'me-'), group('3', 'cy', 'dee'))
    shared.exit(true)
    await settle()
    expect(sent()).toEqual(['DELETE A/lock-in/1/me', 'DELETE A/lock-in/2/me'])
    expect([lockIn.on, notice()]).toEqual([false, ''])
  })

  it('G6: a lost connection keeps the place, and coming back returns to the group', async () => {
    const { shared, lockIn } = inChannel()
    server('A', group('1', 'ann', 'me'))
    shared.exit(false)
    await settle()
    expect([calls, lockIn.on, notice()]).toEqual([[], false, ''])
    shared.enter('A')
    expect([lockIn.on, ...heard('ann', 'bob')]).toEqual([true, 1, 0])
  })

  it('coming straight back after leaving does not return to it while the server catches up', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 204 })
    server('A', group('1', 'ann', 'bob', 'me'))
    shared.exit(true)
    shared.enter('A')
    expect([lockIn.on, shared.mine]).toEqual([false, null])
    await settle()
    server('A', group('1', 'ann', 'bob'))
    server('A', group('1', 'ann', 'bob', 'me?')) // invited again later
    expect(shared.invitations).toHaveLength(1)
  })

  it('a leave that did not get through is sent again when the server still lists them', async () => {
    const { shared, lockIn } = inChannel()
    reply = () => ({ status: 503, body: {} })
    server('A', group('1', 'ann', 'me'))
    shared.end()
    await settle()
    reply = () => ({ status: 204 })
    server('A', group('1', 'ann', 'me'))
    await settle()
    expect(sent()).toEqual(['DELETE A/lock-in/1/me', 'DELETE A/lock-in/1/me'])
    expect(lockIn.on).toBe(false)
  })

  it('switching while the start is still being answered takes the new group down again', async () => {
    const { shared, lockIn } = inChannel()
    let answer!: () => void
    reply = (c) => (c.method === 'POST' ? new Promise((r) => (answer = () => r({ status: 200, body: { group: group('1', 'me', 'ann?'), skipped: [] } }))) : { status: 204 })
    shared.start(['ann'])
    await settle()
    shared.exit(true)
    shared.enter('B')
    answer()
    await settle()
    expect(sent()).toEqual(['POST A/lock-in', 'DELETE A/lock-in/1/me'])
    expect(lockIn.on).toBe(false)
  })
})

it('G9: volumes, levels and personal mutes are never sent', async () => {
  const { shared, lockIn } = inChannel()
  server('A', group('1', 'me', 'ann'))
  lockIn.setVolume('chosen', 1.4)
  lockIn.toggleMute('others')
  useAudioStore().setParticipantVolume('ann', 0.3)
  useAudioStore().toggleParticipantMute('ann')
  await settle()
  expect(calls).toEqual([])
  reply = () => ({ status: 200, body: { group: null, skipped: [] } })
  void shared.toggle('bob')
  await settle()
  expect(calls.map((c) => c.body)).toEqual([{ userIds: ['bob'] }])
})
