// R3 channel-switching races (design v2). These run the REAL store, mic.ts and livekit.ts;
// only the LiveKit Room class, the token request and the browser audio APIs are faked.
// (voice.test.ts mocks mic.ts for its whole file, which would hide the mic-ownership bugs.)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { DisconnectReason } from 'livekit-client'
import { nextTick } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

import App from '@/App.vue'
import { ApiError } from '@/lib/api'
import { watchSession } from '@/lib/session'
import { playUnmuteTone } from '@/lib/sounds'
import appRouter from '@/router'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useNoticesStore } from '@/stores/notices'
import { useVoiceStore } from '@/stores/voice'

interface Gate {
  promise: Promise<void>
  resolve: () => void
  reject: (e: Error) => void
}

const h = vi.hoisted(() => {
  const gate = (): Gate => {
    let resolve!: () => void
    let reject!: (e: Error) => void
    const promise = new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
    promise.catch(() => undefined)
    return { promise, resolve, reject }
  }

  /** Ordered record of connects, closes, chimes and gateway reports. */
  const log: string[] = []
  /** Every request for a pass. */
  const passes: string[] = []
  const rooms: FakeRoom[] = []
  // Per-channel gates, consumed by the next call for that channel. Absent = succeed at once.
  const tokenGates = new Map<string, Gate>()
  const connectGates = new Map<string, Gate>()
  const closeGates = new Map<string, Gate>()
  const sdkMicGates = new Map<string, Gate>()
  const publishGates = new Map<string, Gate>()
  const muteCallGates = new Map<string, Gate>() // the next setMicrophoneEnabled() call
  /** Channels whose token already carries a server mute/deafen. */
  const restricted = new Map<string, { canPublish: boolean; canSubscribe: boolean }>()
  const flags = { trackMuteFails: false, micCallFails: false }
  /** Channels where a mic became audible (published unmuted, or unmuted), in order. */
  const wentLive: string[] = []
  const sdkCaptures: FakeTrack[] = []
  /** Set to have remote audio arrive while connect() is still running. */
  const early: { track: unknown; pub: unknown; participant: unknown }[] = []

  function take(map: Map<string, Gate>, key: string): Gate | undefined {
    const g = map.get(key)
    map.delete(key)
    return g
  }

  interface FakeTrack {
    stopped: boolean
    enabled: boolean
    /** How loud it is right now, if it comes out of a graph; otherwise it is a microphone. */
    level?: () => number
    stop: () => void
  }
  const makeTrack = (): FakeTrack => {
    const t: FakeTrack = {
      stopped: false,
      enabled: true,
      stop: () => {
        t.stopped = true
      },
    }
    return t
  }

  /** Stands in for livekit-client's LocalAudioTrack (mute state travels with the publish). */
  class FakeLocalAudioTrack {
    isMuted = false
    source = 'unknown'
    get mediaStreamTrack(): FakeTrack {
      return this.media
    }
    constructor(
      public media: FakeTrack,
      public deviceId?: string,
    ) {}
    mute = async (): Promise<void> => {
      if (flags.trackMuteFails) throw new Error('mute failed')
      this.isMuted = true
      this.media.enabled = false
    }
    unmute = async (): Promise<void> => {
      this.isMuted = false
      this.media.enabled = true
    }
    stop = (): void => this.media.stop()
  }

  class FakeRoom {
    channel = ''
    state: 'disconnected' | 'connecting' | 'connected' = 'disconnected'
    closeCalls = 0
    remoteParticipants = new Map<string, unknown>()
    pub: { track: FakeLocalAudioTrack } | null = null
    private handlers = new Map<string, Array<(...a: unknown[]) => void>>()
    private pending: Gate | null = null

    private capture = async (o: unknown): Promise<FakeLocalAudioTrack> => {
      const g = take(sdkMicGates, this.channel)
      if (g) await g.promise
      const media = makeTrack()
      sdkCaptures.push(media)
      return new FakeLocalAudioTrack(
        media,
        (o as { deviceId?: { exact: string } } | undefined)?.deviceId?.exact,
      )
    }

    localParticipant = {
      sid: 'local',
      identity: 'user-1',
      permissions: { canPublish: true, canSubscribe: true },
      getTrackPublication: () => this.pub ?? undefined,
      createTracks: async (o: { audio?: unknown }) => [await this.capture(o.audio)],
      setMicrophoneEnabled: async (on: boolean, o?: unknown) => {
        const slow = take(muteCallGates, this.channel)
        if (slow) await slow.promise
        if (flags.micCallFails) {
          flags.micCallFails = false // one failure, so a retry loop fails a test, not hangs it
          throw new Error('sdk failure')
        }
        if (!on) {
          await this.pub?.track.mute()
        } else if (this.pub) {
          await this.pub.track.unmute()
          wentLive.push(this.channel) // like the SDK: an existing track keeps its device
        } else {
          await this.localParticipant.publishTrack(await this.capture(o))
        }
      },
      publishTrack: async (raw: FakeTrack | FakeLocalAudioTrack) => {
        const track = raw instanceof FakeLocalAudioTrack ? raw : new FakeLocalAudioTrack(raw)
        const refuse = (): void => {
          if (!this.localParticipant.permissions.canPublish) throw new Error('insufficient permissions')
        }
        refuse()
        if (!track.isMuted) wentLive.push(this.channel)
        const g = take(publishGates, this.channel)
        if (g) await g.promise
        refuse()
        this.pub = { track }
      },
      unpublishTrack: async (raw: FakeTrack | FakeLocalAudioTrack, stop?: boolean) => {
        if (stop !== false) raw.stop()
        if (this.pub?.track === raw) this.pub = null
      },
    }

    constructor() {
      rooms.push(this)
    }

    /** True while this room is transmitting the microphone. */
    get micLive(): boolean {
      return this.pub !== null && !this.pub.track.isMuted && !this.pub.track.media.stopped
    }

    on(event: string, cb: (...a: unknown[]) => void): this {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb])
      return this
    }

    emit(event: string, ...args: unknown[]): void {
      for (const cb of this.handlers.get(event) ?? []) cb(...args)
    }

    get handlerCount(): number {
      return this.handlers.size
    }

    async connect(_url: string, token: string): Promise<void> {
      this.channel = token.replace('token:', '')
      this.state = 'connecting'
      log.push(`connect:${this.channel}`)
      const g = take(connectGates, this.channel)
      if (g) {
        this.pending = g
        await g.promise
      }
      this.state = 'connected'
      this.localParticipant.permissions = restricted.get(this.channel) ?? { canPublish: true, canSubscribe: true }
      for (const e of early) {
        this.remoteParticipants.set('user-2', e.participant)
        this.emit('trackSubscribed', e.track, e.pub, e.participant)
      }
    }

    async disconnect(): Promise<void> {
      this.closeCalls++
      if (this.state === 'disconnected') return
      const g = take(closeGates, this.channel)
      if (g) await g.promise
      if (this.state === 'connecting') this.pending?.reject(new Error('cancelled'))
      const wasConnected = this.state === 'connected'
      this.state = 'disconnected'
      log.push(`closed:${this.channel}`)
      if (wasConnected) this.emit('disconnected', 1)
    }

    /** A moderator's mute/deafen, as LiveKit applies it: no publish permission drops our tracks. */
    restrict(canPublish: boolean, canSubscribe = true): void {
      const prev = this.localParticipant.permissions
      this.localParticipant.permissions = { canPublish, canSubscribe }
      if (!canPublish) {
        this.pub?.track.stop()
        this.pub = null
      }
      this.emit('participantPermissionsChanged', prev, this.localParticipant)
    }

    /** The server ends this connection (kick, shutdown). */
    serverClose(reason: number): void {
      this.state = 'disconnected'
      this.emit('disconnected', reason)
    }
  }

  return {
    gate,
    log,
    passes,
    rooms,
    tokenGates,
    connectGates,
    closeGates,
    sdkMicGates,
    publishGates,
    restricted,
    flags,
    lastReport: null as { channelId: string | null; muted: boolean; deafened: boolean } | null,
    muteCallGates,
    wentLive,
    sdkCaptures,
    early,
    take,
    makeTrack,
    FakeRoom,
    FakeLocalAudioTrack,
    gum: vi.fn<(c: unknown) => Promise<unknown>>(),
  }
})

vi.mock('livekit-client', async (orig) => ({
  ...(await orig<typeof import('livekit-client')>()),
  Room: h.FakeRoom,
  LocalAudioTrack: h.FakeLocalAudioTrack,
}))
vi.mock('@/lib/api', async (orig) => {
  const real = await orig<typeof import('@/lib/api')>()
  return {
    ...real,
    api: {
      ...real.api,
      post: async (path: string) => {
        const channel = path.split('/')[3] ?? ''
        if (path.startsWith('/api/voice/')) h.passes.push(path)
        const g = h.take(h.tokenGates, channel)
        if (g) await g.promise
        return { livekitUrl: null, token: `token:${channel}` }
      },
    },
  }
})
vi.mock('@/lib/sounds', () => ({
  playDeafenTone: vi.fn<() => void>(),
  playJoinTone: () => h.log.push('chime:join'),
  playLeaveTone: () => h.log.push('chime:leave'),
  playMuteTone: vi.fn<() => void>(),
  playUndeafenTone: vi.fn<() => void>(),
  playUnmuteTone: vi.fn<() => void>(),
  setToneContext: vi.fn<(ctx: unknown) => void>(),
  setToneVolume: vi.fn<(volume: number) => void>(),
}))
const net = vi.hoisted(() => ({ on: new Map<string, (p: unknown) => void>() }))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => net,
  disconnectGateway: async () => undefined,
  onGatewayDropped: () => undefined,
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    net.on.set(name, fn)
    return () => net.on.delete(name)
  },
  gateway: {
    voiceStateUpdate: async (channelId: string | null, muted: boolean, deafened: boolean) => {
      h.log.push(`report:${channelId}`)
      h.lastReport = { channelId, muted, deafened }
    },
  },
}))

/** One getUserMedia request: `accept()` / `deny()` answers the permission prompt. */
interface Prompt {
  track: ReturnType<typeof h.makeTrack>
  accept: () => void
  deny: () => void
}
let prompts: Prompt[] = []
let gainNodes: Array<{ gain: FakeParam }> = []
/** People being played through Web Audio right now. */
let boosted: Array<{ who: unknown; gain: { value: number } }> = []
const ctxFlags = { state: 'running', sink: 'ok' as 'ok' | 'fails' | 'missing' }
let contexts: FakeAudioContext[] = []
/** How loud the user talks into any microphone (RMS). */
let talking = 0
interface FakeNode { inputs?: Array<() => number>; gain?: { value: number }; analyser?: true }
const loudness = (n: FakeNode): number => (n.inputs ?? []).reduce((sum, f) => sum + f(), 0) * (n.gain?.value ?? 1)
const loudnessOf = (t: { stopped: boolean; enabled: boolean; level?: () => number }): number =>
  t.stopped || !t.enabled ? 0 : (t.level?.() ?? talking)

/** An AudioParam that follows its schedule on the audio clock, with no timer involved. */
class FakeParam {
  private base = 1
  private events: Array<{ at: number; value: number }> = []
  get value(): number {
    return this.events.filter((e) => e.at <= Date.now() / 1000).at(-1)?.value ?? this.base
  }
  set value(v: number) {
    this.base = v
  }
  setValueAtTime(value: number, at: number): void {
    this.events.push({ at, value })
    this.events.sort((a, b) => a.at - b.at)
  }
  cancelScheduledValues(from: number): void {
    this.events = this.events.filter((e) => e.at < from)
  }
}

class FakeAudioContext {
  get currentTime(): number {
    return Date.now() / 1000
  }
  state = ctxFlags.state
  destination = {}
  sinkId = ''
  setSinkId? = async (id: string): Promise<void> => {
    if (ctxFlags.sink === 'fails') throw new Error('no such device')
    this.sinkId = id
  }
  private onState: Array<() => void> = []
  constructor() {
    contexts.push(this)
    if (ctxFlags.sink === 'missing') delete this.setSinkId
  }
  addEventListener = (_: string, fn: () => void): void => void this.onState.push(fn)
  become(state: string): void {
    this.state = state
    for (const fn of this.onState) fn()
  }
  suspend = vi.fn<() => Promise<void>>(async () => {
    await Promise.resolve()
    this.become('suspended')
  })
  createDynamicsCompressor = () => {
    const p = () => ({ value: 0 })
    return { threshold: p(), knee: p(), ratio: p(), attack: p(), release: p(), connect: () => undefined, disconnect: () => undefined }
  }
  resumes = 0
  resume = async (): Promise<void> => {
    this.resumes++
    await Promise.resolve() // browsers never announce it during the call itself
    if (this.suspend.mock.calls.length > 0) this.become('running') // only what we suspended ourselves
  }
  close = async (): Promise<void> => undefined
  createAnalyser = () => {
    const node = {
      analyser: true as const,
      fftSize: 2048,
      inputs: [] as Array<() => number>,
      getFloatTimeDomainData: (buf: Float32Array) => void buf.fill(loudness({ inputs: node.inputs })),
    }
    return node
  }
  createMediaStreamSource = (stream: { tracks?: unknown[]; getTracks?: () => unknown[] }) => {
    const heard = (stream.tracks ?? stream.getTracks?.() ?? []) as Array<Parameters<typeof loudnessOf>[0]>
    const sound = (): number => heard.reduce((sum, t) => sum + loudnessOf(t), 0)
    const targets: FakeNode[] = []
    const entry = { who: stream.tracks?.[0], gain: { value: 0 } }
    return {
      connect: (node: FakeNode & { gain: { value: number } }) => {
        node.inputs?.push(sound)
        targets.push(node)
        if (entry.who === undefined || node.analyser) return // our own mic
        entry.gain = node.gain
        boosted.push(entry)
      },
      disconnect: () => {
        for (const n of targets) n.inputs = n.inputs?.filter((f) => f !== sound)
        boosted = boosted.filter((b) => b !== entry)
      },
    }
  }
  createGain = () => {
    const node = {
      gain: new FakeParam(),
      inputs: [] as Array<() => number>,
      connect: (to: FakeNode) => void to.inputs?.push(() => loudness(node)),
      disconnect: () => undefined,
    }
    gainNodes.push(node)
    return node
  }
  createMediaStreamDestination = () => {
    const track = h.makeTrack()
    const inputs: Array<() => number> = []
    track.level = () => loudness({ inputs })
    return { inputs, stream: { getAudioTracks: () => [track] } }
  }
}

