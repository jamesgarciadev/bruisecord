// Moderation UI: what each role is offered, what gets sent, and what the moderator is told.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import KickDialog from '@/components/moderation/KickDialog.vue'
import MemberMenu from '@/components/moderation/MemberMenu.vue'
import NoticeToast from '@/components/moderation/NoticeToast.vue'
import ServerSettings from '@/components/moderation/ServerSettings.vue'
import type { AuditLogEntryDto, MemberDto } from '@/lib/api'
import { useNoticesStore } from '@/stores/notices'

interface Call {
  method: string
  path: string
  body: unknown
  reason: string | null
}
let calls: Call[] = []
let reply: (c: Call) => { status: number; body?: unknown }

const member = (over: Partial<MemberDto> = {}): MemberDto => ({
  guildId: 'g1',
  userId: 'ann',
  username: 'ann',
  displayName: 'Ann',
  nickname: null,
  role: 'Member',
  presence: 'Online',
  avatarKey: null,
  joinedAt: '2026-01-01T00:00:00Z',
  serverMuted: false,
  serverDeafened: false,
  ...over,
})
const me = (role: string): MemberDto => member({ userId: 'me', username: 'me', displayName: 'Me', role })
const notice = (): string => useNoticesStore().text

beforeEach(() => {
  setActivePinia(createPinia())
  calls = []
  reply = () => ({ status: 200, body: { member: member(), applied: true } })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    const call: Call = {
      method: init.method ?? 'GET',
      path,
      body: init.body ? JSON.parse(init.body as string) : undefined,
      reason: headers['X-Audit-Reason'] ?? null,
    }
    calls.push(call)
    const r = reply(call)
    return {
      ok: r.status < 400,
      status: r.status,
      statusText: '',
      text: async () => (r.body === undefined ? '' : JSON.stringify(r.body)),
    }
  })
})

