// Room registry client: talks to the bruisecord API's /api/rooms endpoints (proxied at /api in dev).

export interface Room {
  name: string
  isPrivate: boolean
  createdAt: string
}

async function parse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: string }
      if (body.error) detail = body.error
    } catch {
      /* keep the status text */
    }
    throw new Error(detail)
  }
  return (await res.json()) as T
}

/** List rooms. Private rooms are hidden unless includePrivate is true. */
export async function fetchRooms(includePrivate = false): Promise<Room[]> {
  const qs = includePrivate ? '?includePrivate=true' : ''
  const res = await fetch(`/api/rooms${qs}`)
  return parse<Room[]>(res)
}

/** Create a room (public or private). Throws with the API's error message on conflict. */
export async function createRoom(name: string, isPrivate: boolean): Promise<Room> {
  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, isPrivate }),
  })
  return parse<Room>(res)
}

/** Delete a room from the registry (does not kick out live participants). */
export async function deleteRoom(name: string): Promise<void> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(name)}`, { method: 'DELETE' })
  if (!res.ok && res.status !== 204) throw new Error(`delete failed: HTTP ${res.status}`)
}