const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0)
}
const seconds = async (n: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(n * 1000)
}
/** Rooms that attempted a connection to this channel, oldest first. */
const roomsFor = (id: string) => h.rooms.filter((r) => r.channel === id)
const room = (id: string, n = 0) => {
  const r = roomsFor(id)[n]
  if (!r) throw new Error(`no room #${n} for ${id}; log: ${h.log.join(' ')}`)
  return r
}
const prompt = (n: number) => {
  const p = prompts[n]
  if (!p) throw new Error(`no mic prompt #${n}`)
  return p
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  setActivePinia(createPinia())
  h.log.length = 0
  h.passes.length = 0
  h.rooms.length = 0
  for (const m of [h.tokenGates, h.connectGates, h.closeGates, h.sdkMicGates, h.publishGates, h.muteCallGates])
    m.clear()
  h.restricted.clear()
  h.flags.trackMuteFails = false
  h.flags.micCallFails = false
  h.wentLive.length = 0
  h.sdkCaptures.length = 0
  h.early.length = 0
  h.lastReport = null
  prompts = []
  gainNodes = []
  boosted = []
  contexts = []
  talking = 0
  ctxFlags.state = 'running'
  ctxFlags.sink = 'ok'
  h.gum.mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        const track = h.makeTrack()
        prompts.push({
          track,
          accept: () => resolve({ getTracks: () => [track] }),
          deny: () => reject(new DOMException('denied', 'NotAllowedError')),
        })
      }),
  )
  vi.stubGlobal('AudioContext', FakeAudioContext)
  vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[]) {} })
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: h.gum },
  })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(() => {
  useVoiceStore().leave()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// Both capture paths in mic.ts: gain 1 goes through the SDK's setMicrophoneEnabled(true);
// any other gain goes through getUserMedia + a GainNode.
interface MicPath {
  name: string
  gain: number
  /** Arrange for A's mic start to stay pending; returns how to settle it later. */
  hangA: () => { accept: () => void; fail: () => void }
  /** Answer B's own prompt (no-op on the SDK path, where only A is gated). */
  acceptB: () => void
}

const micPaths: MicPath[] = [
  {
    name: 'gain 1 (SDK path)',
    gain: 1,
    hangA: () => {
      const g = h.gate()
      h.sdkMicGates.set('A', g)
      return { accept: g.resolve, fail: () => g.reject(new Error('mic failed')) }
    },
    acceptB: () => undefined,
  },
  {
    name: 'gain 1.5 (getUserMedia path)',
    gain: 1.5,
    hangA: () => ({ accept: () => prompt(0).accept(), fail: () => prompt(0).deny() }),
    acceptB: () => prompt(1).accept(),
  },
]

describe.each(micPaths)('R3 mic ownership — $name', ({ gain, hangA, acceptB }) => {
  async function switchWhileAHangs() {
    useAudioStore().setInputGain(gain)
    const a = hangA()
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    expect(voice.status).toBe('connected')
    void voice.join('B')
    await tick()
    return { voice, a }
  }

  it("R3d: A's mic failing after the switch does not kill B's mic", async () => {
    const { voice, a } = await switchWhileAHangs()
    acceptB()
    await tick()
    expect(room('B').micLive).toBe(true)

    a.fail()
    await tick()

    expect(room('B').micLive).toBe(true)
    expect(voice.warnMsg).toBe('') // A's failure is not B's problem
    expect(voice.status).toBe('connected')
  })

  it("R3f: A's prompt hangs, B works; a late accept for A is shut off and leaving stops B", async () => {
    const { voice, a } = await switchWhileAHangs()
    acceptB()
    await tick()
    expect(voice.channelId).toBe('B')
    expect(room('B').micLive).toBe(true)

    a.accept()
    await tick()

    expect(room('A').micLive).toBe(false)
    expect(prompts[0]?.track.stopped ?? true).toBe(true) // A's captured device is released
    expect(room('B').micLive).toBe(true)

    voice.leave()
    await tick()
    expect(room('B').micLive).toBe(false)
    expect(prompts[1]?.track.stopped ?? true).toBe(true)
  })

  it('R3f: leaving while the prompt is pending keeps the mic off when it is accepted', async () => {
    useAudioStore().setInputGain(gain)
    const a = hangA()
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    voice.leave()
    a.accept()
    await tick()
    expect(room('A').micLive).toBe(false)
    expect(prompts[0]?.track.stopped ?? true).toBe(true)
  })

  it('muting while the prompt is pending keeps the mic muted once it is accepted', async () => {
    useAudioStore().setInputGain(gain)
    const a = hangA()
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.toggleMic()
    a.accept()
    await tick()
    expect(voice.micMuted).toBe(true)
    expect(room('A').micLive).toBe(false)
  })
})

describe('R3f — Chrome shares one prompt between A and B', () => {
  it.each([
    ['A first', [0, 1]],
    ['B first', [1, 0]],
  ])('both accepted together, %s: only B is live', async (_name, order) => {
    useAudioStore().setInputGain(1.5)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.join('B')
    await tick()
    for (const i of order) prompt(i).accept()
    await tick()

    expect(room('A').micLive).toBe(false)
    expect(prompt(0).track.stopped).toBe(true)
    expect(room('B').micLive).toBe(true)
    expect(prompt(1).track.stopped).toBe(false)

    // The input-gain slider must control B's pipeline, not A's.
    useAudioStore().setInputGain(0.5)
    await tick()
    expect(gainNodes.at(-1)?.gain.value).toBe(0.5)

    voice.leave()
    await tick()
    expect(prompt(1).track.stopped).toBe(true)
  })
})

describe('R3e — rejoining and superseded joins', () => {
  it('A → leave → A: the second join waits for the first room to close, then connects', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    const closing = h.gate()
    h.closeGates.set('A', closing)

    voice.leave()
    void voice.join('A')
    await tick()
    expect(roomsFor('A')).toHaveLength(1) // not connected while #1 is still open

    closing.resolve()
    await tick()
    expect(roomsFor('A')).toHaveLength(2)
    expect(voice.status).toBe('connected')
    expect(voice.channelId).toBe('A')
    expect(room('A', 1).closeCalls).toBe(0)
  })

  it('a join replaced while fetching its token never connects', async () => {
    const token = h.gate()
    h.tokenGates.set('A', token)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.join('B')
    await tick()
    expect(voice.status).toBe('connected') // a stuck token request does not hold B up

    token.resolve()
    await tick()
    expect(roomsFor('A')).toHaveLength(0)
    expect(voice.channelId).toBe('B')
  })

  it('a join replaced while connecting is aborted at once, before the next one connects', async () => {
    h.connectGates.set('A', h.gate())
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.join('B')
    await tick()
    expect(h.log.filter((l) => /^(connect|closed):/.test(l))).toEqual([
      'connect:A',
      'closed:A',
      'connect:B',
    ])
    expect(voice.status).toBe('connected')
  })

  it("a failed A does not reach B, but the user's own mute and deafen do", async () => {
    h.connectGates.set('A', h.gate())
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.toggleDeafen()
    void voice.join('B')
    await tick()
    expect(voice.errorMsg).toBe('')
    expect(voice.deafened).toBe(true)
    expect(voice.micMuted).toBe(true)
    expect(room('B').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
  })
})

describe('R3g — time limits', () => {
  it("A's close hangs: B connects after 3 s, and A opening late is closed without touching B", async () => {
    const connectA = h.gate()
    h.connectGates.set('A', connectA)
    h.closeGates.set('A', h.gate()) // the first disconnect() never finishes
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.join('B')
    await seconds(2.9)
    expect(roomsFor('B')).toHaveLength(0)
    await seconds(0.2)
    expect(voice.status).toBe('connected')
    expect(voice.channelId).toBe('B')

    connectA.resolve()
    await tick()
    expect(room('A').state).toBe('disconnected')
    expect(room('A').handlerCount).toBe(1) // only the one from before connecting, for why it ended: none of a call
    expect(voice.channelId).toBe('B')
    expect(voice.status).toBe('connected')
    expect(room('B').state).toBe('connected')
    expect(room('B').micLive).toBe(true)
  })

  it('a connected room whose close hangs does not block the switch', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    h.closeGates.set('A', h.gate())
    void voice.join('B')
    await seconds(3.1)
    expect(voice.status).toBe('connected')
    expect(voice.channelId).toBe('B')
  })

  it('a connection that never opens fails after 20 s, and opening late does not revive it', async () => {
    const connectA = h.gate()
    h.connectGates.set('A', connectA)
    h.closeGates.set('A', h.gate())
    const voice = useVoiceStore()
    void voice.join('A')
    await seconds(19.9)
    expect(voice.status).toBe('connecting')
    await seconds(0.2)
    expect(voice.status).toBe('error')
    expect(voice.errorMsg).not.toBe('')

    connectA.resolve()
    await tick()
    expect(room('A').state).toBe('disconnected')
    expect(voice.status).toBe('error')
    expect(room('A').micLive).toBe(false)
  })
})

describe('R3h — duplicate-identity kicks', () => {
  it('rejoins once after a close that hit the limit, then reports an error', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    h.closeGates.set('A', h.gate())
    voice.leave()
    void voice.join('A')
    await seconds(3.1)
    expect(roomsFor('A')).toHaveLength(2)

    room('A', 1).serverClose(DisconnectReason.DUPLICATE_IDENTITY)
    await tick()
    expect(roomsFor('A')).toHaveLength(3)
    expect(voice.status).toBe('connected')
    expect(voice.channelId).toBe('A')

    room('A', 2).serverClose(DisconnectReason.DUPLICATE_IDENTITY)
    await tick()
    expect(roomsFor('A')).toHaveLength(3)
    expect(voice.status).toBe('error')
  })

  it('does not rejoin on an ordinary duplicate (second tab)', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    room('A').serverClose(DisconnectReason.DUPLICATE_IDENTITY)
    await tick()
    expect(roomsFor('A')).toHaveLength(1)
    expect(voice.status).toBe('error')
    expect(voice.errorMsg).not.toBe('')
  })
})

describe('R3i — leave()', () => {
  it('cleans up immediately and reports the leave once, before a later join reports', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    const closing = h.gate()
    h.closeGates.set('A', closing)
    h.log.length = 0

    voice.leave()
    expect(voice.status).toBe('idle')
    expect(voice.channelId).toBeNull()
    expect(voice.participants).toEqual([])
    expect(h.log).toEqual(['chime:leave', 'report:null'])
    await tick()
    expect(room('A').micLive).toBe(false) // even though the room has not closed yet

    void voice.join('B')
    closing.resolve()
    await tick()
    expect(h.log.filter((l) => /^(report|chime):/.test(l))).toEqual([
      'chime:leave',
      'report:null',
      'chime:join',
      'report:B',
    ])
  })

  it('leaving while switching A → B still reports the leave of A', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    h.connectGates.set('B', h.gate())
    void voice.join('B')
    await tick()
    // A switch is one leave chime and no report until B is joined.
    expect(h.log.filter((l) => /^(report|chime):/.test(l))).toEqual([
      'chime:join',
      'report:A',
      'chime:leave',
    ])
    h.log.length = 0
    voice.leave()
    await tick()
    expect(h.log.filter((l) => l.startsWith('report:'))).toEqual(['report:null'])
    expect(voice.status).toBe('idle')
  })
})

describe('R3j — device change during a switch', () => {
  it("A's pending rebuild never goes live after switching to B", async () => {
    const audio = useAudioStore()
    audio.setInputGain(1.5)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    prompt(0).accept()
    await tick()

    audio.setInputDevice('usb-mic') // rebuild: prompt 1 hangs
    await tick()
    void voice.join('B')
    await tick()
    prompt(2).accept()
    await tick()
    expect(room('B').micLive).toBe(true)

    prompt(1).accept()
    await tick()
    expect(prompt(1).track.stopped).toBe(true)
    expect(room('A').micLive).toBe(false)
    expect(room('B').micLive).toBe(true)
    voice.leave()
    await tick()
    expect(prompt(2).track.stopped).toBe(true)
  })

  it('a device change while the first prompt is pending ends with one live capture', async () => {
    const audio = useAudioStore()
    audio.setInputGain(1.5)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    audio.setInputDevice('usb-mic')
    await tick()
    // Answer every prompt as it appears.
    for (let i = 0; i < prompts.length; i++) {
      prompt(i).accept()
      await tick()
    }
    expect(prompts.filter((p) => !p.track.stopped)).toHaveLength(1)
    expect(h.gum).toHaveBeenLastCalledWith({
      audio: expect.objectContaining({ deviceId: { exact: 'usb-mic' } }),
    })
    expect(room('A').micLive).toBe(true)
  })
})

