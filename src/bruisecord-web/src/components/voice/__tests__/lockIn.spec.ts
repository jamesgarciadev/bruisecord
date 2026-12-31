// Lock In on screen: picking people, the two bars, and why someone is silent.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import LockInBars from '@/components/voice/LockInBars.vue'
import LockInInvite from '@/components/voice/LockInInvite.vue'
import VoiceRoster from '@/components/voice/VoiceRoster.vue'
import VolumeBar from '@/components/voice/VolumeBar.vue'
import type { LockInGroupDto } from '@/lib/api'
import type { ParticipantView } from '@/lib/participants'
import { useAudioStore } from '@/stores/audio'
import { useLockInStore } from '@/stores/lockIn'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInGroupStore } from '@/stores/lockInGroup'

const person = (identity: string, over: Partial<ParticipantView> = {}): ParticipantView => ({
  sid: identity,
  identity,
  name: identity[0]?.toUpperCase() + identity.slice(1),
  isYou: false,
  speaking: false,
  micMuted: false,
  moderatorMuted: false,
  ...over,
})
const me = person('me', { isYou: true })
const room = [me, person('ann'), person('bob'), person('cy')]

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

const roster = (participants = room) => mount(VoiceRoster, { props: { participants } })
type Wrapper = ReturnType<typeof roster>
const button = (w: { findAll: Wrapper['findAll'] }, label: string) => {
  const b = w.findAll('button').find((x) => x.text() === label || x.attributes('aria-label') === label)
  if (!b) throw new Error(`no button "${label}"`)
  return b
}
const names = (w: Wrapper, group: string): string[] =>
  w.findAll(`ul[aria-label^="${group}"] [data-name]`).map((x) => x.text())
const row = (w: Wrapper, name: string) => w.findAll('li').find((x) => x.text().includes(name))!

describe('VolumeBar', () => {
  it('shows the icon, the number, then the slider, and reports both controls', async () => {
    const w = mount(VolumeBar, { props: { label: 'Ann', level: 0.68, muted: false } })
    expect(w.findAll('button, output, input').map((x) => x.element.tagName)).toEqual(['BUTTON', 'OUTPUT', 'INPUT'])
    expect(w.find('output').text()).toBe('68')
    await w.find('input').setValue('30')
    expect(w.emitted('level')).toEqual([[0.3]])
    await button(w, 'Mute Ann').trigger('click')
    expect(w.emitted('toggleMute')).toHaveLength(1)
    await w.setProps({ muted: true })
    expect(button(w, 'Unmute Ann').exists()).toBe(true)
    expect(w.find('output').text()).toBe('68')
  })
})