describe('MemberMenu', () => {
  const voiceChannels = [{ id: 'v1', name: 'General' }, { id: 'v2', name: 'Lounge' }]
  const open = (actor: string, target: Partial<MemberDto> = {}, inVoice = true, roomMuted = false) =>
    mount(MemberMenu, {
      props: { me: me(actor), member: member(target), channelId: inVoice ? 'v1' : null, roomMuted, voiceChannels, x: 10, y: 10 },
      global: { stubs: { teleport: true } },
    })
  const labels = (w: ReturnType<typeof open>): string[] =>
    w.findAll('[role^="menuitem"]').map((b) => b.text())
  const click = async (w: ReturnType<typeof open>, label: string): Promise<void> => {
    const item = w.findAll('[role^="menuitem"]').find((b) => b.text() === label)
    if (!item) throw new Error(`no "${label}" in ${labels(w).join(', ')}`)
    await item.trigger('click')
    await flushPromises()
  }

  const voice = ['Room Mute', 'Server Mute', 'Server Deafen', 'Disconnect', 'Lounge']
  it.each([
    ['Member', 'Member', []],
    ['Moderator', 'Member', voice],
    ['Moderator', 'Moderator', []],
    ['Moderator', 'Admin', []],
    ['Admin', 'Member', [...voice, 'Member', 'Moderator', 'Kick from Server']],
    ['Admin', 'Admin', []],
    ['Owner', 'Admin', [...voice, 'Member', 'Moderator', 'Admin', 'Kick from Server']],
    ['Admin', 'Owner', []],
  ])('%s on %s', (actor, target, expected) => {
    expect(labels(open(actor, { role: target }))).toEqual(expected)
  })

  it('offers nothing on yourself, and no Disconnect for someone who is not in a call here', () => {
    expect(labels(open('Admin', { userId: 'me' }))).toEqual([])
    expect(labels(open('Moderator', {}, false))).toEqual(['Server Mute', 'Server Deafen'])
  })

  const ticks = (w: ReturnType<typeof open>): Record<string, string | undefined> =>
    Object.fromEntries(w.findAll('[role="menuitemcheckbox"]').map((b) => [b.text(), b.attributes('aria-checked')]))

  it('Room Mute: for the channel it was opened in, with its own tick', async () => {
    reply = () => ({ status: 200, body: { muted: true, applied: true } })
    await click(open('Moderator'), 'Room Mute')
    expect(calls[0]).toMatchObject({ method: 'PUT', path: '/api/guilds/g1/channels/v1/members/ann/room-mute', body: { muted: true } })
    const muted = open('Moderator', {}, true, true)
    expect(ticks(muted)).toEqual({ 'Room Mute': 'true', 'Server Mute': 'false', 'Server Deafen': 'false' })
    await click(muted, 'Room Mute')
    expect(calls[1]?.body).toEqual({ muted: false })
    expect(notice()).toBe('')
  })

  it('says when a Room Mute is saved but not in effect yet', async () => {
    reply = () => ({ status: 200, body: { muted: true, applied: false } })
    await click(open('Moderator'), 'Room Mute')
    expect(notice()).toContain('Saved, but the voice server can')
  })

  it('mutes, shows the current state, and unmutes', async () => {
    await click(open('Moderator'), 'Server Mute')
    expect(calls[0]).toMatchObject({ method: 'PATCH', path: '/api/guilds/g1/members/ann', body: { serverMuted: true } })
    const muted = open('Moderator', { serverMuted: true })
    expect(ticks(muted)).toEqual({ 'Room Mute': 'false', 'Server Mute': 'true', 'Server Deafen': 'false' })
    await click(muted, 'Server Mute')
    expect(calls[1]?.body).toEqual({ serverMuted: false })
    expect(notice()).toBe('')
  })

  it('says when a mute is saved but not in effect yet', async () => {
    reply = () => ({ status: 200, body: { member: member(), applied: false } })
    await click(open('Moderator'), 'Server Mute')
    expect(notice()).toBe("Saved, but the voice server can't be reached, so it isn't in effect yet. It will be retried.")
  })

  it('disconnects, and passes on why it could not', async () => {
    reply = () => ({ status: 409, body: { detail: "That person isn't in a voice channel here." } })
    const w = open('Moderator')
    await click(w, 'Disconnect')
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/api/guilds/g1/members/ann/voice/disconnect' })
    expect(notice()).toBe("That person isn't in a voice channel here.")
    expect(w.emitted('close')).toHaveLength(1)
  })

  it.each([
    ['moved', 'Moved Ann to Lounge.'],
    ['left', "Ann left General but didn't arrive in Lounge."],
    ['returned', 'Ann left and came back to General, so they stay there.'],
    ['unknown', "The voice server can't be reached, so it isn't clear whether Ann was moved."],
  ])('moves out of the channel it was opened in and reports: %s', async (outcome, text) => {
    reply = () => ({ status: 200, body: { outcome } })
    await click(open('Moderator'), 'Lounge')
    expect(calls[0]).toMatchObject({
      method: 'POST',
      path: '/api/guilds/g1/members/ann/voice/move',
      body: { fromChannelId: 'v1', toChannelId: 'v2' },
    })
    expect(notice()).toBe(text)
  })

  it('changes a role, but does nothing for the one they already have', async () => {
    const w = open('Admin')
    await click(w, 'Member')
    expect(calls).toHaveLength(0)
    await click(w, 'Moderator')
    expect(calls[0]?.body).toEqual({ role: 'Moderator' })
  })

  it('asks before kicking', async () => {
    // Closing clears the parent's selection, so it has to come last.
    const order: string[] = []
    const w = mount(MemberMenu, {
      props: {
        me: me('Admin'), member: member(), channelId: 'v1', roomMuted: false, voiceChannels, x: 10, y: 10,
        onKick: () => order.push('kick'),
        onClose: () => order.push('close'),
      },
      global: { stubs: { teleport: true } },
    })
    await click(w, 'Kick from Server')
    expect(calls).toHaveLength(0)
    expect(order).toEqual(['kick', 'close'])
  })
})

describe('KickDialog', () => {
  const open = () => mount(KickDialog, { props: { member: member() }, global: { stubs: { teleport: true } } })

  it('sends the reason so that accents and emoji survive', async () => {
    reply = () => ({ status: 204 })
    const w = open()
    await w.find('input').setValue('  läuft 🎉 ')
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(calls[0]).toMatchObject({ method: 'DELETE', path: '/api/guilds/g1/members/ann' })
    expect(decodeURIComponent(calls[0]?.reason ?? '')).toBe('läuft 🎉')
    expect(calls[0]?.reason).toMatch(/^[\x20-\x7e]+$/)
    expect(w.emitted('close')).toHaveLength(1)
  })

  it('needs no reason, and stays open with the message if it fails', async () => {
    reply = () => ({ status: 403, body: { detail: 'You can only act on lower-ranked members.' } })
    const w = open()
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(calls[0]?.reason).toBeNull()
    expect(w.text()).toContain('You can only act on lower-ranked members.')
    expect(w.emitted('close')).toBeUndefined()
  })
})