describe.each(micPaths)('never audible while muted — $name', ({ gain }) => {
  /** Join A and answer its prompt, if this path shows one. */
  async function joinA(opts: { muted?: boolean } = {}) {
    useAudioStore().setInputGain(gain)
    const voice = useVoiceStore()
    if (opts.muted) await voice.toggleMic()
    void voice.join('A')
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    return voice
  }

  it('joining muted publishes a muted mic; unmuting makes it live', async () => {
    const voice = await joinA({ muted: true })
    expect(room('A').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
    await voice.toggleMic()
    expect(room('A').micLive).toBe(true)
  })

  it('muting while the mic is being published keeps it silent throughout', async () => {
    const publishing = h.gate()
    h.publishGates.set('A', publishing)
    const voice = await joinA()
    void voice.toggleMic()
    publishing.resolve()
    await tick()
    expect(room('A').pub).not.toBeNull()
    expect(voice.micMuted).toBe(true)
    expect(h.wentLive).toEqual([])
  })

  it('changing the input device while muted stays silent', async () => {
    await joinA({ muted: true })
    useAudioStore().setInputDevice('usb-mic')
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
  })

  it('a mic that cannot be muted before publishing is stopped, never published', async () => {
    h.flags.trackMuteFails = true
    const voice = await joinA({ muted: true })
    expect(room('A').pub).toBeNull()
    expect(h.wentLive).toEqual([])
    expect([...prompts.map((p) => p.track), ...h.sdkCaptures].every((x) => x.stopped)).toBe(true)
    expect(voice.warnMsg).not.toBe('')
  })

  it('a mic whose mute state cannot be set after publishing is stopped, with a warning', async () => {
    h.flags.micCallFails = true
    const voice = await joinA()
    expect(room('A').pub).toBeNull()
    expect([...prompts.map((p) => p.track), ...h.sdkCaptures].every((x) => x.stopped)).toBe(true)
    expect(voice.warnMsg).not.toBe('')
    expect(voice.status).toBe('connected')
    // Announced as unmuted on joining; everyone must hear about the correction.
    expect(voice.micMuted).toBe(true)
    expect(h.lastReport).toEqual({ channelId: 'A', muted: true, deafened: false })
  })

  it('deafening stops the mic if it cannot be muted; unmuting starts a new owned one', async () => {
    const voice = await joinA()
    expect(room('A').micLive).toBe(true)
    h.flags.micCallFails = true
    await voice.toggleDeafen()
    await tick()
    expect(voice.micMuted).toBe(true)
    expect(room('A').micLive).toBe(false)

    h.flags.micCallFails = false
    await voice.toggleDeafen()
    void voice.toggleMic()
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    h.closeGates.set('A', h.gate()) // the room is slow to close; the mic must not be
    voice.leave()
    await tick()
    expect(room('A').micLive).toBe(false)
  })
})

describe('input device change at gain 1', () => {
  it('captures from the new device and releases the old one', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    useAudioStore().setInputDevice('usb-mic')
    await tick()
    expect(room('A').pub?.track.deviceId).toBe('usb-mic')
    expect(room('A').micLive).toBe(true)
    expect(h.sdkCaptures.map((c) => c.stopped)).toEqual([true, false])
  })
})

describe('mic level slider during a call', () => {
  async function inCallAtNormal() {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    expect(room('A').micLive).toBe(true)
    expect(gainNodes).toHaveLength(0) // normal level: the SDK captures, with no gain node
    return voice
  }

  it('moving away from normal applies straight away, with one mic and no rejoin', async () => {
    const voice = await inCallAtNormal()
    useAudioStore().setInputGain(1.5)
    await tick()
    prompt(0).accept()
    await tick()
    expect(gainNodes.at(-1)?.gain.value).toBe(1.5)
    expect(room('A').micLive).toBe(true)
    expect(h.sdkCaptures.map((c) => c.stopped)).toEqual([true])
    expect(roomsFor('A')).toHaveLength(1)
    expect(voice.warnMsg).toBe('')
  })

  it('dragging rebuilds the mic once and ends on the last level', async () => {
    await inCallAtNormal()
    const audio = useAudioStore()
    for (const g of [1.1, 1.2, 1.3]) {
      audio.setInputGain(g)
      await tick()
    }
    prompt(0).accept()
    await tick()
    audio.setInputGain(1.7)
    await tick()
    audio.setInputGain(1) // back to normal: the gain node handles it
    await tick()
    expect(prompts).toHaveLength(1)
    expect(gainNodes).toHaveLength(1)
    expect(gainNodes[0]?.gain.value).toBe(1)
    expect(h.sdkCaptures).toHaveLength(1)
  })

  it('never goes live when moved while muted', async () => {
    const voice = await inCallAtNormal()
    await voice.toggleMic()
    h.wentLive.length = 0
    useAudioStore().setInputGain(1.5)
    await tick()
    prompt(0).accept()
    await tick()
    expect(room('A').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
    expect(voice.micMuted).toBe(true)
  })

  it('applies a level chosen while the mic was still starting', async () => {
    h.sdkMicGates.set('A', h.gate())
    const starting = h.sdkMicGates.get('A')
    void useVoiceStore().join('A')
    await tick()
    useAudioStore().setInputGain(1.5)
    await tick()
    starting?.resolve()
    await tick()
    prompt(0).accept()
    await tick()
    expect(gainNodes.at(-1)?.gain.value).toBe(1.5)
    expect(room('A').micLive).toBe(true)
  })

  it('does not keep restarting the mic when the browser refuses the gain path', async () => {
    vi.stubGlobal('AudioContext', undefined)
    await inCallAtNormal()
    const audio = useAudioStore()
    audio.setInputGain(1.5)
    await tick()
    prompt(0).accept()
    await tick()
    expect(room('A').micLive).toBe(true) // fell back to normal level, still audible
    audio.setInputGain(1.6)
    await tick()
    expect(prompts).toHaveLength(1)
    expect(h.sdkCaptures).toHaveLength(2)
  })
})

describe('remote audio that arrives while connecting', () => {
  function earlyAudio() {
    const el = document.createElement('audio')
    el.play = vi.fn<() => Promise<void>>(async () => undefined)
    el.pause = vi.fn<() => void>()
    const track = { kind: 'audio', attach: vi.fn<() => HTMLAudioElement>(() => el), detach: vi.fn<() => void>() }
    const pub = { trackSid: 'TR_1', track }
    const participant = {
      sid: 'PA_2',
      identity: 'user-2',
      trackPublications: new Map([['TR_1', pub]]),
      getTrackPublication: () => undefined,
    }
    h.early.push({ track, pub, participant })
    return { el, track, pub, participant }
  }

  it('is played, and attached only once even if announced again', async () => {
    const { el, track, pub, participant } = earlyAudio()
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    expect(track.attach).toHaveBeenCalledTimes(1)
    expect(el.play).toHaveBeenCalledTimes(1)
    expect(el.volume).toBe(1)

    room('A').emit('trackSubscribed', track, pub, participant)
    expect(track.attach).toHaveBeenCalledTimes(1)
  })

  it('is silent when joining deafened, and audible once unmuting undeafens', async () => {
    const { el } = earlyAudio()
    const voice = useVoiceStore()
    await voice.toggleDeafen()
    void voice.join('A')
    await tick()
    expect(el.play).toHaveBeenCalledTimes(1)
    expect([el.muted, el.volume]).toEqual([true, 0]) // iPhone browsers are known to ignore volume
    await voice.toggleMic()
    expect([el.muted, el.volume]).toEqual([false, 1])
  })
})

// The user's mute/deafen setting belongs to the user, not to a call: one saved value, kept
// across joins, switches, leaves and reloads, and changeable at any time.
describe.each(micPaths)('mute and deafen are one saved setting — $name', ({ gain }) => {
  /** Join (or switch), answering the mic prompt if this path shows one. */
  async function enter(id: string) {
    const voice = useVoiceStore()
    void voice.join(id)
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(voice.status).toBe('connected')
    return voice
  }
  beforeEach(() => useAudioStore().setInputGain(gain))

  it('muting in a call survives a switch', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    h.wentLive.length = 0
    await enter('B')
    expect(voice.micMuted).toBe(true)
    expect(room('B').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
    expect(h.lastReport).toEqual({ channelId: 'B', muted: true, deafened: false })
  })

  it('unmuting in a call survives a switch', async () => {
    const voice = useVoiceStore()
    await voice.toggleMic()
    await enter('A')
    await voice.toggleMic()
    await enter('B')
    expect(voice.micMuted).toBe(false)
    expect(room('B').micLive).toBe(true)
  })

  it('muting survives leaving and rejoining', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    voice.leave()
    await tick()
    expect(voice.micMuted).toBe(true)
    h.wentLive.length = 0
    await enter('A')
    expect(room('A', 1).pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
  })

  it('muting while connecting is honoured', async () => {
    const connecting = h.gate()
    h.connectGates.set('A', connecting)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.toggleMic()
    expect(voice.micMuted).toBe(true)
    connecting.resolve()
    await enter('A')
    expect(voice.micMuted).toBe(true)
    expect(room('A').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
  })

  it('deafening while connecting is honoured', async () => {
    const connecting = h.gate()
    h.connectGates.set('A', connecting)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    void voice.toggleDeafen()
    connecting.resolve()
    await enter('A')
    expect(voice.deafened).toBe(true)
    expect(voice.micMuted).toBe(true)
    expect(room('A').pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
    expect(h.lastReport).toEqual({ channelId: 'A', muted: true, deafened: true })
  })

  it('deafen, undeafen, switch: still muted', async () => {
    const voice = await enter('A')
    await voice.toggleDeafen()
    await voice.toggleDeafen()
    expect(voice.deafened).toBe(false)
    expect(voice.micMuted).toBe(true)
    h.wentLive.length = 0
    await enter('B')
    expect(voice.micMuted).toBe(true)
    expect(h.wentLive).toEqual([])
  })

  it('unmuting while deafened also undeafens', async () => {
    const voice = await enter('A')
    await voice.toggleDeafen()
    await voice.toggleMic()
    expect(voice.micMuted).toBe(false)
    expect(voice.deafened).toBe(false)
    expect(room('A').micLive).toBe(true)
    expect(h.lastReport).toEqual({ channelId: 'A', muted: false, deafened: false })
  })

  it('survives the automatic rejoin after a kick', async () => {
    const voice = await enter('A')
    h.closeGates.set('A', h.gate())
    voice.leave()
    void voice.join('A')
    await seconds(3.1)
    prompts.at(-1)?.accept()
    await tick()
    await voice.toggleMic()
    h.wentLive.length = 0
    room('A', 1).serverClose(DisconnectReason.DUPLICATE_IDENTITY)
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A', 2).pub).not.toBeNull()
    expect(voice.micMuted).toBe(true)
    expect(h.wentLive).toEqual([])
  })

  it('an unmute that fails stops the mic and is saved as muted', async () => {
    const voice = useVoiceStore()
    await voice.toggleMic()
    await enter('A')
    h.flags.micCallFails = true
    await voice.toggleMic()
    expect(voice.micMuted).toBe(true)
    expect(localStorage.getItem('bruisecord.muted')).toBe('1')
    expect(voice.warnMsg).not.toBe('')
    expect(room('A').micLive).toBe(false)
    expect(h.lastReport?.muted).toBe(true)
  })

  it('a mute that fails turns the mic off, saved as muted; unmuting starts a new one', async () => {
    const voice = await enter('A')
    const captured = () => [...prompts.map((p) => p.track), ...h.sdkCaptures]
    expect(captured()).toHaveLength(1)
    h.flags.micCallFails = true
    await voice.toggleMic()
    expect(captured()[0]?.stopped).toBe(true) // the device itself is off
    expect(room('A').pub).toBeNull()
    expect(voice.micMuted).toBe(true)
    expect(localStorage.getItem('bruisecord.muted')).toBe('1')
    expect(voice.warnMsg).toMatch(/turned off.*unmute/i)
    expect(h.lastReport).toEqual({ channelId: 'A', muted: true, deafened: false })

    void voice.toggleMic()
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(captured()).toHaveLength(2)
    expect(room('A').micLive).toBe(true)
    expect(voice.micMuted).toBe(false)
    expect(voice.warnMsg).toBe('')
  })

  it('fast clicks on mute end on the last one', async () => {
    const voice = await enter('A')
    const slow = h.gate()
    h.muteCallGates.set('A', slow) // the mute call is slower than the unmute after it
    void voice.toggleMic()
    await tick()
    void voice.toggleMic()
    await tick()
    slow.resolve()
    await tick()
    expect(voice.micMuted).toBe(false)
    expect(room('A').micLive).toBe(true)
  })
})

describe.each(micPaths)('muted by a moderator — $name', ({ gain }) => {
  const notice = (): string => useNoticesStore().text
  const devicesOn = (): number =>
    [...prompts.map((p) => p.track), ...h.sdkCaptures].filter((t) => !t.stopped).length
  async function enter(id: string) {
    const voice = useVoiceStore()
    void voice.join(id)
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(voice.status).toBe('connected')
    return voice
  }
  /** The mic was turned off, so coming back needs the device again. */
  async function lift(id: string, n = 0): Promise<void> {
    room(id, n).restrict(true)
    await tick()
    prompts.at(-1)?.accept()
    await tick()
  }
  beforeEach(() => useAudioStore().setInputGain(gain))

  it('turns the mic off, releases the device and locks the button, without a warning', async () => {
    const voice = await enter('A')
    expect(room('A').micLive).toBe(true)
    room('A').restrict(false)
    await tick()
    expect(devicesOn()).toBe(0)
    expect(voice.serverMuted).toBe(true)
    expect(notice()).toBe('A moderator muted you.')
    expect(voice.warnMsg).toBe('')

    await voice.toggleMic()
    expect(voice.micMuted).toBe(false) // their own setting is untouched
    expect(localStorage.getItem('bruisecord.muted')).not.toBe('1')
  })

  it('lifting it brings the mic back for someone who had not muted themselves', async () => {
    const voice = await enter('A')
    room('A').restrict(false)
    await tick()
    await lift('A')
    expect(voice.serverMuted).toBe(false)
    expect(room('A').micLive).toBe(true)
    expect(notice()).toBe('A moderator unmuted you. Your microphone is on.')
  })

  it('lifting it leaves someone who had muted themselves muted, and unmuting then works', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    room('A').restrict(false)
    await tick()
    h.wentLive.length = 0
    await lift('A')
    expect(h.wentLive).toEqual([])
    expect(voice.micMuted).toBe(true)
    expect(notice()).toBe("A moderator unmuted you. You're still muted by your own setting.")

    void voice.toggleMic()
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A').micLive).toBe(true)
  })

  it('while the mic is still starting: nothing goes live, no warning, and lifting it recovers', async () => {
    const g = h.gate()
    if (gain === 1) h.sdkMicGates.set('A', g)
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    room('A').restrict(false)
    await tick()
    g.resolve()
    prompts.at(-1)?.accept()
    await tick()
    expect(h.wentLive).toEqual([])
    expect(devicesOn()).toBe(0)
    expect(voice.warnMsg).toBe('')
    await lift('A')
    expect(room('A').micLive).toBe(true)
  })

  it('muted and unmuted again before the mic finished starting: ends live', async () => {
    h.publishGates.set('A', h.gate())
    const g = h.publishGates.get('A')
    const voice = await enter('A')
    room('A').restrict(false)
    room('A').restrict(true)
    g?.resolve()
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    expect(voice.warnMsg).toBe('')
  })

  it('muted and unmuted while a click is being applied: the dropped mic is replaced', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    const slow = h.gate()
    h.muteCallGates.set('A', slow)
    void voice.toggleMic()
    await tick()
    room('A').restrict(false)
    room('A').restrict(true)
    slow.resolve()
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    expect(devicesOn()).toBe(1)
  })

  it('joining while muted never asks for the mic; lifting it starts one', async () => {
    h.restricted.set('A', { canPublish: false, canSubscribe: true })
    const voice = await enter('A')
    expect(voice.serverMuted).toBe(true)
    expect(voice.warnMsg).toBe('')
    expect(prompts).toHaveLength(0)
    expect(h.sdkCaptures).toHaveLength(0)
    await lift('A')
    expect(room('A').micLive).toBe(true)
  })

  it('switching to a server where they are not muted unlocks everything', async () => {
    const voice = await enter('A')
    room('A').restrict(false, false)
    await tick()
    await enter('B')
    expect([voice.serverMuted, voice.serverDeafened]).toEqual([false, false])
    expect(room('B').micLive).toBe(true)
  })

  it('is unlocked while still connecting elsewhere', async () => {
    const voice = await enter('A')
    room('A').restrict(false, false)
    h.connectGates.set('B', h.gate())
    void voice.join('B')
    await tick()
    expect(voice.status).toBe('connecting')
    expect([voice.serverMuted, voice.serverDeafened]).toEqual([false, false])
  })

  it('a click that fails because of the mute does not change their own setting', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    const slow = h.gate()
    h.muteCallGates.set('A', slow)
    void voice.toggleMic()
    await tick()
    room('A').restrict(false)
    h.flags.micCallFails = true
    slow.resolve()
    await tick()
    expect(voice.micMuted).toBe(false)
    expect(voice.warnMsg).toBe('')
  })

  const LIVE_HERE = 'Your microphone is on in this channel.'

  it.each([
    ['muted', true],
    ['deafened', false],
  ])('%s, then switching to where they are not: says the mic is on, once it is', async (_, canSubscribe) => {
    const voice = await enter('A')
    room('A').restrict(false, canSubscribe)
    await tick()
    vi.mocked(playUnmuteTone).mockClear()
    const g = h.gate()
    h.publishGates.set('B', g)
    if (gain === 1) h.sdkMicGates.set('B', g)
    void voice.join('B')
    await tick()
    prompts.at(-1)?.accept()
    await tick()
    expect(room('B').micLive).toBe(false)
    expect(notice()).not.toBe(LIVE_HERE)
    g.resolve()
    await tick()
    expect(room('B').micLive).toBe(true)
    expect(notice()).toBe(LIVE_HERE)
    expect(playUnmuteTone).toHaveBeenCalledTimes(1)
  })

  it('the same through a channel they never got into', async () => {
    const voice = await enter('A')
    room('A').restrict(false)
    await tick()
    h.connectGates.set('B', h.gate())
    void voice.join('B')
    await tick()
    await enter('C')
    expect(room('C').micLive).toBe(true)
    expect(notice()).toBe(LIVE_HERE)
  })

  it('the same, but they had also muted themselves: quiet, and the mic stays off', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    room('A').restrict(false)
    await tick()
    h.wentLive.length = 0
    await enter('B')
    expect(h.wentLive).toEqual([])
    expect(notice()).not.toBe(LIVE_HERE)
  })

  it('the same, but the mic fails to start: does not say it is on', async () => {
    const voice = await enter('A')
    room('A').restrict(false)
    await tick()
    h.publishGates.set('B', h.gate())
    h.sdkMicGates.set('B', h.gate())
    const gates = [h.publishGates.get('B'), h.sdkMicGates.get('B')]
    void voice.join('B')
    await tick()
    if (gain === 1) gates.forEach((x) => x?.reject(new Error('no mic')))
    else prompts.at(-1)?.deny()
    await tick()
    expect(room('B').micLive).toBe(false)
    expect(voice.warnMsg).not.toBe('')
    expect(notice()).not.toBe(LIVE_HERE)
  })

  it('switching without having been muted says nothing about the mic', async () => {
    await enter('A')
    await enter('B')
    expect(room('B').micLive).toBe(true)
    expect(notice()).toBe('')
  })

  it.each([
    ['muted', true],
    ['deafened', false],
  ])('%s in both: stays locked without a second message', async (_, canSubscribe) => {
    const voice = await enter('A')
    room('A').restrict(false, canSubscribe)
    await tick()
    useNoticesStore().show('')
    h.restricted.set('B', { canPublish: false, canSubscribe })
    await enter('B')
    expect([voice.serverMuted, voice.serverDeafened]).toEqual([true, !canSubscribe])
    expect(notice()).toBe('')
  })

  it('muted in one, deafened in the other: says so', async () => {
    await enter('A')
    room('A').restrict(false)
    await tick()
    h.restricted.set('B', { canPublish: false, canSubscribe: false })
    await enter('B')
    expect(notice()).toBe('A moderator deafened you.')
  })

  it('shows someone else muted by a moderator as muted, though they have no mic track', async () => {
    const voice = await enter('A')
    room('A').remoteParticipants.set('user-2', {
      sid: 'r2',
      identity: 'user-2',
      permissions: { canPublish: false, canSubscribe: true },
      getTrackPublication: () => undefined,
      trackPublications: new Map(),
    })
    room('A').emit('participantPermissionsChanged')
    expect(voice.remoteViews.map((v) => v.micMuted)).toEqual([true])
  })

  it('deafened: both buttons are locked and neither setting changes', async () => {
    const voice = await enter('A')
    room('A').restrict(false, false)
    await tick()
    expect(notice()).toBe('A moderator deafened you.')
    await voice.toggleDeafen()
    await voice.toggleMic()
    expect([voice.deafened, voice.micMuted]).toEqual([false, false])
    room('A').restrict(false, true) // a separate mute stays
    await tick()
    expect(notice()).toBe("A moderator undeafened you. You're still muted by a moderator.")
    expect(voice.serverMuted).toBe(true)
  })
})