describe('VoiceRoster', () => {
  it('Lock In: pick people, start, and the list shows the two groups', async () => {
    const w = roster()
    await button(w, 'Lock In').trigger('click')
    expect(w.findAll('input[type=checkbox]')).toHaveLength(3) // not yourself
    expect(button(w, 'Start').attributes('disabled')).toBeDefined()
    await row(w, 'Ann').find('input[type=checkbox]').setValue(true)
    await row(w, 'Cy').find('input[type=checkbox]').setValue(true)
    await button(w, 'Start').trigger('click')
    expect(useLockInStore().picks).toEqual(['ann', 'cy'])
    expect(names(w, 'Locked in')).toEqual(['Ann', 'Cy'])
    expect(names(w, 'Everyone else')).toEqual(['Bob'])
    expect(w.findAll('input[type=checkbox]')).toHaveLength(0)
  })

  it('starts with last time’s people ticked, if they are here; cancel changes nothing', async () => {
    useLockInStore().picks = ['bob', 'gone']
    const w = roster()
    await button(w, 'Lock In').trigger('click')
    const ticked = w.findAll<HTMLInputElement>('input[type=checkbox]').map((x) => x.element.checked)
    expect(ticked).toEqual([false, true, false])
    await row(w, 'Ann').find('input[type=checkbox]').setValue(true)
    await button(w, 'Cancel').trigger('click')
    expect([useLockInStore().on, useLockInStore().picks]).toEqual([false, ['bob', 'gone']])
  })

  it('someone ticked who leaves before Start is not counted', async () => {
    const w = roster()
    await button(w, 'Lock In').trigger('click')
    await row(w, 'Ann').find('input[type=checkbox]').setValue(true)
    await w.setProps({ participants: [me, person('bob')] })
    expect(button(w, 'Start').attributes('disabled')).toBeDefined()
  })

  it('moves people between the groups while on, but keeps the last one', async () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    const w = roster()
    expect(button(w, 'Move Ann to everyone else').attributes('disabled')).toBeDefined()
    await button(w, 'Lock in Bob').trigger('click')
    await button(w, 'Move Ann to everyone else').trigger('click')
    expect(lockIn.picks).toEqual(['bob'])
    expect(names(w, 'Everyone else')).toEqual(['Ann', 'Cy'])
  })

  it('is not offered when you are alone', () => {
    expect(roster([me]).text()).not.toContain('Lock In')
  })

  it('F6: says why someone is silent, naming every reason', async () => {
    useAudioStore().toggleParticipantMute('ann')
    useLockInStore().start(['ann', 'bob', 'cy'])
    const w = roster([
      me,
      person('ann', { micMuted: true, moderatorMuted: true }),
      person('bob', { micMuted: true }),
      person('cy'),
    ])
    expect(row(w, 'Ann').text()).toContain('Muted by you, muted by a moderator')
    expect(row(w, 'Bob').text()).toContain('Muted themselves')
    expect(row(w, 'Cy').text()).not.toMatch(/muted/i)
  })

  it('each person has their own bar, also without Lock In; you have none', async () => {
    const audio = useAudioStore()
    const w = roster()
    expect(w.findAllComponents(VolumeBar)).toHaveLength(3)
    expect(w.findAll('input[type=range]').map((x) => x.attributes('max'))).toEqual(['100', '100', '100'])
    expect(w.find('[data-mark]').exists()).toBe(false)
    await row(w, 'Ann').find('input[type=range]').setValue('40')
    expect(audio.participantVolume('ann')).toBe(0.4)
    await button(w, 'Mute Ann for you').trigger('click')
    expect(audio.participantMuted('ann')).toBe(true)
    expect(audio.participantVolume('ann')).toBe(0.4)
  })

  it('passes a right-click on', async () => {
    const w = roster()
    await row(w, 'Ann').trigger('contextmenu')
    expect(w.emitted('menu')?.[0]?.[0]).toBe('ann')
  })
})

