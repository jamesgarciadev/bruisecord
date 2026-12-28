// Lock In on screen: picking people, the two bars, and why someone is silent.
import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import LockInBars from '@/components/voice/LockInBars.vue'
import VoiceRoster from '@/components/voice/VoiceRoster.vue'
import VolumeBar from '@/components/voice/VolumeBar.vue'
import type { ParticipantView } from '@/lib/participants'
import { useAudioStore } from '@/stores/audio'
import { useLockInStore } from '@/stores/lockIn'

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