describe('removed by a moderator', () => {
  const notice = (): string => useNoticesStore().text
  const gatewaySays = (reason: string, channelId = 'A'): void => {
    useGuildsStore().voiceDisconnected = { channelId, reason }
  }
  async function enter(id: string) {
    const voice = useVoiceStore()
    void voice.join(id)
    await tick()
    return voice
  }

  it.each(['voice server first', 'gateway first'])('ends calmly and says why — %s', async (order) => {
    const voice = await enter('A')
    if (order === 'gateway first') gatewaySays('disconnected')
    expect(voice.status).toBe('connected') // only the voice server ends a call
    room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED)
    if (order === 'voice server first') gatewaySays('disconnected')
    await seconds(5)
    expect([voice.status, voice.errorMsg]).toEqual(['idle', ''])
    expect(roomsFor('A')).toHaveLength(1) // no automatic rejoin
    expect(notice()).toBe('A moderator disconnected you from voice. You can join again.')
  })

  it('says so even without a reason from the server', async () => {
    await enter('A')
    room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED)
    expect(notice()).toBe('You were removed from the voice channel.')
  })

  it('explains a deleted channel, also when the page left it first', async () => {
    const voice = await enter('A')
    voice.leave()
    gatewaySays('channel_deleted')
    expect(notice()).toBe('That voice channel was deleted.')
  })

  it('M18: being removed from another channel neither ends this call nor explains its end', async () => {
    const voice = await enter('A')
    gatewaySays('disconnected', 'B') // another tab was in B
    await tick()
    expect([voice.status, voice.channelId]).toEqual(['connected', 'A'])
    expect(room('A').micLive).toBe(true)
    expect(notice()).toBe('')

    room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED)
    expect(notice()).toBe('You were removed from the voice channel.')
  })

  it('a reason from an earlier call does not explain a later one', async () => {
    const voice = await enter('A')
    gatewaySays('disconnected')
    voice.leave()
    await enter('A')
    room('A', 1).serverClose(DisconnectReason.PARTICIPANT_REMOVED)
    expect(notice()).toBe('You were removed from the voice channel.')
  })

  it('M18: a tab that is not in the call says nothing', async () => {
    useVoiceStore()
    gatewaySays('disconnected')
    expect(notice()).toBe('')
  })

  it('removed from A during a switch to B: B carries on', async () => {
    const voice = await enter('A')
    void voice.join('B')
    room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED)
    gatewaySays('disconnected')
    await tick()
    expect(voice.status).toBe('connected')
    expect(voice.channelId).toBe('B')
    expect(room('B').micLive).toBe(true)
    expect(notice()).toBe('')
  })
})

describe('muted in the room, in the server, or both', () => {
  const notice = (): string => useNoticesStore().text
  /** What the API reports about our own call. */
  const report = (over: object): void => {
    useGuildsStore().voiceStates['user-1'] = {
      userId: 'user-1', guildId: 'g', channelId: 'A', sessionId: '', selfMute: false, selfDeaf: false,
      selfVideo: false, selfStream: false, serverMute: false, serverDeaf: false, joinedAt: '', roomMute: false, ...over,
    }
  }
  async function enter() {
    useAuthStore().user = { id: 'user-1' } as never
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    report({})
    await tick()
    return voice
  }

  it('says which mute locks the button', async () => {
    const voice = await enter()
    expect(voice.micLock).toBe('')
    room('A').restrict(false)
    await tick()
    expect(voice.micLock).toBe('Muted by a moderator') // the API's report can arrive a moment later
    report({ roomMute: true })
    expect(voice.micLock).toBe('Muted in this room by a moderator')
    report({ roomMute: true, serverMute: true })
    expect(voice.micLock).toBe('Muted in this server by a moderator')
    report({ serverMute: true })
    expect(voice.micLock).toBe('Muted in this server by a moderator')
  })

  it('is locked by what LiveKit allows, not by the report', async () => {
    const voice = await enter()
    report({ roomMute: true })
    expect(voice.micLock).toBe('')
  })

  it.each([
    ['room mute', { serverMute: true }, "A moderator lifted your room mute. You're still muted in this server."],
    ['server mute', { roomMute: true }, "A moderator lifted your server mute. You're still muted in this room."],
  ])('lifting only the %s says what is left', async (_, left, text) => {
    await enter()
    room('A').restrict(false)
    report({ roomMute: true, serverMute: true })
    await tick()
    report(left)
    await tick()
    expect(notice()).toBe(text)
  })

  it('lifting the room mute of someone deafened says they are still deafened', async () => {
    await enter()
    room('A').restrict(false, false)
    report({ roomMute: true, serverMute: true, serverDeaf: true })
    await tick()
    report({ serverMute: true, serverDeaf: true })
    await tick()
    expect(notice()).toBe("A moderator lifted your room mute. You're still deafened by a moderator.")
  })

  it('M31: also when the switch and the report arrive together', async () => {
    const voice = await enter()
    room('A').restrict(false)
    report({ roomMute: true, serverMute: true })
    await tick()
    useNoticesStore().show('')
    voice.channelId = 'B'
    report({ channelId: 'B', serverMute: true })
    await nextTick()
    expect(notice()).toBe('')
  })

  it('a report that arrives before LiveKit lifts the last mute does not claim one is left', async () => {
    await enter()
    room('A').restrict(false)
    report({ roomMute: true })
    await tick()
    useNoticesStore().show('')
    report({})
    await tick()
    expect(notice()).toBe('')
  })

  it('lifting the last one is announced once, by the mic coming back', async () => {
    await enter()
    room('A').restrict(false)
    report({ roomMute: true })
    await tick()
    room('A').restrict(true)
    report({})
    await tick()
    expect(notice()).toBe('A moderator unmuted you. Your microphone is on.')
  })

  it('M31: a report about another channel after switching is not a lifted mute', async () => {
    const voice = await enter()
    room('A').restrict(false)
    report({ roomMute: true, serverMute: true })
    await tick()
    h.restricted.set('B', { canPublish: false, canSubscribe: true })
    useNoticesStore().show('')
    void voice.join('B')
    await tick()
    expect(voice.micLock).toBe('Muted by a moderator') // the last report was about A
    report({ channelId: 'B', serverMute: true })
    await tick()
    expect(notice()).toBe('')
    expect(voice.micLock).toBe('Muted in this server by a moderator')
  })
})

describe('while the mic is still starting', () => {
  it('says so until it is live, and not while muted', async () => {
    const voice = useVoiceStore()
    expect(voice.micStarting).toBe(false)
    const g = h.gate()
    h.sdkMicGates.set('A', g) // the permission prompt is open
    void voice.join('A')
    await tick()
    expect(voice.micStarting).toBe(true)
    void voice.toggleMic()
    await tick()
    expect(voice.micStarting).toBe(false)
    void voice.toggleMic()
    await tick()
    expect(voice.micStarting).toBe(true)
    g.resolve()
    await tick()
    expect([room('A').micLive, voice.micStarting]).toEqual([true, false])
  })

  it('also when a mute lands during the start and is lifted before the attempt gives up', async () => {
    const voice = useVoiceStore()
    const g = h.gate()
    h.publishGates.set('A', g)
    void voice.join('A')
    await tick()
    room('A').restrict(false)
    await tick()
    expect(voice.micStarting).toBe(false) // locked, not starting
    room('A').restrict(true)
    await tick()
    expect([room('A').micLive, voice.micStarting]).toEqual([false, true])
    g.reject(new Error('publication of local track timed out, no response from server'))
    await tick()
    expect([room('A').micLive, voice.micStarting]).toEqual([true, false])
  })

  it('an old channel giving up does not hide that the new one is still starting', async () => {
    const voice = useVoiceStore()
    const [a, b] = [h.gate(), h.gate()]
    h.publishGates.set('A', a)
    h.sdkMicGates.set('B', b)
    void voice.join('A')
    await tick()
    void voice.join('B')
    await tick()
    expect(voice.micStarting).toBe(true)
    a.reject(new Error('timed out'))
    await tick()
    expect(voice.micStarting).toBe(true)
    b.resolve()
    await tick()
    expect([room('B').micLive, voice.micStarting]).toEqual([true, false])
  })

  it('not after leaving', async () => {
    const voice = useVoiceStore()
    h.publishGates.set('A', h.gate())
    void voice.join('A')
    await tick()
    voice.leave()
    expect(voice.micStarting).toBe(false)
  })
})

