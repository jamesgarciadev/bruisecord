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
  // R3 harness: per-channel fake rooms (own event maps + disconnect spy) so tests can tell
  // which room the store actually ended up in — and spot ghost connections.
  const makeRoom = (id: string) => {
    const events = new Map<string, Array<(...args: unknown[]) => void>>()
    const roomDisconnect = vi.fn<() => Promise<void>>(async () => undefined)
    const room = {
      on: (event: string, cb: (...args: unknown[]) => void) => {
        const list = events.get(event) ?? []
        list.push(cb)
        events.set(event, list)
      },
      localParticipant: { sid: `local-sid-${id}`, identity: 'user-1', setMicrophoneEnabled },
      remoteParticipants: new Map(),
      disconnect: roomDisconnect,
    }
    return { id, room, events, disconnect: roomDisconnect }
  }
  const joinVoiceChannel = vi.fn<(channelId: string) => Promise<unknown>>(async () => fakeRoom)
  const startMic = vi.fn<() => Promise<unknown>>(async () => null)
  const stopMic = vi.fn<(handle: unknown) => Promise<void>>(async () => undefined)
  const voiceStateUpdate = vi.fn<(...args: unknown[]) => Promise<void>>(async (..._args: unknown[]) => undefined)
  return {
    roomEvents,
    setMicrophoneEnabled,
    disconnect,
    fakeRoom,
    makeRoom,
    joinVoiceChannel,
    startMic,
    stopMic,
    voiceStateUpdate,
  }
})

vi.mock('@/lib/livekit', () => ({ joinVoiceChannel: m.joinVoiceChannel }))
vi.mock('@/lib/mic', () => ({ startMic: m.startMic, stopMic: m.stopMic }))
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
    localStorage.clear() // mute/deafen are saved across sessions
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
    localStorage.clear() // mute/deafen are saved across sessions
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

  it('stops the mic and reports muted when the SDK mute call fails', async () => {
    const stop = vi.fn<() => Promise<void>>(async () => undefined)
    m.startMic.mockResolvedValueOnce({ setGain: () => undefined, talk: () => true, level: () => 0, stop })
    const voice = await joinedVoice()
    m.voiceStateUpdate.mockClear()
    m.setMicrophoneEnabled.mockRejectedValueOnce(new Error('sdk failure'))
    await voice.toggleMic()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(voice.micMuted).toBe(true)
    expect(m.voiceStateUpdate).toHaveBeenLastCalledWith('ch-1', true, false, false, false)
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

// ---- R3: fast channel switching (architect review 2026-12-27) ----
// Three race conditions in join()/leave(), each pinned by a failing-first test.
// joinVoiceChannel hands out controllable fake rooms; disconnect/join timing is gated so
// the race windows are deterministic instead of timing-dependent.

function deferredVoid() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0))

describe('voice store — R3 fast channel switching', () => {
  beforeEach(() => {
    localStorage.clear() // mute/deafen are saved across sessions
    setActivePinia(createPinia())
    vi.clearAllMocks()
    m.roomEvents.clear()
  })

  it('R3a: a quick A→B→A switch lands on A — the last click wins', async () => {
    // The first join to A gets a room whose disconnect we gate, opening the window in
    // which the old code dropped a click on A (stale channelId guard) and kept B.
    const roomA = m.makeRoom('A')
    const gate = deferredVoid()
    roomA.disconnect.mockImplementation(() => gate.promise)
    let aServed = false
    m.joinVoiceChannel.mockImplementation(async (id: string) => {
      if (id === 'A' && !aServed) {
        aServed = true
        return roomA.room
      }
      return m.makeRoom(id).room
    })

    const voice = useVoiceStore()
    await voice.join('A')
    expect(voice.channelId).toBe('A')

    const pB = voice.join('B') // enters the gated teardown window (status/channelId stale = A)
    await tick()
    const pA = voice.join('A') // the LAST click — the old code drops it on the stale guard
    gate.resolve()
    await Promise.allSettled([pB, pA])
    await tick()

    expect(voice.channelId).toBe('A')
    expect(voice.status).toBe('connected')
    expect(m.joinVoiceChannel).not.toHaveBeenCalledWith('B')
  })

  it('R3b: a click inside the teardown window cannot spawn a second concurrent join', async () => {
    const roomA = m.makeRoom('A')
    const gate = deferredVoid()
    roomA.disconnect.mockImplementation(() => gate.promise)
    // Every room the store connects to, so a ghost (created but never disconnected while
    // a different room is current) is caught.
    const served: Array<{ id: string; disconnected: () => boolean }> = []
    m.joinVoiceChannel.mockImplementation(async (id: string) => {
      const r = id === 'A' && served.length === 0 ? roomA : m.makeRoom(id)
      served.push({ id, disconnected: () => r.disconnect.mock.calls.length > 0 })
      return r.room
    })

    const voice = useVoiceStore()
    await voice.join('A')
    const pB = voice.join('B') // teardown window opens
    await tick()
    const pC = voice.join('C') // third channel — the old code starts a SECOND join here
    gate.resolve()
    await Promise.allSettled([pB, pC])
    await tick()

    expect(voice.channelId).toBe('C')
    const ghosts = served.filter((s) => s.id !== 'C' && !s.disconnected())
    expect(ghosts).toEqual([])
  })

  it('R3c: leaving while a join is still connecting never starts the mic', async () => {
    // The join to A is gated so the store sits in 'connecting' (room.value still null —
    // the old leave() had nothing to close and the join then took the mic live anyway).
    let releaseJoin!: (room: unknown) => void
    const joinGate = new Promise<unknown>((res) => {
      releaseJoin = res
    })
    m.joinVoiceChannel.mockImplementation(() => joinGate)

    const voice = useVoiceStore()
    const pJoin = voice.join('A') // status='connecting', room.value still null
    await tick()
    expect(voice.status).toBe('connecting')
    voice.leave() // user clicks Disconnect before the room exists
    releaseJoin(m.makeRoom('A').room) // the join completes anyway
    await pJoin
    await tick()

    expect(m.startMic).not.toHaveBeenCalled() // mic must never go live after Disconnect
    expect(voice.status).toBe('idle')
    expect(voice.channelId).toBeNull()
  })
})