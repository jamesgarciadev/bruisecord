// Lock In as a volume rule (docs/room-mute-and-lock-in-design.md, part F).
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'

import { useAudioStore } from '@/stores/audio'
import { useLockInStore } from '@/stores/lockIn'

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

/** What you hear from each person: 1 is normal, up to 1.5 with a boost. */
const heard = (...ids: string[]): number[] => ids.map((id) => useAudioStore().effectiveVolume(id))

describe('Lock In', () => {
  it('F1: chosen heard, everyone else silent; ending puts everything back', () => {
    const audio = useAudioStore()
    const lockIn = useLockInStore()
    audio.setParticipantVolume('ann', 0.5)
    audio.setParticipantVolume('cy', 0.8)
    audio.toggleParticipantMute('dee')
    const before = heard('ann', 'bob', 'cy', 'dee')
    lockIn.start(['ann', 'bob'])
    expect(heard('ann', 'bob', 'cy', 'dee')).toEqual([0.5, 1, 0, 0])
    lockIn.toggleMute('others')
    lockIn.setVolume('chosen', 0.1)
    lockIn.stop()
    expect(heard('ann', 'bob', 'cy', 'dee')).toEqual(before)
    expect(before).toEqual([0.5, 1, 0.8, 0])
  })

  it('F2: each bar affects only its group, multiplied with the own and the output volume', () => {
    const audio = useAudioStore()
    const lockIn = useLockInStore()
    audio.setParticipantVolume('ann', 0.5)
    lockIn.start(['ann'])
    lockIn.toggleMute('others')
    expect(heard('ann', 'bob')).toEqual([0.5, 0.3])
    lockIn.setVolume('chosen', 0.5)
    expect(heard('ann', 'bob')).toEqual([0.25, 0.3])
    lockIn.toggleMute('chosen')
    expect(heard('ann', 'bob')).toEqual([0, 0.3])
    audio.setMasterVolume(0.5)
    expect(heard('bob')).toEqual([0.15])
  })

  it('a mute keeps the level, and moving the slider unmutes', () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    expect(lockIn.bars.others).toEqual({ volume: 0.3, muted: true })
    lockIn.setVolume('others', 0.4)
    expect(lockIn.bars.others).toEqual({ volume: 0.4, muted: false })
    lockIn.toggleMute('others')
    expect(lockIn.bars.others).toEqual({ volume: 0.4, muted: true })
  })

  it('starting again mutes everyone else and unmutes the chosen, whatever it was last time', () => {
    const lockIn = useLockInStore()
    lockIn.start(['ann'])
    lockIn.toggleMute('others')
    lockIn.toggleMute('chosen')
    lockIn.stop()
    lockIn.start(['ann'])
    expect(heard('ann', 'bob')).toEqual([1, 0])
  })

  it('F6: chosen does not override muting them yourself', () => {
    useAudioStore().toggleParticipantMute('ann')
    useLockInStore().start(['ann'])
    expect(heard('ann')).toEqual([0])
  })

  it('B2: the boost multiplies with the other volumes, stops at 150, and ends with Lock In', () => {
    const audio = useAudioStore()
    const lockIn = useLockInStore()
    lockIn.start(['ann', 'bob'])
    lockIn.setVolume('chosen', 9)
    lockIn.setVolume('others', 1.2)
    audio.setParticipantVolume('ann', 0.5)
    audio.setParticipantVolume('bob', 9) // a person's own bar still stops at 100
    expect(heard('ann', 'bob', 'cy')).toEqual([0.75, 1.5, 1.2])
    lockIn.stop()
    expect(heard('ann', 'bob', 'cy')).toEqual([0.5, 1, 1])
  })

  it('B6: a level above 100 survives a reload', async () => {
    useLockInStore().setVolume('chosen', 1.35)
    await nextTick()
    setActivePinia(createPinia())
    expect(useLockInStore().bars.chosen.volume).toBe(1.35)
  })

  it('needs someone to focus on, at the start and throughout', () => {
    const lockIn = useLockInStore()
    lockIn.start([])
    expect(lockIn.on).toBe(false)
    lockIn.start(['ann'])
    lockIn.togglePick('bob')
    lockIn.togglePick('ann')
    expect(lockIn.picks).toEqual(['bob'])
    lockIn.togglePick('bob')
    expect(lockIn.picks).toEqual(['bob'])
  })

  it('remembers picks and levels after a reload, but not that it was on; a new start mutes the others', async () => {
    const first = useLockInStore()
    first.start(['ann'])
    first.setVolume('chosen', 0.9)
    first.setVolume('others', 0.2)
    await nextTick()
    setActivePinia(createPinia())
    const lockIn = useLockInStore()
    expect([lockIn.on, lockIn.picks]).toEqual([false, ['ann']])
    lockIn.start(lockIn.picks)
    expect(lockIn.bars).toEqual({ chosen: { volume: 0.9, muted: false }, others: { volume: 0.2, muted: true } })
  })

  it('ignores damaged saved settings', () => {
    localStorage.setItem('bruisecord.lockIn.v1', '{"picks":[1,"ann",null],"chosen":"loud","others":7}')
    const lockIn = useLockInStore()
    expect(lockIn.picks).toEqual(['ann'])
    expect([lockIn.bars.chosen.volume, lockIn.bars.others.volume]).toEqual([1, 1.5])
  })
})

describe('muting one person for yourself', () => {
  it('keeps their level, survives a reload, and moving the slider unmutes', async () => {
    useAudioStore().setParticipantVolume('ann', 0.6)
    useAudioStore().toggleParticipantMute('ann')
    await nextTick()
    setActivePinia(createPinia())
    const audio = useAudioStore()
    expect([audio.participantMuted('ann'), audio.participantVolume('ann'), ...heard('ann')]).toEqual([true, 0.6, 0])
    audio.setParticipantVolume('ann', 0.7)
    expect([audio.participantMuted('ann'), ...heard('ann')]).toEqual([false, 0.7])
  })
})