describe('moved by a moderator', () => {
  const notice = (): string => useNoticesStore().text
  const moved = (fromChannelId: string, toChannelId: string): void => {
    useGuildsStore().voiceMoved = { fromChannelId, toChannelId }
  }
  async function enter(id: string) {
    useGuildsStore().channels = [{ id: 'B', guildId: 'g', type: 'voice', name: 'Lounge' }] as never
    const voice = useVoiceStore()
    void voice.join(id)
    await tick()
    return voice
  }

  it('switches to the new channel, keeps the mic on, and says so', async () => {
    const voice = await enter('A')
    moved('A', 'B')
    await tick()
    expect([voice.status, voice.channelId]).toEqual(['connected', 'B'])
    expect(room('A').state).toBe('disconnected')
    expect(room('B').micLive).toBe(true)
    expect(notice()).toBe('A moderator moved you to Lounge.')
  })

  it('stays muted for someone who had muted themselves', async () => {
    const voice = await enter('A')
    await voice.toggleMic()
    h.wentLive.length = 0
    moved('A', 'B')
    await tick()
    expect(voice.channelId).toBe('B')
    expect(h.wentLive).toEqual([])
  })

  it('someone already muted is told about the move, not about the mute again', async () => {
    const voice = await enter('A')
    room('A').restrict(false)
    await tick()
    h.restricted.set('B', { canPublish: false, canSubscribe: true })
    moved('A', 'B')
    await tick()
    expect([voice.channelId, voice.serverMuted]).toEqual(['B', true])
    expect(notice()).toBe('A moderator moved you to Lounge.')
  })

  it('but a mute they did not know about yet is announced on arrival', async () => {
    const voice = await enter('A')
    h.restricted.set('B', { canPublish: false, canSubscribe: true })
    void voice.join('B')
    await tick()
    expect(notice()).toBe('A moderator muted you.')
  })

  it('M19: a tab in another channel, or in none, ignores it', async () => {
    const voice = await enter('C')
    moved('A', 'B')
    await tick()
    expect(voice.channelId).toBe('C')
    voice.leave()
    moved('C', 'B')
    await tick()
    expect(voice.channelId).toBeNull()
    expect(notice()).toBe('')
  })
})

describe('Lock In during a call', () => {
  /** Someone starts sending audio in the room; returns the element that plays it. */
  function arrives(channel: string, identity: string, sid = identity, el = document.createElement('audio')): HTMLAudioElement {
    // What each play() started with: nothing may be audible first and silenced afterwards.
    el.play = vi.fn<() => Promise<void>>(async () => {
      playedAt.push([identity, el.muted ? 0 : el.volume])
    })
    el.pause = vi.fn<() => void>()
    const track = { kind: 'audio', mediaStreamTrack: identity, attach: () => el, detach: () => undefined }
    const p = { sid, identity, trackPublications: new Map(), getTrackPublication: () => undefined }
    room(channel).remoteParticipants.set(identity, p)
    room(channel).emit('participantConnected', p)
    room(channel).emit('trackSubscribed', track, { trackSid: `TR_${sid}`, track }, p)
    return el
  }
  const playedAt: Array<[string, number]> = []
  const sound = (el: HTMLAudioElement): number => (el.muted ? 0 : el.volume)
  async function call() {
    playedAt.length = 0
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    return { voice, lockIn: useLockInStore(), ann: arrives('A', 'ann'), bob: arrives('A', 'bob') }
  }

  it('F1: applies to audio already playing, with `muted` and not only the volume', async () => {
    const { lockIn, ann, bob } = await call()
    lockIn.start(['ann'])
    await tick()
    expect([ann.muted, ann.volume, bob.muted]).toEqual([false, 1, true])
    lockIn.toggleMute('others')
    await tick()
    expect([sound(ann), sound(bob)]).toEqual([1, 0.3])
    lockIn.stop()
    await tick()
    expect([sound(ann), sound(bob)]).toEqual([1, 1])
  })

  it.each([
    ['Lock In', (): void => useLockInStore().start(['ann']), (): void => useLockInStore().stop()],
    ['deafen', (): void => void useVoiceStore().toggleDeafen(), (): void => void useVoiceStore().toggleDeafen()],
  ])('F10: %s, then someone rejoins and gets their old element back from LiveKit: one guard, not two that fight', async (_, on, off) => {
    const { bob } = await call()
    on()
    await tick()
    room('A').emit('trackUnsubscribed', { detach: () => undefined }, { trackSid: 'TR_bob' })
    arrives('A', 'bob', 'bob2', bob)
    off()
    await tick()
    expect(bob.muted).toBe(false)
    const writes: boolean[] = []
    Object.defineProperty(bob, 'muted', { configurable: true, get: () => false, set: (v: boolean) => writes.push(v) })
    bob.dispatchEvent(new Event('volumechange')) // every write fires it again, in a browser: any write here never ends
    expect(writes).toEqual([])
  })

  describe('in a shared group', () => {
    const shareWith = (channel: string, ...ids: string[]) =>
      useGuildsStore().setLockIns(channel, [
        { id: 'g1', starterId: ids[0]!, people: [...ids, 'user-1'].map((userId) => ({ userId, state: 'joined' as const })) },
      ])
    async function sharedCall() {
      const left: string[] = []
      vi.stubGlobal('fetch', async (path: string, init: { method: string }) => {
        left.push(`${init.method} ${path}`)
        return { ok: true, status: 204, statusText: '', text: async () => '' }
      })
      useAuthStore().user = { id: 'user-1' } as never
      const c = await call()
      shareWith('A', 'ann')
      await tick()
      expect([sound(c.ann), sound(c.bob)]).toEqual([1, 0])
      return { ...c, left }
    }
    const DELETE = 'DELETE /api/channels/A/lock-in/g1/me'

    it.each([
      ['leaving', (): void => useVoiceStore().leave(), [DELETE]],
      ['switching channel', (): void => void useVoiceStore().join('B'), [DELETE]],
      ['being moved', (): void => void (useGuildsStore().voiceMoved = { fromChannelId: 'A', toChannelId: 'B' }), [DELETE]],
      ['being removed', (): void => room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED), [DELETE]],
      ['a lost connection', (): void => room('A').serverClose(DisconnectReason.SERVER_SHUTDOWN), []],
      ['opening it in another tab', (): void => room('A').serverClose(DisconnectReason.DUPLICATE_IDENTITY), []],
    ])('G6: %s', async (_, how, requests) => {
      const { lockIn, left } = await sharedCall()
      how()
      await tick()
      expect([left, lockIn.on]).toEqual([requests, false])
    })

    it('G6: coming back within the minute, nobody outside the group is heard even for a moment', async () => {
      await sharedCall()
      room('A').serverClose(DisconnectReason.SERVER_SHUTDOWN)
      await tick()
      const play = vi.fn<() => Promise<void>>(async () => undefined)
      const el = document.createElement('audio')
      const heardAt: number[] = []
      el.play = play.mockImplementation(async () => void heardAt.push(sound(el)))
      el.pause = vi.fn<() => void>()
      const track = { kind: 'audio', mediaStreamTrack: 'bob', attach: () => el, detach: () => undefined }
      const pub = { trackSid: 'TR_early', track }
      h.early.push({ track, pub, participant: { sid: 'bob', identity: 'bob', trackPublications: new Map([['x', pub]]), getTrackPublication: () => undefined } })
      void useVoiceStore().join('A')
      await tick()
      expect(useLockInGroupStore().mine?.id).toBe('g1')
      expect(heardAt).toEqual([0])
    })

    it('invitations need a connected call', async () => {
      useAuthStore().user = { id: 'user-1' } as never
      useGuildsStore().setLockIns('A', [{ id: 'g1', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'user-1', state: 'invited' }] }])
      const g = h.gate()
      h.connectGates.set('A', g)
      void useVoiceStore().join('A')
      await tick()
      expect(useLockInGroupStore().invitations).toHaveLength(0)
      g.resolve()
      await tick()
      expect(useLockInGroupStore().invitations).toHaveLength(1)
    })
  })

  it('muting one person for yourself applies at once, and only to them', async () => {
    const { ann, bob } = await call()
    useAudioStore().toggleParticipantMute('ann')
    await tick()
    expect([sound(ann), sound(bob)]).toEqual([0, 1])
    useAudioStore().toggleParticipantMute('ann')
    await tick()
    expect([sound(ann), sound(bob)]).toEqual([1, 1])
  })

  it('F3: someone who joins later is silent from their first sound', async () => {
    const { lockIn } = await call()
    lockIn.start(['ann'])
    arrives('A', 'cy')
    expect(playedAt.at(-1)).toEqual(['cy', 0])
  })

  it('F4: deafen wins, and undeafening returns to the mix', async () => {
    const { voice, lockIn, ann, bob } = await call()
    lockIn.start(['ann'])
    lockIn.setVolume('others', 0.2)
    await voice.toggleDeafen()
    await tick()
    expect([ann.muted, bob.muted]).toEqual([true, true])
    lockIn.setVolume('others', 0.4)
    await tick()
    expect([ann.muted, bob.muted]).toEqual([true, true])
    await voice.toggleDeafen()
    await tick()
    expect([sound(ann), sound(bob)]).toEqual([1, 0.4])
  })

  /** What LiveKit's startAudio() does to everyone's audio, e.g. when an iPhone user returns to the page. */
  async function unmutedByLiveKit(...els: HTMLAudioElement[]): Promise<void> {
    for (const el of els) {
      el.muted = false
      el.dispatchEvent(new Event('volumechange'))
    }
    await tick()
  }

  it('F8: someone in "everyone else" unmuted from outside is muted again; the chosen are not touched', async () => {
    const { lockIn, ann, bob } = await call()
    lockIn.start(['ann'])
    lockIn.setVolume('chosen', 0.6)
    await tick()
    const writes = vi.spyOn(ann, 'muted', 'set')
    await unmutedByLiveKit(bob)
    ann.dispatchEvent(new Event('volumechange'))
    expect([bob.muted, ann.muted, ann.volume]).toEqual([true, false, 0.6])
    expect(writes).not.toHaveBeenCalled() // nothing to correct, so nothing that could loop
  })

  it('F9: the same while deafened: everyone is muted again', async () => {
    const { voice, ann, bob } = await call()
    await voice.toggleDeafen()
    await unmutedByLiveKit(ann, bob)
    expect([ann.muted, bob.muted]).toEqual([true, true])
    await voice.toggleDeafen()
    expect([ann.muted, bob.muted]).toEqual([false, false])
  })

  describe('boost above 100', () => {
    /** Each person's Web Audio gain, and whether their element is heard too. */
    const gains = () => Object.fromEntries(boosted.map((b) => [b.who, b.gain.value]))
    async function boostedCall() {
      const c = await call()
      c.lockIn.start(['ann'])
      c.lockIn.setVolume('chosen', 1.5)
      await tick()
      return c
    }

    it('B1: above 100 only the gain plays; at 100 or less only the element', async () => {
      const { lockIn, ann, bob } = await call()
      lockIn.start(['ann'])
      await tick()
      expect([gains(), sound(ann)]).toEqual([{}, 1])
      lockIn.setVolume('chosen', 1.5)
      await tick()
      expect([gains(), sound(ann), sound(bob)]).toEqual([{ ann: 1.5 }, 0, 0])
      lockIn.setVolume('chosen', 1.2)
      await tick()
      expect([gains(), sound(ann), boosted.length]).toEqual([{ ann: 1.2 }, 0, 1]) // still one source
      lockIn.setVolume('chosen', 1)
      await tick()
      expect([gains(), sound(ann)]).toEqual([{}, 1])
    })

    it('B1: everyone else can be boosted too', async () => {
      const { lockIn, bob } = await call()
      lockIn.start(['ann'])
      lockIn.setVolume('others', 1.3)
      await tick()
      expect([gains(), sound(bob)]).toEqual([{ bob: 1.3 }, 0])
    })

    it('B2: 150 with a person at 50 is 75, which needs no boost', async () => {
      const { ann } = await boostedCall()
      useAudioStore().setParticipantVolume('ann', 0.5)
      await tick()
      expect([gains(), sound(ann)]).toEqual([{}, 0.75])
    })

    it('B3: every mute silences a boosted person, and lifting it brings the boost back', async () => {
      const { voice, lockIn, ann } = await boostedCall()
      const audio = useAudioStore()
      for (const toggle of [() => voice.toggleDeafen(), () => lockIn.toggleMute('chosen'), () => audio.toggleParticipantMute('ann')]) {
        await toggle()
        await tick()
        expect([gains(), sound(ann)]).toEqual([{}, 0])
        await toggle()
        await tick()
        expect([gains(), sound(ann)]).toEqual([{ ann: 1.5 }, 0])
      }
    })

    it('B3: LiveKit unmuting everyone does not play a boosted person twice', async () => {
      const { ann } = await boostedCall()
      await unmutedByLiveKit(ann)
      expect([gains(), sound(ann)]).toEqual([{ ann: 1.5 }, 0])
    })

    it('B4: heard at 100 while the browser holds Web Audio back, and boosted once it runs', async () => {
      ctxFlags.state = 'suspended'
      const { ann } = await boostedCall()
      expect([gains(), sound(ann)]).toEqual([{}, 1])
      contexts.at(-1)!.become('running')
      expect([gains(), sound(ann)]).toEqual([{ ann: 1.5 }, 0])
      contexts.at(-1)!.become('interrupted') // a phone call on an iPhone
      expect([gains(), sound(ann)]).toEqual([{}, 1])
    })

    it.each(['fails', 'missing'] as const)('B4: heard at 100 if the chosen speaker %s for Web Audio', async (sink) => {
      ctxFlags.sink = sink
      useAudioStore().setOutputDevice('headset')
      const { ann } = await boostedCall()
      expect([gains(), sound(ann)]).toEqual([{}, 1])
    })

    it('B4: boosted sound goes to the chosen speaker, also when that changes', async () => {
      useAudioStore().setOutputDevice('headset')
      await boostedCall()
      expect([gains(), contexts.at(-1)!.sinkId]).toEqual([{ ann: 1.5 }, 'headset'])
      useAudioStore().setOutputDevice('')
      await tick()
      expect([gains(), contexts.at(-1)!.sinkId]).toEqual([{ ann: 1.5 }, ''])
      expect(contexts[0]!.sinkId).toBe('') // the one for chimes and the mic is left alone
    })

    it('B5: nothing keeps playing after the person, Lock In or the call ends', async () => {
      const { voice, lockIn, ann } = await boostedCall()
      lockIn.stop()
      await tick()
      expect([gains(), sound(ann)]).toEqual([{}, 1])
      lockIn.start(['ann'])
      await tick()
      expect(gains()).toEqual({ ann: 1.5 })
      room('A').emit('trackUnsubscribed', { detach: () => undefined }, { trackSid: 'TR_ann' })
      expect(gains()).toEqual({})
      arrives('A', 'ann')
      expect(gains()).toEqual({ ann: 1.5 })
      voice.leave()
      expect(gains()).toEqual({})
    })

    it('Web Audio rests once nobody has been boosted for a while, and wakes up when needed', async () => {
      const { voice, lockIn, ann } = await boostedCall()
      const engine = contexts.at(-1)!
      await seconds(60)
      expect(engine.state).toBe('running') // in use
      lockIn.setVolume('chosen', 1)
      await seconds(1)
      lockIn.setVolume('chosen', 1.4) // only dragging across 100
      await seconds(60)
      expect([engine.suspend.mock.calls.length, gains()]).toEqual([0, { ann: 1.4 }])

      const resumes = engine.resumes
      lockIn.setVolume('chosen', 1)
      await seconds(60)
      expect([engine.state, engine.resumes, sound(ann)]).toEqual(['suspended', resumes, 1])
      lockIn.setVolume('chosen', 1.5)
      await tick()
      expect([engine.state, gains(), sound(ann)]).toEqual(['running', { ann: 1.5 }, 0])
      voice.leave()
      await seconds(60)
      expect([engine.state, engine.resumes]).toEqual(['suspended', resumes + 1])
      expect(contexts[0]!.state).toBe('running') // the one for chimes and the mic
    })

    it('and stays at rest while the chosen speaker cannot play it', async () => {
      const { ann } = await boostedCall()
      const engine = contexts.at(-1)!
      ctxFlags.sink = 'fails'
      useAudioStore().setOutputDevice('gone')
      await seconds(60)
      expect([engine.state, gains(), sound(ann)]).toEqual(['suspended', {}, 1])
    })

    it('B7: crossing 100 never has a moment without sound, nor lets an event undo it halfway', async () => {
      const { lockIn, ann } = await call()
      lockIn.start(['ann'])
      await tick()
      const paths: number[] = []
      const heard = (): number => (ann.muted ? 0 : 1) + boosted.length
      const real = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted')!
      Object.defineProperty(ann, 'muted', {
        configurable: true,
        get: () => real.get!.call(ann) as boolean,
        set: (v: boolean) => {
          paths.push(heard())
          real.set!.call(ann, v)
          paths.push(heard())
          ann.dispatchEvent(new Event('volumechange')) // as early as a browser could send it
        },
      })
      for (const [level, after] of [[1.5, [{ ann: 1.5 }, 0]], [0.9, [{}, 0.9]], [1.01, [{ ann: 1.01 }, 0]], [1, [{}, 1]]] as const) {
        lockIn.setVolume('chosen', level)
        await tick()
        expect([gains(), sound(ann)]).toEqual(after)
      }
      expect(paths.length).toBeGreaterThanOrEqual(8)
      expect(Math.min(...paths)).toBe(1)
    })
  })

  it('F5: someone chosen who drops out and returns is still chosen', async () => {
    const { lockIn } = await call()
    lockIn.start(['ann'])
    room('A').remoteParticipants.delete('ann')
    room('A').emit('participantDisconnected')
    await tick()
    expect(lockIn.on).toBe(true)
    arrives('A', 'ann', 'ann-2')
    expect(playedAt.at(-1)).toEqual(['ann', 1])
  })

  it('F5: a reconnect keeps it', async () => {
    const { lockIn } = await call()
    lockIn.start(['ann'])
    room('A').emit('reconnecting')
    room('A').emit('reconnected')
    await tick()
    expect(lockIn.on).toBe(true)
  })

  it.each([
    ['leaving', (): void => useVoiceStore().leave()],
    ['switching channel', (): void => void useVoiceStore().join('B')],
    ['being removed', (): void => room('A').serverClose(DisconnectReason.PARTICIPANT_REMOVED)],
  ])('F5: %s ends it', async (_, end) => {
    const { lockIn } = await call()
    lockIn.start(['ann'])
    end()
    await tick()
    expect(lockIn.on).toBe(false)
    expect(lockIn.picks).toEqual(['ann'])
  })

  it('clicking the channel you are already in does not end it', async () => {
    const { voice, lockIn } = await call()
    lockIn.start(['ann'])
    await voice.join('A')
    expect(lockIn.on).toBe(true)
  })

  it('F7: tells neither the server nor LiveKit', async () => {
    const { lockIn } = await call()
    h.log.length = 0
    h.lastReport = null
    const fetched = vi.fn<() => void>()
    vi.stubGlobal('fetch', fetched)
    const local = room('A').localParticipant
    const mic = vi.spyOn(local, 'setMicrophoneEnabled')
    // One at a time: together, on-and-off would look like no change.
    for (const step of [
      () => lockIn.start(['ann']),
      () => lockIn.toggleMute('others'),
      () => lockIn.setVolume('chosen', 0.5),
      () => lockIn.togglePick('bob'),
      () => lockIn.stop(),
    ]) {
      step()
      await tick()
    }
    expect([h.log, h.lastReport, fetched.mock.calls, mic.mock.calls]).toEqual([[], null, [], []])
  })

  it('shows who a moderator muted apart from who muted themselves', async () => {
    const { voice } = await call()
    room('A').remoteParticipants.set('cy', { sid: 'cy', identity: 'cy', permissions: { canPublish: false }, trackPublications: new Map(), getTrackPublication: () => undefined })
    room('A').remoteParticipants.set('dee', { sid: 'dee', identity: 'dee', permissions: { canPublish: true }, trackPublications: new Map(), getTrackPublication: () => ({ isMuted: true }) })
    room('A').emit('trackMuted')
    expect(voice.remoteViews.map((v) => [v.identity, v.micMuted, v.moderatorMuted])).toEqual([
      ['ann', false, false],
      ['bob', false, false],
      ['cy', true, true],
      ['dee', true, false],
    ])
  })
})