describe('Shared Lock In', () => {
  let sent: string[]
  /** 'ann' joined, 'ann?' invited, 'ann-' declined; the first is the starter. */
  const group = (id: string, ...people: string[]): LockInGroupDto => ({
    id,
    starterId: people[0]!,
    people: people.map((p) => ({ userId: p.replace(/[?-]$/, ''), state: p.endsWith('?') ? 'invited' : p.endsWith('-') ? 'declined' : 'joined' })),
  })
  const server = (...groups: LockInGroupDto[]): void => useGuildsStore().setLockIns('A', groups)
  beforeEach(() => {
    sent = []
    vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
      if (path === '/api/conversations') return { ok: true, status: 200, statusText: '', text: async () => '[]' } // asked for with every connection
      sent.push(`${init.method} ${path.replace('/api/channels/A/lock-in', '') || '/'} ${init.body ?? ''}`.trim())
      return { ok: true, status: 200, statusText: '', text: async () => '{"group":null,"skipped":[]}' }
    })
    useAuthStore().user = { id: 'me' } as never
    useGuildsStore().hydrate({ guilds: [], presences: [], voiceStates: [], lockIns: [], channels: [{ id: 'A', guildId: 'g' }] } as never)
    vi.spyOn(useGuildsStore(), 'voiceStateName').mockImplementation((id: string) => id[0]!.toUpperCase() + id.slice(1))
    useLockInGroupStore().enter('A')
  })

  it('G1: the invitation names who asks and who is in it, and stays until answered', async () => {
    const w = mount(LockInInvite)
    expect(w.text()).toBe('')
    server(group('1', 'ann', 'bob', 'cy?', 'me?'))
    useGuildsStore().lockInInvited = { channelId: 'A', groupId: '1', fromUserId: 'bob' }
    await nextTick()
    expect(w.text()).toContain('Bob wants to lock in with you: Ann, Cy.')
    expect(w.text()).toContain("You'll hear the group, and everyone else is muted for you.")
    await button(w, 'Join').trigger('click')
    await flushPromises()
    server(group('1', 'ann', 'bob', 'cy?', 'me'))
    await nextTick()
    expect([sent, w.text()]).toEqual([['POST /1/join'], ''])
  })

  it('G12: "Not now" closes it; the list keeps a way in', async () => {
    const w = mount(LockInInvite)
    server(group('1', 'ann', 'me?'))
    await nextTick()
    expect(w.text()).toContain('Ann wants to lock in with you.')
    await button(w, 'Not now').trigger('click')
    await flushPromises()
    server(group('1', 'ann', 'me-'))
    await nextTick()
    expect(w.text()).toBe('')
    const r = roster()
    await button(r, 'Join Ann’s Lock In').trigger('click')
    await flushPromises()
    expect(sent).toEqual(['POST /1/decline', 'POST /1/join'])
  })

  it('two invitations at once are two banners', async () => {
    const w = mount(LockInInvite)
    server(group('1', 'ann', 'me?'), group('2', 'bob', 'me?'))
    await nextTick()
    await w.findAll('button').filter((b) => b.text() === 'Join')[1]!.trigger('click')
    await flushPromises()
    expect(sent).toEqual(['POST /2/join'])
  })

  it('Start invites; people in another Lock In are greyed out, also if they were picked last time', async () => {
    useLockInStore().picks = ['bob', 'ann']
    server(group('1', 'bob', 'zed'))
    const w = roster()
    await button(w, 'Lock In').trigger('click')
    const boxes = w.findAll<HTMLInputElement>('input[type=checkbox]').map((x) => [x.element.checked, x.element.disabled])
    expect(boxes).toEqual([[true, false], [false, true], [false, false]])
    expect(row(w, 'Bob').text()).toContain('In a Lock In')
    await button(w, 'Start').trigger('click')
    await flushPromises()
    expect(sent).toEqual(['POST / {"userIds":["ann"]}'])
  })

  it('G5: more than nine others can not be started', async () => {
    const many = Array.from({ length: 10 }, (_, i) => person(`p${i}`))
    const w = roster([me, ...many])
    await button(w, 'Lock In').trigger('click')
    for (const box of w.findAll('input[type=checkbox]')) await box.setValue(true)
    expect(button(w, 'Start').attributes('disabled')).toBeDefined()
    expect(w.text()).toContain('Up to 10 people, including you.')
    await w.findAll('input[type=checkbox]')[0]!.setValue(false)
    expect(button(w, 'Start').attributes('disabled')).toBeUndefined()
  })

  it('the list says who has not joined, and shows the group numbers', () => {
    server(group('1', 'cy', 'zed'), group('2', 'me', 'ann?', 'bob-'))
    const w = roster()
    expect(names(w, 'Locked in')).toEqual(['Ann', 'Bob'])
    expect(row(w, 'Ann').text()).toContain('No answer yet')
    expect(row(w, 'Bob').text()).toContain('Not joined')
    expect(row(w, 'Cy').find('[aria-label="Lock In 1"]').exists()).toBe(true)
    expect(row(w, 'Me').find('[aria-label="Lock In 2"]').exists()).toBe(true)
    expect(row(w, 'Ann').find('[aria-label^="Lock In"]').exists()).toBe(false)
    expect(row(w, 'Cy').text()).toContain('In another Lock In')
    expect(row(w, 'Me').text()).not.toContain('another')
    server(group('2', 'me', 'ann'))
    return nextTick().then(() => expect(row(w, 'Ann').text()).not.toContain('another'))
  })

  it('someone who joins another Lock In while you are choosing is left out', async () => {
    const w = roster()
    await button(w, 'Lock In').trigger('click')
    for (const box of w.findAll('input[type=checkbox]').slice(0, 2)) await box.setValue(true)
    server(group('1', 'bob', 'zed'))
    await nextTick()
    await button(w, 'Start').trigger('click')
    await flushPromises()
    expect(sent).toEqual(['POST / {"userIds":["ann"]}'])
  })

  it('the lock buttons invite and remove, and say why they are off', async () => {
    server(group('1', 'me', 'ann', 'bob'))
    const w = roster()
    await button(w, 'Lock in Cy').trigger('click')
    await flushPromises()
    await button(w, 'Move Ann to everyone else').trigger('click')
    await flushPromises()
    expect(sent).toEqual(['POST /1/invites {"userIds":["cy"]}', 'DELETE /1/people/ann'])
    server(group('1', 'ann', 'me', 'bob'))
    await nextTick()
    const off = button(w, 'Move Bob to everyone else')
    expect([off.attributes('disabled'), off.attributes('title')]).toEqual(['', 'Only the person who started it can remove someone'])
  })

  it('the bars say it is shared, and End leaves the group', async () => {
    server(group('1', 'ann', 'me'))
    const w = mount(LockInBars, { props: { participants: room } })
    expect(w.text()).toContain('Shared with your group. The rest of the room can still hear you.')
    await button(w, 'End Lock In').trigger('click')
    await flushPromises()
    expect([sent, w.text()]).toEqual([['DELETE /1/me'], ''])
  })
})

