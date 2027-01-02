// When the page is told that its connection was cut, and how it gets a new one. __tests__/realPage.spec.ts has the real client.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { connectGateway, disconnectGateway, gateway, onGatewayDropped, onGatewayEvent } from '@/lib/gateway'

class FakeHub {
  state = 'Disconnected'
  born = Date.now()
  heard = new Map<string, Array<(p: unknown) => void>>()
  asked: string[] = []
  close: (error?: Error) => void = () => {}
  /** These let start() succeed or fail. */
  opens!: () => void
  fails!: () => void
  answer: () => Promise<void> = async () => undefined
  onclose = (fn: (error?: Error) => void): void => void (this.close = fn)
  on = (name: string, fn: (p: unknown) => void): void => void this.heard.set(name, [...(this.heard.get(name) ?? []), fn])
  start = (): Promise<void> => new Promise((done, no) => {
    this.opens = () => {
      this.state = 'Connected'
      done()
    }
    this.fails = () => no(new Error('refused'))
  })
  private cancel: Array<(why: Error) => void> = []
  // Like the real one: onclose also runs after our own stop(), and without an error when the server says goodbye. What was asked
  // and not answered yet fails.
  stop = vi.fn<() => Promise<void>>(async () => {
    const was = this.state
    this.state = 'Disconnected'
    this.cancel.forEach((no) => no(new Error('closed')))
    if (was === 'Connected') this.close()
  })
  invoke = (name: string): Promise<void> => {
    this.asked.push(name)
    return Promise.race([this.answer(), new Promise<void>((_, no) => this.cancel.push(no))])
  }
  send = (name: string, payload?: unknown): void => this.heard.get(name)?.forEach((fn) => fn(payload))
}
const h = vi.hoisted(() => ({ hubs: [] as unknown[], make: (() => null) as () => unknown, why: 0 }))
const hubs = h.hubs as FakeHub[]
h.make = () => new FakeHub()
vi.mock('@microsoft/signalr', () => {
  const build = () => {
    const hub = h.make()
    h.hubs.push(hub)
    return hub
  }
  const builder = { withUrl: () => builder, configureLogging: () => builder, build }
  return {
    HubConnectionBuilder: function () { return builder },
    HubConnectionState: { Disconnected: 'Disconnected', Connected: 'Connected' },
    HttpTransportType: { WebSockets: 1 },
    LogLevel: { None: 6 },
  }
})
vi.mock('@/lib/api', () => ({ freshAccessToken: async () => 'x', api: { listGuilds: async () => void h.why++ } }))

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
const last = (): FakeHub => hubs[hubs.length - 1]!
/** The newest connection opens, and the server greets us. */
async function greet(): Promise<FakeHub> {
  last().opens()
  await pass(0)
  last().send('ready')
  return last()
}
const online = (): Promise<unknown> => {
  window.dispatchEvent(new Event('online'))
  return pass(0)
}