describe('mute and deafen across a page reload', () => {
  /** A fresh store, as after F5. */
  const reload = () => {
    setActivePinia(createPinia())
    return useVoiceStore()
  }

  it('mute set in a call is restored and applied', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    await voice.toggleMic()
    voice.leave()
    await tick()
    h.wentLive.length = 0

    const again = reload()
    expect(again.micMuted).toBe(true)
    void again.join('A')
    await tick()
    expect(room('A', 1).pub).not.toBeNull()
    expect(h.wentLive).toEqual([])
  })

  it('both buttons work outside a call and are restored', async () => {
    const voice = useVoiceStore()
    await voice.toggleDeafen()
    expect(voice.micMuted).toBe(true)
    expect(h.lastReport).toBeNull() // not in a channel: nothing to announce
    let again = reload()
    expect([again.deafened, again.micMuted]).toEqual([true, true])
    await again.toggleDeafen()
    await again.toggleMic()
    again = reload()
    expect([again.deafened, again.micMuted]).toEqual([false, false])
  })

  it('settings saved by the old version as deafened but not muted load as muted', () => {
    localStorage.setItem('bruisecord.deafened', '1')
    localStorage.setItem('bruisecord.muted', '0')
    expect(reload().micMuted).toBe(true)
  })
})

describe('push-to-talk in the Windows app', () => {
  let toPage: (data: unknown) => void
  let toApp: string[]

  function inApp(): void {
    toApp = []
    const listeners: Array<(e: { data: unknown }) => void> = []
    toPage = (data) => listeners.forEach((l) => l({ data }))
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Edg/159 MistWindows/1')
    vi.stubGlobal('chrome', {
      webview: {
        postMessage: (m: string) => toApp.push(m),
        addEventListener: (_: string, l: (e: { data: unknown }) => void) => listeners.push(l),
      },
    })
  }
  const setting = (on: boolean): void => toPage({ type: 'push-to-talk', on, key: on ? 'Mouse 4' : '' })
  const held = (on: boolean): void => toPage({ type: 'talk', held: on })
  /** The mic that is published: the level of its gate, which comes after the input gain. */
  const open = (): boolean => gainNodes.at(-1)?.gain.value === 1

  async function inCall() {
    inApp()
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    return voice
  }
  async function withKey() {
    const voice = await inCall()
    setting(true)
    prompt(0).accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    return voice
  }

  it('is silent until the key is held, without disconnecting the mic', async () => {
    await withKey()
    expect(open()).toBe(false)
    held(true)
    expect(open()).toBe(true)
    held(false)
    expect(open()).toBe(false)
    expect(room('A').micLive).toBe(true)
    expect(prompts).toHaveLength(1)
    expect(h.lastReport).toMatchObject({ muted: false })
  })

  it('works the same in the call of a conversation', async () => {
    useConversationsStore().updated({ id: 'P', rev: 1, kind: 'private', name: null, creatorId: null, people: [], createdAt: '2027-01-01T00:00:00Z', last: null })
    inApp()
    void useVoiceStore().join('P')
    await tick()
    setting(true)
    prompt(0).accept()
    await tick()
    expect(room('P').micLive).toBe(true)
    expect(open()).toBe(false)
    held(true)
    expect(open()).toBe(true)
    held(false)
    expect(open()).toBe(false)
  })

  it('shows your ring only while the key is held', async () => {
    const voice = await withKey()
    const ring = (): boolean => voice.participants[0]!.speaking
    talking = 0.05
    await seconds(0.2)
    expect(ring()).toBe(false)
    held(true)
    await seconds(0.2)
    expect(ring()).toBe(true)
    held(false)
    await seconds(0.1) // no lingering, as between words
    expect(ring()).toBe(false)
    held(true)
    await seconds(0.2)
    expect(ring()).toBe(true)
    await seconds(1.1) // the app lost track of the key
    expect(ring()).toBe(false)
  })

  it('goes silent within a second when "held" stops coming, without a timer', async () => {
    await withKey()
    held(true)
    vi.setSystemTime(Date.now() + 900)
    held(true)
    vi.setSystemTime(Date.now() + 900) // moves the clock, but runs no timers
    expect(open()).toBe(true)
    vi.setSystemTime(Date.now() + 200)
    expect(open()).toBe(false)
  })

  it('never overrides a mute, and the mute is at once', async () => {
    const voice = await withKey()
    held(true)
    await voice.toggleMic()
    expect(room('A').micLive).toBe(false)
    held(true)
    await tick()
    expect(room('A').micLive).toBe(false)
  })

  it('does not get around a moderator', async () => {
    await withKey()
    room('A').restrict(false)
    held(true)
    await tick()
    expect(room('A').micLive).toBe(false)
  })

  it('stays silent until the app has said whether it is on', async () => {
    await inCall()
    prompt(0).accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    expect(open()).toBe(false)
    setting(false)
    await tick()
    expect(open()).toBe(true)
  })

  it('replaces an open mic when it is turned on during a call', async () => {
    inApp()
    const voice = useVoiceStore()
    setting(false)
    void voice.join('A')
    await tick()
    expect(prompts).toHaveLength(0) // the usual way, without a gate
    expect(room('A').micLive).toBe(true)
    setting(true)
    await tick()
    expect(room('A').micLive).toBe(false)
    prompt(0).accept()
    await tick()
    expect(room('A').micLive).toBe(true)
    expect(open()).toBe(false)
  })

  it('has no mic rather than an open one if it cannot be silenced', async () => {
    ctxFlags.state = 'suspended'
    const voice = await inCall()
    setting(true)
    prompt(0).accept()
    await seconds(2)
    expect(room('A').micLive).toBe(false)
    expect(prompt(0).track.stopped).toBe(true)
    expect(voice.warnMsg).not.toBe('')
  })

  it('tells the app only when a call is on or off', async () => {
    const voice = await withKey()
    voice.leave()
    await tick()
    expect(toApp).toEqual(['call-off', 'call-on', 'unmuted', 'call-off'])
  })

  const mute = (on: boolean): void => toPage({ type: 'mute', on })

  it('"mute" from the icon never unmutes, however often it comes', async () => {
    const voice = await withKey()
    for (let i = 0; i < 3; i++) {
      mute(true)
      await tick()
      expect(voice.micMuted).toBe(true)
      expect(room('A').micLive).toBe(false)
    }
    expect(toApp.at(-1)).toBe('muted')
    toPage({ type: 'mute' }) // says nothing: rather silent
    await tick()
    expect(voice.micMuted).toBe(true)
    mute(false)
    mute(false)
    await tick()
    expect(voice.micMuted).toBe(false)
    expect(toApp.at(-1)).toBe('unmuted')
  })

  it('"mute" leaves you deafened, and "unmute" undeafens as the button does', async () => {
    const voice = await withKey()
    await voice.toggleDeafen()
    mute(true)
    await tick()
    expect([voice.deafened, voice.micMuted]).toEqual([true, true])
    mute(false)
    await tick()
    expect([voice.deafened, voice.micMuted]).toEqual([false, false])
  })

  it('"unmute" does not get around a moderator, and "mute" outlasts one', async () => {
    const voice = await withKey()
    room('A').restrict(false)
    await tick()
    expect(toApp.at(-1)).toBe('muted')
    mute(false)
    await tick()
    expect(room('A').micLive).toBe(false)
    mute(true)
    room('A').restrict(true)
    await seconds(2)
    expect(voice.micMuted).toBe(true)
    expect(room('A').micLive).toBe(false)
    expect(toApp.at(-1)).toBe('muted')
  })

  it('leaves the call when the app asks', async () => {
    const voice = await withKey()
    toPage({ type: 'leave' })
    await tick()
    expect(voice.inRoom).toBe(false)
    expect(toApp.at(-1)).toBe('call-off')
  })

  it('is not there in a normal browser', async () => {
    const voice = useVoiceStore()
    void voice.join('A')
    await tick()
    expect(prompts).toHaveLength(0)
    expect(room('A').micLive).toBe(true)
  })
})

