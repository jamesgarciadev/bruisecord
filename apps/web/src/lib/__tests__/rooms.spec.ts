import { describe, expect, it, vi } from 'vitest'
import { createRoom, deleteRoom, fetchRooms } from '../rooms'

describe('fetchRooms', () => {
  it('lists public rooms by default (no query string)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [{ name: 'a', isPrivate: false, createdAt: '' }] })
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchRooms()).resolves.toEqual([{ name: 'a', isPrivate: false, createdAt: '' }])
    expect(fetchMock).toHaveBeenCalledWith('/api/rooms')
  })

  it('passes includePrivate=true when asked for all rooms', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => [] })
    vi.stubGlobal('fetch', fetchMock)

    await fetchRooms(true)
    expect(fetchMock).toHaveBeenCalledWith('/api/rooms?includePrivate=true')
  })

  it('throws with the API error message on failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500, json: async () => ({ error: 'db down' }) }))
    await expect(fetchRooms()).rejects.toThrow('db down')
  })
})

describe('createRoom', () => {
  it('POSTs the name and privacy flag as JSON', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({ name: 'x', isPrivate: true, createdAt: '' }) })
    vi.stubGlobal('fetch', fetchMock)

    await expect(createRoom('x', true)).resolves.toEqual({ name: 'x', isPrivate: true, createdAt: '' })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/rooms')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ name: 'x', isPrivate: true })
  })

  it('surfaces the conflict message when the room exists', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "room 'x' already exists" }) }))
    await expect(createRoom('x', false)).rejects.toThrow("room 'x' already exists")
  })
})

describe('deleteRoom', () => {
  it('issues a DELETE for the encoded room name and accepts 204', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204, json: async () => undefined })
    vi.stubGlobal('fetch', fetchMock)

    await expect(deleteRoom('a b')).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledWith('/api/rooms/a%20b', { method: 'DELETE' })
  })

  it('throws on non-2xx responses other than 204', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }))
    await expect(deleteRoom('x')).rejects.toThrow('delete failed: HTTP 500')
  })
})
