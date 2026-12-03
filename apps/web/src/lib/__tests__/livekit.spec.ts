import { describe, expect, it, vi } from 'vitest'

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

describe('fetchLivekitToken', () => {
  it('requests a token for the room and identity via /api/token', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: 'jwt-123' }) })
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchLivekitToken('test', 'alice')).resolves.toBe('jwt-123')
    expect(fetchMock).toHaveBeenCalledWith('/api/token?room=test&identity=alice')
  })

  it('throws when the token endpoint returns an error status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))
    await expect(fetchLivekitToken('test')).rejects.toThrow('token request failed: HTTP 503')
  })
})

describe('joinRoom', () => {
  it('connects the room client with the minted token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ token: 'jwt-456' }) }),
    )

    await joinRoom({ room: 'test', identity: 'bob' })

    expect(mockInstances).toHaveLength(1)
    expect(mockInstances[0].connect).toHaveBeenCalledWith(expect.stringContaining('ws://'), 'jwt-456')
  })
})
