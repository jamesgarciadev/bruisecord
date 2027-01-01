// A small stand-in for the Mist server, for realPage.spec.ts: the few answers the page needs, and a SignalR (JSON) hub over a real
// WebSocket. In front of it is a relay that can lose the network. Only on 127.0.0.1, on ports the system picks.
import http from 'node:http'
import net from 'node:net'
import { performance } from 'node:perf_hooks'
import { clearInterval, setInterval } from 'node:timers'
import WebSocket from 'ws'

const END = '\x1e'
const person = (id: string, displayName: string) => ({ id, username: id, displayName, avatarKey: null })
const ME = person('me', 'Me')
const ANN = person('ann', 'Ann')
const TALK = { id: 'p1', rev: 1, kind: 'private', name: null, creatorId: null, people: [ANN, ME], createdAt: '2027-01-01T00:00:00Z', last: null }

/** `speed`: how many times faster than real the page's clock runs, so that the server's times match it. */
export async function startServer(speed = 1) {
  const state = {
    hubs: new Set<WebSocket>(),
    /** Every connection that was let in, and every one that was refused. */
    opened: 0,
    refused: 0,
    /** What the page asked the hub to do, without the questions whether it is still there. */
    told: [] as Array<[string, ...unknown[]]>,
    /** Requests for a new pass. */
    refreshes: 0,
    /** What such a request gets. */
    refresh: 200,
    /** The number of the pass that is good now. */
    pass: 1,
    paired: true,
    status: 'Online',
    messages: [] as Array<{ seq: number; rev: number }>,
  }
  let ring: { id: string; endsAt: number } | null = null
  const user = () => ({ ...ME, email: 'x', status: state.status, customStatusText: null, instanceRole: 'Member' })
  const left = (): number => (ring ? (ring.endsAt - performance.now()) * speed : 0)
  const rings = () => (ring && left() > 0
    ? [{ ringId: ring.id, conversationId: 'p1', caller: ANN, remainingMs: left(), sound: false, notify: true, leavesCall: false }] : [])
  const call = (ws: WebSocket, target: string, payload: unknown): void => {
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: 1, target, arguments: [payload] }) + END)
  }
  const all = (target: string, payload: unknown): void => state.hubs.forEach((ws) => call(ws, target, payload))
  const good = (req: http.IncomingMessage): boolean => req.headers.authorization === `Bearer x${state.pass}`

  const web = http.createServer((req, res) => {
    const path = req.url!.split('?')[0]!
    const json = (body: unknown, code = 200): void => {
      // No connection is used twice, because a browser also drops its old ones when the network changes.
      res.writeHead(code, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify(body))
    }
    if (path === '/api/pairing') return json({ required: true, paired: state.paired, deviceId: null, needsSetup: false, canRegister: true })
    if (!state.paired) return json({ detail: 'This device needs a code.', code: 'device_required' }, 403)
    if (path === '/api/auth/refresh') {
      state.refreshes++
      return state.refresh === 200 ? json({ user: user(), accessToken: `x${state.pass}`, expiresAt: '' }) : json({ detail: 'no' }, state.refresh)
    }
    if (!good(req)) return json({ detail: 'no' }, 401)
    if (path === '/hubs/gateway/negotiate') {
      const id = String(Math.random()).slice(2)
      return json({ connectionId: id, connectionToken: id, negotiateVersion: 1, availableTransports: [{ transport: 'WebSockets', transferFormats: ['Text'] }] })
    }
    if (path === '/api/friends') return json([{ ...ANN, presence: 'Online' }])
    if (path === '/api/conversations') return json([TALK])
    if (path.endsWith('/messages')) return json({ rev: state.messages.length, more: false, messages: [...state.messages].reverse() })
    if (path.endsWith('/changes')) {
      const since = Number(new URL(req.url!, 'http://x').searchParams.get('since'))
      return json({ rev: state.messages.length, reset: false, messages: state.messages.filter((m) => m.rev > since) })
    }
    return json(path.startsWith('/api/conversations/') ? TALK : [])
  })

  const sockets = new WebSocket.Server({
    server: web,
    verifyClient: ({ req }) => {
      const ok = state.paired && good(req)
      if (!ok) state.refused++
      return ok
    },
  })
  sockets.on('connection', (ws) => {
    let greeted = false
    const ping = setInterval(() => ws.readyState === 1 && ws.send('{"type":6}' + END), 15_000 / speed) // as ASP.NET does
    ws.on('message', (raw) => {
      for (const part of String(raw).split(END).filter(Boolean)) {
        const m = JSON.parse(part)
        if (!greeted) {
          greeted = true
          ws.send('{}' + END)
          state.opened++
          state.hubs.add(ws)
          call(ws, 'ready', { user: user(), guilds: [], channels: [], voiceStates: [], presences: [], lockIns: [], rings: rings() })
          call(ws, 'user.status.updated', { status: state.status })
        } else if (m.type === 1) {
          if (m.target !== 'Heartbeat') state.told.push([m.target, ...m.arguments])
          if (m.target === 'PresenceUpdate') all('user.status.updated', { status: (state.status = m.arguments[0]) })
          if (m.invocationId) ws.send(JSON.stringify({ type: 3, invocationId: m.invocationId, result: null }) + END)
        }
      }
    })
    ws.on('close', () => {
      clearInterval(ping)
      state.hubs.delete(ws)
    })
    ws.on('error', () => undefined)
  })
  const listen = (server: net.Server): Promise<number> =>
    new Promise((done) => server.listen(0, '127.0.0.1', () => done((server.address() as net.AddressInfo).port)))
  const port = await listen(web)

  // The network. 'cut': connections break at once, new ones fail. 'silent': nothing arrives any more, and nobody is told.
  let network: 'on' | 'cut' | 'silent' = 'on'
  const pairs = new Set<{ a: net.Socket; b: net.Socket; dead: boolean }>()
  const relay = net.createServer((a) => {
    if (network === 'cut') return void a.destroy()
    const pair = { a, b: net.connect(port, '127.0.0.1'), dead: network === 'silent' }
    pairs.add(pair)
    const over = (): void => {
      pairs.delete(pair)
      if (!pair.dead) for (const s of [a, pair.b]) s.destroy()
    }
    for (const [from, to] of [[a, pair.b], [pair.b, a]] as const) {
      from.on('data', (d) => pair.dead || to.write(d))
      from.on('close', over)
      from.on('error', () => undefined)
    }
  })
  const url = `http://127.0.0.1:${await listen(relay)}`

  return {
    url, state, all, left,
    down(how: 'cut' | 'silent'): void {
      network = how
      for (const p of pairs) {
        if (how === 'silent') p.dead = true
        else for (const s of [p.a, p.b]) s.destroy()
      }
    },
    /** Connections that were lost stay lost. */
    up(): void { network = 'on' },
    /** Ann calls. */
    ring(): void {
      ring = { id: `r${performance.now()}`, endsAt: performance.now() + 30_000 / speed }
      all('call.ringing', rings()[0])
    },
    /** Ann writes. */
    message(content: string): void {
      const n = state.messages.length + 1
      const m = { id: `m${n}`, conversationId: 'p1', seq: n, rev: n, nonce: `n${n}`, author: ANN, content, createdAt: '2027-01-01T00:00:00Z', editedAt: null, isDeleted: false, event: null, target: null }
      state.messages.push(m)
      all('message.created', m)
    },
    /** As when an admin removes this device. */
    removeDevice(): void {
      state.paired = false
      state.hubs.forEach((ws) => ws.close())
    },
    close(): void {
      sockets.close()
      web.closeAllConnections()
      web.close()
      for (const p of pairs) for (const s of [p.a, p.b]) s.destroy()
      relay.close()
    },
  }
}
