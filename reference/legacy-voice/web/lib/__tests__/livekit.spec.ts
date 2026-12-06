import { describe, expect, it, vi, afterEach } from 'vitest'

type MockRoomInstance = { connect: ReturnType<typeof vi.fn> }
const mockInstances: MockRoomInstance[] = []

vi.mock('livekit-client', () => ({
  Room: class {
    connect = vi.fn().mockResolvedValue(undefined)
    on() {}
    constructor() {
      mockInstances.push(this as unknown as MockRoomInstance)
    }
  },
}))

import { fetchLivekitToken, joinRoom } from '../livekit'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchLivekitToken', () => {
  it('requests a token for the room and identity via /api/token', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ token: 'jwt-123' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLivekitToken('test', 'alice')).resolves.toEqual({ token: 'jwt-123' })
    expect(fetchMock).toHaveBeenCalledWith('/api/token?room=test&identity=alice')
  })

  it('throws when the token endpoint returns an error status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(fetchLivekitToken('test')).rejects.toThrow('token request failed: HTTP 503')
  })
})

describe('joinRoom', () => {
  it('connects over ws to the page origin /livekit path (http pages)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: 'jwt-456' }) }),
    )
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5173' })

    await joinRoom({ room: 'test', identity: 'bob' })

    expect(mockInstances).toHaveLength(1)
    expect(mockInstances[0]!.connect).toHaveBeenCalledWith('ws://localhost:5173/livekit', 'jwt-456')
  })

  it('connects over wss for https pages (Tailscale serve)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: 'jwt-789' }) }),
    )
    vi.stubGlobal('location', { protocol: 'https:', host: 'jamesam5.tail7baec.ts.net' })

    await joinRoom({ room: 'test', identity: 'carol' })

    expect(mockInstances).toHaveLength(2)
    expect(mockInstances[1]!.connect).toHaveBeenCalledWith('wss://jamesam5.tail7baec.ts.net/livekit', 'jwt-789')
  })

  it('connects to the API-provided URL when present (cloud mode)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: 'jwt-cloud', url: 'wss://proj.livekit.cloud' }) }),
    )

    await joinRoom({ room: 'test', identity: 'dave' })

    expect(mockInstances).toHaveLength(3)
    expect(mockInstances[2]!.connect).toHaveBeenCalledWith('wss://proj.livekit.cloud', 'jwt-cloud')
  })
})