describe('your own ring shows that Mist is sending your voice', () => {
  const ring = (): boolean => useVoiceStore().participants.find((p) => p.isYou)?.speaking ?? false
  const serverSays = (...who: unknown[]): void => room('A').emit('activeSpeakersChanged', who)
  async function inCall(): Promise<void> {
    void useVoiceStore().join('A')
    await tick()
  }

  it('lights up at once for a quiet voice the server ignores, and not for silence', async () => {
    await inCall()
    talking = 0.0005 // a quiet room
    await seconds(0.5)
    expect(ring()).toBe(false)
    talking = 0.006
    await seconds(0.1)
    expect(ring()).toBe(true)
    talking = 0
    await seconds(1)
    expect(ring()).toBe(false)
  })

  it('does not flicker between words', async () => {
    await inCall()
    talking = 0.05
    await seconds(0.2)
    talking = 0.0005
    await seconds(0.2)
    expect(ring()).toBe(true)
    await seconds(0.3)
    expect(ring()).toBe(false)
  })

  it('never shows while muted, whatever the server still says', async () => {
    await inCall()
    talking = 0.05
    await seconds(0.2)
    void useVoiceStore().toggleMic()
    expect(ring()).toBe(false) // at once
    serverSays(room('A').localParticipant)
    await seconds(1)
    expect(ring()).toBe(false)
  })

  it('never shows while a moderator has you muted', async () => {
    await inCall()
    talking = 0.05
    await seconds(0.2)
    room('A').restrict(false)
    expect(ring()).toBe(false)
    await seconds(1)
    expect(ring()).toBe(false)
  })

  it('counts the input gain, up and down to nothing', async () => {
    useAudioStore().setInputGain(2)
    await inCall()
    prompt(0).accept()
    await tick()
    talking = 0.002 // too quiet by itself
    await seconds(0.2)
    expect(ring()).toBe(true)
    useAudioStore().setInputGain(0)
    await seconds(0.2)
    expect(ring()).toBe(false)
  })

  it('follows the new microphone after switching during a call', async () => {
    await inCall()
    useAudioStore().inputDeviceId = 'other'
    await tick()
    talking = 0.05
    await seconds(0.2)
    expect(ring()).toBe(true)
  })

  it('follows the track when the SDK replaces it, for example after the device ended', async () => {
    await inCall()
    talking = 0.05
    await seconds(0.2)
    const track = room('A').pub!.track
    track.media.stop()
    track.media = h.makeTrack()
    await seconds(0.5)
    expect(ring()).toBe(true)
  })

  it('leaves everyone else to the server', async () => {
    await inCall()
    const other = { sid: 'r', identity: 'user-2', permissions: { canPublish: true }, getTrackPublication: () => undefined }
    room('A').remoteParticipants.set('user-2', other)
    room('A').emit('participantConnected')
    serverSays(other)
    await tick()
    expect(useVoiceStore().participants.map((p) => p.speaking)).toEqual([false, true])
  })

  it('falls back to the server where the browser cannot measure', async () => {
    ctxFlags.state = 'suspended'
    await inCall()
    serverSays(room('A').localParticipant)
    await seconds(0.2)
    expect(ring()).toBe(true)
  })
})

describe('a call goes on while changing pages', () => {
  let page: VueWrapper
  let router: Router
  const send = (name: string, payload: unknown): void => net.on.get(name)!(payload)
  const go = async (path: string): Promise<void> => {
    await router.push(path)
    await tick()
  }

  /** In the call, on the page of its server. */
  beforeEach(async () => {
    net.on.clear()
    vi.stubGlobal('fetch', async () => ({ ok: true, status: 200, statusText: '', text: async () => '[]' }))
    useAuthStore().user = { id: 'user-1', username: 'me', status: 'Online' } as never
    router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
    watchSession(router)
    await router.push('/guild/g1')
    page = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
    await tick()
    send('ready', {
      guilds: [{ id: 'g1', name: 'Crib', iconKey: null, ownerId: 'x' }],
      channels: [{ id: 'A', guildId: 'g1', type: 'voice', name: 'Lounge', position: 0, parentId: null }],
      presences: [], voiceStates: [], lockIns: [],
    })
    await tick()
    await page.findAll('button').find((b) => b.text().includes('Lounge'))!.trigger('click')
    await tick()
    if (!room('A').micLive) throw new Error('not in the call')
  })
  afterEach(() => page.unmount())

  const now = () => ({
    room: room('A').state, micLive: room('A').micLive, channel: useVoiceStore().channelId, reported: h.lastReport?.channelId,
  })
  const ENDED = { room: 'disconnected', micLive: false, channel: null, reported: null }

  it('home and back is the same call, with its controls in view', async () => {
    const before = [...h.log]
    await go('/')
    expect(page.find('[data-active-now]').exists()).toBe(true) // really the home page
    expect(page.text()).toContain('Voice Connected')
    expect(page.text()).toContain('Lounge — Crib')
    expect(page.find('[data-call-bar]').exists()).toBe(true) // on a phone the side panel is hidden
    expect(room('A').micLive).toBe(true)
    await go('/guild/g1')
    expect(page.text()).toContain('Voice Connected')
    expect(room('A').micLive).toBe(true)
    expect(h.rooms).toHaveLength(1)
    expect(room('A').closeCalls).toBe(0)
    expect(h.log).toEqual(before) // no reconnect, no chime, nothing reported
  })

  it('still hears the server after changing pages', async () => {
    await go('/')
    await go('/guild/g1')
    await go('/')
    send('guild.updated', { id: 'g1', name: 'New name', iconKey: null, ownerId: 'x' })
    await tick()
    expect(page.text()).toContain('Lounge — New name')
  })

  it.each(['[data-call-panel]', '[data-call-bar]'])('can be ended from the home page: %s', async (where) => {
    await go('/')
    await page.get(`${where} button[title="Disconnect from voice"]`).trigger('click')
    await tick()
    expect(now()).toEqual(ENDED)
  })

  it('ends when its channel is deleted while on the home page', async () => {
    await go('/')
    send('channel.deleted', { id: 'A', guildId: 'g1' })
    await tick()
    expect(now()).toEqual(ENDED)
  })

  it('ends when its server is gone while on the home page', async () => {
    await go('/')
    send('guild.deleted', { id: 'g1' })
    await tick()
    expect(now()).toEqual(ENDED)
  })

  it('ends at once when signing out on the home page, also if the server never answers', async () => {
    await go('/')
    vi.stubGlobal('fetch', () => new Promise(() => undefined))
    await page.get('button[title="User settings"]').trigger('click')
    await page.findAll('button').find((b) => b.text() === 'Sign Out')!.trigger('click')
    await tick()
    expect(now()).toEqual(ENDED)
  })

  it('ends when the server ends the login', async () => {
    await go('/')
    await useAuthStore().forget()
    await tick()
    expect(now()).toEqual(ENDED)
    expect(net.on.size).toBe(0) // the next login listens on its own connection
  })

  it('ends on a page without call controls', async () => {
    await go('/connect')
    expect(now()).toEqual(ENDED)
  })

  it('shows a Lock In invitation on the home page', async () => {
    await go('/')
    send('lockin.updated', {
      channelId: 'A',
      groups: [{ id: 'l1', starterId: 'user-2', people: [{ userId: 'user-2', state: 'joined', away: false }, { userId: 'user-1', state: 'invited', away: false }] }],
    })
    await tick()
    expect(page.text()).toContain('wants to lock in with you')
  })
})