beforeEach(async () => {
  vi.useFakeTimers()
  await disconnectGateway()
  hubs.length = 0
  h.why = 0
})
afterEach(async () => {
  await disconnectGateway()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('counts choosing a status without a connection as failed', async () => {
  await expect(gateway.presenceUpdate('DoNotDisturb')).rejects.toThrow('Not connected')
  await connectGateway()
  await expect(gateway.presenceUpdate('DoNotDisturb')).rejects.toThrow('Not connected')
})

describe('a dropped connection', () => {
  const dropped = vi.fn<() => void>()
  beforeEach(async () => {
    onGatewayDropped(dropped)
    dropped.mockClear()
    await connectGateway()
    await greet()
  })

  it('is reported when the server closes it, which it does without an error', () => {
    last().close()
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('is reported when it breaks', () => {
    last().close(new Error('gone'))
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('is not reported when we close it ourselves', async () => {
    await disconnectGateway()
    expect(dropped).not.toHaveBeenCalled()
  })

  it('is reported once for each connection, not for each attempt', async () => {
    last().close()
    for (let i = 0; i < 4; i++) {
      await pass(5000)
      last().fails()
    }
    await pass(5000)
    expect(hubs.length).toBeGreaterThan(3)
    expect(dropped).toHaveBeenCalledTimes(1)
    last().opens()
    await pass(0)
    last().close()
    expect(dropped).toHaveBeenCalledTimes(2)
  })
})

describe('getting a new one', () => {
  it('tries after 0, 1, 2 and then every 5 s, for as long as it takes, and asks why it was refused', async () => {
    await connectGateway()
    await greet()
    last().close()
    const gaps: number[] = []
    for (let i = 0; i < 200; i++) {
      const [n, from] = [hubs.length, Date.now()]
      while (hubs.length === n) await pass(100)
      gaps.push(Math.round((Date.now() - from) / 1000))
      last().fails()
      await pass(0)
    }
    expect(gaps.slice(0, 3)).toEqual([0, 1, 2])
    expect(new Set(gaps.slice(3))).toEqual(new Set([5])) // for more than a quarter of an hour
    expect(h.why).toBe(200)
  })

  it('gives each attempt 8 s, and hears nothing from one that opens after that', async () => {
    await connectGateway()
    const first = last()
    const heard = vi.fn<(p: unknown) => void>()
    onGatewayEvent('guild.deleted', heard) // on both connections
    await pass(7900)
    expect(hubs).toHaveLength(1)
    await pass(200)
    expect(hubs).toHaveLength(2)
    expect(first.stop).toHaveBeenCalled()
    for (const [hub, id] of [[first, 'late'], [last(), 'g']] as const) hub.send('guild.deleted', { id })
    expect(heard.mock.calls).toEqual([[{ id: 'g' }]])
  })

  it('does not hurry when the server closes each connection before it greets us', async () => {
    await connectGateway()
    await greet()
    last().close()
    for (let i = 0; i < 300; i++) {
      await pass(100)
      const hub = last()
      hub.opens()
      await pass(0)
      hub.close()
    }
    expect(hubs.length).toBeLessThan(12) // in half a minute
  })

  it('at "online" replaces the connection at once, also one that is just being made, and begins with the short pauses', async () => {
    await connectGateway()
    await greet()
    await online()
    expect(hubs).toHaveLength(2)
    await pass(3000) // still being made: over the old network it never would be
    await online()
    expect(hubs).toHaveLength(3)
    for (let i = 0; i < 5; i++) {
      last().fails()
      await pass(5000)
    }
    last().fails()
    await pass(100)
    const n = hubs.length // in a long pause now
    await online()
    expect(hubs).toHaveLength(n + 1)
    last().fails() // a network that is just back may need a moment
    await pass(1100)
    expect(hubs).toHaveLength(n + 2)
  })

  it('keeps the listeners, each once, and stays the same thing for the page', async () => {
    const one = await connectGateway()
    const heard = vi.fn<(p: unknown) => void>()
    const off = onGatewayEvent('guild.deleted', heard)
    for (let i = 0; i < 3; i++) {
      await greet()
      heard.mockClear()
      last().send('guild.deleted', { id: 'g' })
      expect(heard).toHaveBeenCalledTimes(1)
      last().close()
      await pass(0)
    }
    expect(await connectGateway()).toBe(one)
    await greet()
    off()
    heard.mockClear()
    last().send('guild.deleted', { id: 'g' })
    expect(heard).not.toHaveBeenCalled()
  })
})

it('shows an error in one of our own listeners, and the others still run, now and next time', async () => {
  const shown = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  await connectGateway()
  await greet()
  const heard: string[] = []
  const error = new Error('ours')
  onGatewayEvent('guild.deleted', () => void heard.push('first'))
  onGatewayEvent('guild.deleted', () => {
    throw error
  })
  onGatewayEvent('guild.deleted', () => void heard.push('last'))
  for (const n of [1, 2]) {
    expect(() => last().send('guild.deleted', { id: 'secret' })).not.toThrow()
    expect(heard).toHaveLength(2 * n)
    expect(shown).toHaveBeenCalledTimes(n)
  }
  expect(heard).toEqual(['first', 'last', 'first', 'last'])
  expect(shown.mock.calls[0]).toContain(error)
  expect(String(shown.mock.calls[0]![0])).toContain('guild.deleted')
  expect(JSON.stringify(shown.mock.calls)).not.toContain('secret') // it can be the text of a message
  expect(hubs).toHaveLength(1)
})

describe('a connection that only went silent', () => {
  const silent = (): Promise<void> => new Promise(() => {})

  it('is found out within 15 s, in the worst case', async () => {
    await connectGateway()
    const hub = await greet()
    await pass(9900)
    expect(hub.asked).toEqual([])
    await pass(200)
    expect(hub.asked).toEqual(['Heartbeat'])
    hub.answer = silent // right after it answered
    await pass(14_950)
    expect(hubs).toHaveLength(2)
  })

  it.each(['the page is shown again', 'the kind of network changes'])('is found out within 5 s when %s', async (what) => {
    const network = new EventTarget()
    vi.stubGlobal('navigator', { connection: network })
    await connectGateway()
    const hub = await greet()
    const happens = (): unknown => (what.startsWith('the page') ? document.dispatchEvent(new Event('visibilitychange')) : network.dispatchEvent(new Event('change')))
    happens()
    await pass(6000)
    expect(hubs).toHaveLength(1) // it answered
    hub.answer = silent
    happens()
    await pass(5010)
    expect(hubs).toHaveLength(2)
  })

  it('is not one that has yet to greet us, because until then the server answers nothing', async () => {
    await connectGateway()
    last().answer = silent
    last().opens()
    await pass(25_000)
    expect([hubs.length, last().asked]).toEqual([1, []])
  })
})

describe('signing out', () => {
  it.each(['connected', 'connecting', 'in a pause', 'asking'])('leaves no connection, timer or listener (%s)', async (when) => {
    const network = new EventTarget()
    vi.stubGlobal('navigator', { connection: network })
    const left = new Set<unknown>()
    for (const target of [window, document, network] as EventTarget[]) {
      const add = target.addEventListener.bind(target)
      const remove = target.removeEventListener.bind(target)
      vi.spyOn(target, 'addEventListener').mockImplementation((name, fn) => {
        left.add(fn)
        add(name, fn)
      })
      vi.spyOn(target, 'removeEventListener').mockImplementation((name, fn) => {
        left.delete(fn)
        remove(name, fn)
      })
    }
    await connectGateway()
    expect(left.size).toBe(3)
    if (when === 'connected' || when === 'asking') await greet()
    if (when === 'asking') {
      last().answer = () => new Promise(() => {})
      await pass(11_000)
    }
    expect(last().asked).toHaveLength(when === 'asking' ? 1 : 0)
    if (when === 'in a pause') {
      last().fails()
      await pass(0)
      last().fails()
      await pass(100)
    }
    const n = hubs.length
    await disconnectGateway()
    await pass(0)
    expect(left.size).toBe(0)
    expect(last().stop).toHaveBeenCalled()
    await pass(0)
    expect(vi.getTimerCount()).toBe(0)
    await pass(60_000)
    expect(hubs).toHaveLength(n)
  })
})