describe('LockInBars', () => {
  const bars = (participants = room) => mount(LockInBars, { props: { participants } })

  it('shows nothing while off', () => {
    expect(bars().text()).toBe('')
  })

  it('shows two bars, locked in first, with counts, and each controls its group', async () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    const w = bars()
    const [chosen, others] = w.findAllComponents(VolumeBar)
    expect(w.text()).toMatch(/Locked in \(1\).*Everyone else \(2\)/s)
    await others!.find('input').setValue('45')
    expect(lockIn.bars.others).toEqual({ volume: 0.45, muted: false })
    await chosen!.find('button').trigger('click')
    expect(lockIn.bars.chosen).toEqual({ volume: 1, muted: true })
  })

  it('B6: both go to 150 with a mark at 100, and show a saved level above it', async () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    lockIn.setVolume('chosen', 1.35)
    const w = bars()
    const sliders = w.findAll<HTMLInputElement>('input[type=range]')
    expect(sliders.map((x) => x.attributes('max'))).toEqual(['150', '150'])
    expect(w.findAll('[data-mark]')).toHaveLength(2)
    expect([w.find('output').text(), sliders[0]!.element.value]).toEqual(['135', '135'])
    await sliders[1]!.setValue('150')
    expect(lockIn.bars.others).toEqual({ volume: 1.5, muted: false })
  })

  it('says when none of the chosen are here, and stays on', async () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    const w = bars()
    expect(w.text()).not.toContain('None of your people are here')
    await w.setProps({ participants: [me, person('bob')] })
    expect(w.text()).toContain('None of your people are here')
    expect(lockIn.on).toBe(true)
  })

  it('ends with one click', async () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    const w = bars()
    await button(w, 'End Lock In').trigger('click')
    await nextTick()
    expect(lockIn.on).toBe(false)
    expect(w.text()).toBe('')
  })
})