// docs/messages-design.md, section 3. The real pages and stores; P is private with Ann, F is a group called Film.
describe('a call in a conversation', () => {
  let page: VueWrapper
  let router: Router
  const person = (id: string, displayName: string | null = null) => ({ id, username: id, displayName, avatarKey: null })
  const P = { id: 'P', rev: 1, kind: 'private', name: null, creatorId: null, people: [person('ann', 'Annie'), person('user-1', 'Me Myself')], createdAt: '2027-01-01T00:00:00Z', last: null }
  const F = { ...P, id: 'F', kind: 'group', name: 'Film', creatorId: 'ann', people: [...P.people, person('bob')] }
  let listed: unknown[]
  let annIs: string
  let voiceStates: unknown[]

  const send = (name: string, payload: unknown): void => net.on.get(name)!(payload)
  const go = async (path: string): Promise<void> => {
    await router.push(path)
    await tick()
  }
  const ready = async (): Promise<void> => {
    send('ready', {
      guilds: [{ id: 'g1', name: 'Crib', iconKey: null, ownerId: 'x' }],
      channels: [{ id: 'A', guildId: 'g1', type: 'voice', name: 'Lounge', position: 0, parentId: null }],
      presences: [{ userId: 'ann', presence: annIs, customStatusText: null }], voiceStates, lockIns: [],
    })
    await tick()
  }
  async function open(at: string): Promise<void> {
    await router.push(at)
    page = mount(RouterView, { global: { plugins: [router] }, attachTo: document.body })
    await tick()
    await ready()
  }
  const press = async (text: string): Promise<void> => {
    const b = page.findAll('button').find((x) => x.text() === text)
    if (!b) throw new Error(`no button "${text}"; there are: ${page.findAll('button').map((x) => x.text()).join(' | ')}`)
    await b.trigger('click')
    await tick()
  }
  const state = (): string => page.get('[data-call-state]').text()
  const inCall = (userId: string, channelId: string | null): unknown => ({ userId, guildId: null, channelId, conversationId: 'P' })
  const comes = async (channel: string, identity: string, n = 0): Promise<void> => {
    const p = { sid: identity, identity, trackPublications: new Map(), getTrackPublication: () => undefined }
    room(channel, n).remoteParticipants.set(identity, p)
    room(channel, n).emit('participantConnected', p)
    await tick()
  }
  const goes = async (channel: string, identity: string): Promise<void> => {
    room(channel).remoteParticipants.delete(identity)
    room(channel).emit('participantDisconnected', {})
    await tick()
  }
  const now = () => ({ room: room('P').state, micLive: room('P').micLive, channel: useVoiceStore().channelId, reported: h.lastReport?.channelId })
  const ENDED = { room: 'disconnected', micLive: false, channel: null, reported: null }
  const notice = (): string => useNoticesStore().text

  beforeEach(() => {
    net.on.clear()
    listed = [{ ...P, last: null }, F]
    annIs = 'Online'
    voiceStates = []
    vi.stubGlobal('confirm', () => true)
    vi.stubGlobal('fetch', async (path: string) => {
      const friend = { ...person('ann', 'Annie'), presence: annIs }
      const body = path === '/api/friends' ? [friend] : path === '/api/conversations' ? listed
        : path.includes('/messages') || path.includes('/changes') ? { rev: 0, more: false, reset: false, messages: [] }
          : path.startsWith('/api/conversations/') ? [P, F].find((c) => path.endsWith(c.id)) : []
      return { ok: true, status: 200, statusText: '', text: async () => JSON.stringify(body) }
    })
    useAuthStore().user = { id: 'user-1', username: 'me', displayName: 'Me Myself', status: 'Online' } as never
    router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
    watchSession(router)
  })
  afterEach(() => page.unmount())

  it('K1: one click is one request, also when clicked twice, and the button makes way for Leave call', async () => {
    await open('/messages/P')
    const call = page.get('[data-call-button]')
    expect(call.text()).toBe('Call')
    void call.trigger('click')
    void call.trigger('click')
    await tick()
    expect(h.passes).toEqual(['/api/voice/P/token'])
    expect(page.find('[data-call-button]').exists()).toBe(false)
    await press('Leave call')
    expect(now()).toEqual(ENDED)
    expect(page.get('[data-call-button]').text()).toBe('Call')
    expect(page.text()).toContain('Left the call with Annie')
  })

  it('K3, K6: goes on across pages and after a new connection, with its name and its controls in view', async () => {
    await open('/messages/P')
    await press('Call')
    await comes('P', 'ann')
    for (const at of ['/', '/guild/g1', '/messages/F', '/messages/P']) {
      await go(at)
      await ready()
      expect(now()).toEqual({ room: 'connected', micLive: true, channel: 'P', reported: 'P' })
      expect(page.get('[data-call-place]').text()).toBe('Annie')
      expect(page.find('[data-call-bar]').exists()).toBe(true)
    }
    expect(h.rooms).toHaveLength(1)
    expect(page.findAll('[data-call] [data-name]').map((n) => n.text())).toEqual(['Me Myself', 'Annie'])
    expect(page.text()).not.toContain('Unknown member')
  })

  it('K3: ends when you are removed from the conversation, on any page, and says which call it was', async () => {
    await open('/messages/F')
    await press('Call')
    expect(page.get('[data-call-place]').text()).toBe('Film')
    await go('/guild/g1')
    send('conversation.removed', { conversationId: 'F', rev: 5 })
    await tick()
    expect([room('F').state, room('F').micLive, useVoiceStore().channelId]).toEqual(['disconnected', false, null])
    expect(page.text()).toContain('Left the call in Film')
    send('voice.disconnected', { channelId: 'F', reason: 'kicked' })
    expect(notice()).toBe("You're no longer in the call in Film.")
  })

  it('K3: an old removal, from before you were added again, does not end it', async () => {
    listed = [{ ...F, rev: 8 }]
    await open('/messages/F')
    await press('Call')
    send('conversation.removed', { conversationId: 'F', rev: 5 })
    await tick()
    expect(room('F').micLive).toBe(true)
  })

  it('K3: ends when signing out', async () => {
    await open('/messages/P')
    await press('Call')
    await useAuthStore().forget()
    await tick()
    expect(now()).toEqual(ENDED)
  })

  it('K3: the first call of a new private conversation outlasts a list that was read before it', async () => {
    listed = []
    await open('/')
    useConversationsStore().updated(P as never)
    await go('/messages/P')
    let answer!: () => void
    const before = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string) => {
      if (path === '/api/conversations') await new Promise<void>((r) => (answer = r))
      return before(path)
    })
    void useConversationsStore().load()
    await press('Call')
    send('message.created', { id: 'l', conversationId: 'P', seq: 1, rev: 2, nonce: 'l', author: P.people[1], content: '', createdAt: '2027-01-01T00:00:00Z', editedAt: null, isDeleted: false, event: 'call', target: null })
    answer()
    await tick()
    expect(now()).toMatchObject({ channel: 'P', micLive: true })
  })

  it('K4: joining says so, and so does the automatic rejoin; calling does not', async () => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    for (const [text, pass] of [['Join call', '/api/voice/P/token?join=true'], ['Call', '/api/voice/P/token']] as const) {
      if (text === 'Call') send('voice.state.updated', inCall('ann', null))
      await tick()
      h.passes.length = 0
      const had = roomsFor('P').length
      await press(text)
      h.closeGates.set('P', h.gate()) // the server may still see us, so being replaced once isn't another window
      await press('Leave call')
      await press(text)
      await seconds(3.1)
      room('P', had + 1).serverClose(DisconnectReason.DUPLICATE_IDENTITY)
      await tick()
      expect(h.passes).toEqual([pass, pass, pass])
      expect(useVoiceStore().status).toBe('connected')
      await press('Leave call')
    }
  })

  it('K4: a call that is over when you join it is no error, and starts nothing', async () => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    const pass = h.gate()
    h.tokenGates.set('P', pass)
    await press('Join call')
    pass.reject(new ApiError(409, 'That call has ended.'))
    await tick()
    expect(notice()).toBe('That call has ended.')
    expect([useVoiceStore().status, useVoiceStore().errorMsg, useVoiceStore().channelId]).toEqual(['idle', '', null])
    expect(page.text()).not.toContain('Voice error')
    expect(h.log.filter((l) => l.startsWith('connect'))).toEqual([])
  })

  // The server removes us while the room is still connecting. livekit-client then refuses connect() with just these words, and says
  // why in its 'disconnected' event, which comes first.
  const thrownOut = (connecting: Gate): void => {
    connecting.reject(new Error('room connection has been cancelled'))
    room('P').serverClose(DisconnectReason.PARTICIPANT_REMOVED)
  }

  it.each([
    ['voice server', 'call_ended', 'That call has ended.'],
    ['gateway', 'call_ended', 'That call has ended.'],
    ['voice server', 'kicked', "You're no longer in the call with Annie."],
    ['gateway', 'kicked', "You're no longer in the call with Annie."],
  ])('RF2: removed while still connecting is no error (first news from the %s: %s)', async (first, reason, words) => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    const connecting = h.gate()
    h.connectGates.set('P', connecting)
    await press('Join call')
    expect(useVoiceStore().status).toBe('connecting')
    const news = (): void => send('voice.disconnected', { channelId: 'P', reason })
    if (first === 'gateway') news()
    thrownOut(connecting)
    await tick()
    expect(notice()).toBe(first === 'gateway' ? words : 'That call has ended.') // we only wanted to join, so this is what it means
    if (first !== 'gateway') news()
    await tick()
    expect(notice()).toBe(words)
    expect([useVoiceStore().status, useVoiceStore().errorMsg, useVoiceStore().channelId]).toEqual(['idle', '', null])
    expect(page.text()).not.toContain('Voice error')
  })

  it('RF2: also when only the gateway says so, and when it happens in the moment the connection is made', async () => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    for (const last of ['only the gateway', 'just connected']) {
      const connecting = h.gate()
      h.connectGates.set('P', connecting)
      await press('Join call')
      if (last === 'only the gateway') {
        send('voice.disconnected', { channelId: 'P', reason: 'call_ended' })
        connecting.reject(new Error('could not establish signal connection'))
      } else {
        connecting.resolve()
        roomsFor('P')[1]!.serverClose(DisconnectReason.PARTICIPANT_REMOVED)
      }
      await tick()
      expect([last, useVoiceStore().status, useVoiceStore().channelId, notice()]).toEqual([last, 'idle', null, 'That call has ended.'])
      expect(page.text()).not.toContain('Voice error')
      useNoticesStore().show('')
    }
    expect(h.log).not.toContain('chime:join')
    expect(h.lastReport?.channelId ?? null).toBeNull()
  })

  it.each([
    [DisconnectReason.UNKNOWN_REASON, 'could not establish pc connection'],
    [DisconnectReason.DUPLICATE_IDENTITY, 'room connection has been cancelled'],
  ])('RF2: any other trouble while connecting is still an error (reason %s: %s)', async (reason, words) => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    const connecting = h.gate()
    h.connectGates.set('P', connecting)
    await press('Join call')
    connecting.reject(new Error(words))
    room('P').serverClose(reason)
    await tick()
    expect([useVoiceStore().status, useVoiceStore().errorMsg]).toEqual(['error', words])
    expect(page.text()).toContain('Voice error')
    expect(notice()).toBe('')
  })

  it('K4: any other refusal is shown as an error', async () => {
    await open('/messages/P')
    const pass = h.gate()
    h.tokenGates.set('P', pass)
    await press('Call')
    pass.reject(new ApiError(404, 'Channel not found.'))
    await tick()
    expect(useVoiceStore().status).toBe('error')
  })

  it.each([
    ['call_ended', 'That call has ended.'],
    ['kicked', "You're no longer in the call with Annie."],
  ])('K4: %s has words for a conversation, whichever news comes first', async (reason, words) => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    for (const [n, first] of ['voice server', 'gateway'].entries()) {
      await press('Join call')
      if (first === 'gateway') send('voice.disconnected', { channelId: 'P', reason })
      room('P', n).serverClose(DisconnectReason.PARTICIPANT_REMOVED)
      expect(notice()).not.toMatch(/channel|moderator/)
      if (first !== 'gateway') send('voice.disconnected', { channelId: 'P', reason })
      await tick()
      expect(notice()).toBe(words)
      expect(useVoiceStore().status).toBe('idle')
    }
  })

  it('K5: says the same while nobody answers, whatever the other person is doing, and stays in the call', async () => {
    const said: string[][] = []
    for (const [is, elsewhere] of [['Online', null], ['DoNotDisturb', null], ['Offline', null], ['Online', 'A']] as const) {
      annIs = is
      voiceStates = elsewhere ? [{ userId: 'ann', guildId: 'g1', channelId: elsewhere }] : []
      const n = h.rooms.length
      await open('/messages/P')
      await press('Call')
      const texts = [state()]
      await seconds(29)
      texts.push(state())
      await seconds(2)
      texts.push(state())
      await seconds(600)
      texts.push(state())
      said.push(texts)
      expect(room('P', n).micLive).toBe(true)
      expect(page.get('main').text()).not.toMatch(/ringing|busy|disturb/i)
      await press('Leave call')
      page.unmount()
    }
    for (const texts of said) expect(texts).toEqual(['Waiting for an answer…', 'Waiting for an answer…', 'No answer yet.', 'No answer yet.'])
    await open('/')
  })

  it('K5: the 30 seconds go on while you look at another page, and end when someone comes', async () => {
    await open('/messages/P')
    await press('Call')
    await seconds(20)
    await go('/')
    await seconds(11)
    await go('/messages/P')
    expect(state()).toBe('No answer yet.')
    await comes('P', 'ann')
    expect(state()).toBe('You are in the call.')
    await goes('P', 'ann') // they did answer
    await seconds(60)
    expect(state()).toBe('You are in the call.')
  })

  it('K5: an answer within the 30 seconds stays an answer', async () => {
    await open('/messages/P')
    await press('Call')
    await comes('P', 'ann')
    await seconds(60)
    expect(state()).toBe('You are in the call.')
  })

  it('K5: someone who joined waits for nobody', async () => {
    voiceStates = [inCall('ann', 'P')]
    await open('/messages/P')
    await press('Join call')
    expect(state()).toBe('You are in the call.')
  })

  it('K7: nothing of Lock In, also when coming from one', async () => {
    await open('/guild/g1')
    await page.findAll('button').find((b) => b.text().includes('Lounge'))!.trigger('click')
    await tick()
    await comes('A', 'ann')
    useLockInGroupStore().start(['ann'])
    await tick()
    expect(page.text()).toContain('Lock In')
    await go('/messages/P')
    await press('Leave call and start one here')
    await comes('P', 'ann')
    const groups = [{ id: 'l1', starterId: 'ann', people: [{ userId: 'ann', state: 'joined' }, { userId: 'user-1', state: 'invited' }] }]
    for (const channelId of ['A', 'P']) send('lockin.updated', { channelId, groups }) // Ann is in one with another window; none can be in P
    await tick()
    expect([useLockInStore().on, useLockInGroupStore().channelId]).toEqual([false, null])
    expect(page.text()).not.toMatch(/lock in/i)
    expect(page.find('[aria-label^="Lock In"], [title*="Lock In"]').exists()).toBe(false)
  })

  it('K2, K10: microphone trouble and blocked sound are said in the call area', async () => {
    useAudioStore().setInputGain(1.5)
    await open('/messages/P')
    await press('Call')
    prompt(0).deny()
    await tick()
    expect(useVoiceStore().warnMsg).toContain('microphone')
    expect(page.get('[data-call]').text()).toContain(useVoiceStore().warnMsg)
    useVoiceStore().soundLocked = true
    await tick()
    await press('Tap to enable sound')
    expect(useVoiceStore().soundLocked).toBe(false)
  })

  const declined = async (userId: string, conversationId = 'F'): Promise<void> => {
    send('call.declined', { ringId: 'r1', conversationId, userId })
    await tick()
  }

  it('W7: says who declined your call, several together, and you stay in it', async () => {
    await open('/messages/F')
    await press('Call')
    await declined('bob')
    expect(notice()).toBe('bob declined your call.')
    expect(state()).toBe('bob declined your call.') // stays after the notice is gone
    await declined('bob')
    await declined('ann')
    expect(notice()).toBe('bob and Annie declined your call.')
    await seconds(40)
    expect(state()).toBe('bob and Annie declined your call.')
    expect(room('F').micLive).toBe(true)
    await comes('F', 'ann')
    expect(state()).toBe('You are in the call.')
  })

  it('W7: forgets it with the call', async () => {
    await open('/messages/F')
    await press('Call')
    await declined('bob')
    await press('Leave call')
    await press('Call')
    expect(state()).toBe('Waiting for an answer…')
    await declined('ann')
    expect(notice()).toBe('Annie declined your call.')
  })

  it('W7: only the window in that call shows it', async () => {
    await open('/messages/F')
    await declined('bob') // the call is in another window of yours
    expect(notice()).toBe('')
    await go('/messages/P')
    await press('Call')
    await declined('bob')
    expect([notice(), state()]).toEqual(['', 'Waiting for an answer…'])
  })

  it('W6, W12: answering a ring joins the call, which goes on, with mute, deafen and your own ring', async () => {
    listed = [F] // the page doesn't know P yet, and a call in an unknown conversation would be ended
    await router.push('/guild/g1')
    page = mount(App, { global: { plugins: [router] }, attachTo: document.body })
    await tick()
    await ready()
    await page.findAll('button').find((b) => b.text().includes('Lounge'))!.trigger('click')
    await tick()
    expect(room('A').micLive).toBe(true)
    send('call.ringing', { ringId: 'r1', conversationId: 'P', caller: person('ann', 'Annie'), remainingMs: 30_000, sound: false, notify: true, leavesCall: true })
    await tick()
    h.passes.length = 0
    await press('Leave call and answer')
    await tick()
    expect(h.passes).toEqual(['/api/voice/P/token?join=true'])
    expect(router.currentRoute.value.path).toBe('/messages/P')
    expect([room('A').state, now()]).toEqual(['disconnected', { room: 'connected', micLive: true, channel: 'P', reported: 'P' }])
    expect(page.find('[data-ring]').exists()).toBe(false)
    talking = 0.05
    await seconds(0.2)
    expect(page.get('[data-avatar="user-1"]').classes()).toContain('ring-status-online')
    await page.get('[data-user-panel] button[title="Mute"]').trigger('click')
    await tick()
    expect([room('P').micLive, h.lastReport]).toEqual([false, { channelId: 'P', muted: true, deafened: false }])
  })

  it('K10: your own ring, mute and deafen work as in a channel', async () => {
    await open('/messages/P')
    await press('Call')
    const ring = (): boolean => page.get('[data-avatar="user-1"]').classes().includes('ring-status-online')
    talking = 0.05
    await seconds(0.2)
    expect(ring()).toBe(true)
    await page.get('[data-user-panel] button[title="Mute"]').trigger('click')
    await tick()
    expect([ring(), room('P').micLive, h.lastReport]).toEqual([false, false, { channelId: 'P', muted: true, deafened: false }])
    await page.get('[data-user-panel] button[title="Deafen"]').trigger('click')
    await tick()
    expect(h.lastReport).toEqual({ channelId: 'P', muted: true, deafened: true })
    await page.get('[data-user-panel] button[title="Unmute"]').trigger('click')
    await tick()
    expect([room('P').micLive, h.lastReport]).toEqual([true, { channelId: 'P', muted: false, deafened: false }])
  })
})
