// Voice store unit tests (bible §6.3/§6.4): deafen semantics, mic toggle revert, and the
// §6.3 step 6 gateway reporting (join → report, disconnect → report null, 30 s heartbeat).
// LiveKit / mic / sounds / gateway are mocked — these cover store logic, not SDK behaviour.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { RoomEvent } from 'livekit-client'

import { useVoiceStore } from '@/stores/voice'

const m = vi.hoisted(() => {
  const roomEvents = new Map<string, Array<(...args: unknown[]) => void>>()
  const setMicrophoneEnabled = vi.fn<(enabled: boolean) => Promise<void>>(async () => undefined)
  const disconnect = vi.fn<() => Promise<void>>(async () => undefined)
  const fakeRoom = {
    on: (event: string, cb: (...args: unknown[]) => void) => {
      const list = roomEvents.get(event) ?? []
      list.push(cb)
      roomEvents.set(event, list)
    },
    localParticipant: { sid: 'local-sid', identity: 'user-1', setMicrophoneEnabled },
    remoteParticipants: new Map(),
    disconnect,
  }
  const voiceStateUpdate = vi.fn<(...args: unknown[]) => Promise<void>>(async (..._args: unknown[]) => undefined)
  return { roomEvents, setMicrophoneEnabled, disconnect, fakeRoom, voiceStateUpdate }
})

vi.mock('@/lib/livekit', () => ({ joinVoiceChannel: vi.fn<(channelId: string) => Promise<unknown>>(async () => m.fakeRoom) }))
vi.mock('@/lib/mic', () => ({
  startMic: vi.fn<() => Promise<unknown>>(async () => null),
  stopMic: vi.fn<(handle: unknown) => Promise<void>>(async () => undefined),
}))
vi.mock('@/lib/sounds', () => ({
  playDeafenTone: vi.fn<() => void>(),
  playJoinTone: vi.fn<() => void>(),
  playLeaveTone: vi.fn<() => void>(),
  playMuteTone: vi.fn<() => void>(),
  playUndeafenTone: vi.fn<() => void>(),
  playUnmuteTone: vi.fn<() => void>(),
  setToneContext: vi.fn<(ctx: unknown) => void>(),
  setToneVolume: vi.fn<(volume: number) => void>(),
}))
vi.mock('@/lib/gateway', () => ({
  gateway: {
    voiceStateUpdate: (...args: unknown[]) => m.voiceStateUpdate(...args),
  },
}))

function emit(event: string, ...args: unknown[]): void {
  for (const cb of m.roomEvents.get(event) ?? []) cb(...args)
}

async function joinedVoice() {
  const voice = useVoiceStore()
  await voice.join('ch-1')
  return voice
}

describe('voice store — §6.4 deafen semantics', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    m.roomEvents.clear()
  })

  it('toggleDeafen() deafens: sets deafened + auto-mutes the mic', async () => {
    const voice = await joinedVoice()
    expect(voice.micMuted).toBe(false)
    await voice.toggleDeafen()
    expect(voice.deafened).toBe(true)
    expect(voice.micMuted).toBe(true)
    expect(m.setMicrophoneEnabled).toHaveBeenCalledWith(false)
  })

  it('undeafening restores audio but leaves the mic muted (Discord behaviour)', async () => {
    const voice = await joinedVoice()
    await voice.toggleDeafen()
    await voice.toggleDeafen()
    expect(voice.deafened).toBe(false)
    expect(voice.micMuted).toBe(true)
  })
})

describe('voice store — §6.3 gateway reporting', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    m.roomEvents.clear()
  })

  it('reports the voice state on join and re-reports on mute toggle', async () => {
    const voice = await joinedVoice()
    expect(m.voiceStateUpdate).toHaveBeenCalledWith('ch-1', false, false, false, false)
    await voice.toggleMic()
    expect(voice.micMuted).toBe(true)
    expect(m.voiceStateUpdate).toHaveBeenCalledWith('ch-1', true, false, false, false)
  })

  it('reverts the mute flag when the SDK call fails', async () => {
    m.setMicrophoneEnabled.mockRejectedValueOnce(new Error('sdk failure'))
    const voice = await joinedVoice()
    await voice.toggleMic()
    expect(voice.micMuted).toBe(false)
  })

  it('reports a leave (channelId null) when the room disconnects', async () => {
    const voice = await joinedVoice()
    m.voiceStateUpdate.mockClear()
    emit(RoomEvent.Disconnected)
    expect(voice.status).toBe('idle')
    expect(voice.channelId).toBeNull()
    expect(m.voiceStateUpdate).toHaveBeenCalledWith(null, false, false, false, false)
  })

  it('re-sends the state every 30 s while in the room (§6.3 heartbeat)', async () => {
    vi.useFakeTimers()
    try {
      const voice = await joinedVoice()
      m.voiceStateUpdate.mockClear()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(m.voiceStateUpdate).toHaveBeenCalledTimes(1)
      expect(m.voiceStateUpdate).toHaveBeenCalledWith('ch-1', false, false, false, false)
      voice.leave()
    } finally {
      vi.useRealTimers()
    }
  })
})