describe('ServerSettings', () => {
  const entry = (n: number, over: Partial<AuditLogEntryDto> = {}): AuditLogEntryDto => ({
    id: `e${n}`,
    actorId: 'me',
    action: 'member.server_mute',
    targetUserId: 'ann',
    channelId: null,
    reason: null,
    changes: { actor: 'Me', target: 'Ann' },
    createdAt: '2026-01-01T00:00:00Z',
    ...over,
  })
  const open = (actor: string, tab: 'members' | 'log', members: MemberDto[] = []) =>
    mount(ServerSettings, {
      props: { guildId: 'g1', guildName: 'Test', me: me(actor), members, tab },
      global: { stubs: { teleport: true } },
    })

  it('lets a role be changed only where it is allowed', async () => {
    const w = open('Admin', 'members', [
      me('Admin'),
      member(),
      member({ userId: 'bob', role: 'Admin' }),
      member({ userId: 'oz', role: 'Owner' }),
    ])
    const selects = w.findAll('select')
    expect(selects).toHaveLength(1)
    expect(selects[0]?.findAll('option').map((o) => o.text())).toEqual(['Member', 'Moderator'])
    await selects[0]?.setValue('Moderator')
    await flushPromises()
    expect(calls[0]).toMatchObject({ path: '/api/guilds/g1/members/ann', body: { role: 'Moderator' } })
  })

  it('puts the old role back when the change is refused', async () => {
    reply = () => ({ status: 403, body: { detail: 'No.' } })
    const w = open('Admin', 'members', [member()])
    await w.find('select').setValue('Moderator')
    await flushPromises()
    expect(w.find('select').element.value).toBe('Member')
    expect(notice()).toBe('No.')
  })

  it('tells the log as sentences, with reasons', async () => {
    reply = () => ({
      status: 200,
      body: [
        entry(1, { reason: 'too loud' }),
        entry(2, { action: 'member.role_update', changes: { actor: 'Me', target: 'Ann', before: 'Member', after: 'Admin' } }),
        entry(3, { action: 'member.voice_disconnect', changes: { actor: 'Me', target: 'Ann', channel: 'General' } }),
        entry(4, { action: 'member.something_new' }),
        entry(5, { action: 'member.voice_move', changes: { actor: 'Me', target: 'Ann', from: 'A', to: 'B', outcome: 'moved' } }),
        entry(6, { action: 'member.voice_move', changes: { actor: 'Me', target: 'Ann', from: 'A', to: 'B', outcome: 'left' } }),
        entry(7, { action: 'member.room_mute', changes: { actor: 'Me', target: 'Ann', channel: 'General' } }),
        entry(8, { action: 'member.room_unmute', changes: { actor: 'Me', target: 'Ann', channel: 'General' } }),
      ],
    })
    const w = open('Moderator', 'log')
    await flushPromises()
    const rows = w.findAll('li').map((l) => l.text())
    expect(rows[0]).toContain('Me server-muted Ann')
    expect(rows[0]).toContain('too loud')
    expect(rows[1]).toContain("Me changed Ann's role from Member to Admin")
    expect(rows[2]).toContain('Me disconnected Ann from General')
    expect(rows[3]).toContain('Me: member.something_new (Ann)')
    expect(rows[4]).toContain('Me moved Ann from A to B')
    expect(rows[5]).toContain("Me tried to move Ann from A to B (they left but didn't arrive)")
    expect(rows[6]).toContain('Me muted Ann in General')
    expect(rows[7]).toContain('Me lifted the room mute of Ann in General')
  })

  it('loads older entries from where it left off', async () => {
    reply = (c) => ({
      status: 200,
      body: c.path.includes('before=') ? [entry(50)] : Array.from({ length: 50 }, (_, i) => entry(i)),
    })
    const w = open('Moderator', 'log')
    await flushPromises()
    await w.find('[data-test="older"]').trigger('click')
    await flushPromises()
    expect(calls[1]?.path).toBe('/api/guilds/g1/audit-log?before=e49')
    expect(w.findAll('li')).toHaveLength(51)
    expect(w.find('[data-test="older"]').exists()).toBe(false)
  })
})

describe('NoticeToast', () => {
  it('shows the notice, announces it, and can be dismissed', async () => {
    const w = mount(NoticeToast)
    expect(w.text()).toBe('')
    useNoticesStore().show('A moderator muted you.')
    await flushPromises()
    expect(w.find('[role="status"]').text()).toContain('A moderator muted you.')
    await w.find('button').trigger('click')
    expect(notice()).toBe('')
  })
})
