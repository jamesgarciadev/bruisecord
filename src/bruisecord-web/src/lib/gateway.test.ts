// When the page is told that its connection was cut, and when not.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { connectGateway, disconnectGateway, gateway, onGatewayDropped } from '@/lib/gateway'

const h = vi.hoisted(() => ({
  close: (() => {}) as (error?: Error) => void,
  reconnecting: (() => {}) as (error?: Error) => void,
}))
vi.mock('@microsoft/signalr', () => {
  // Like the real one: onclose also runs after our own stop(), and without an error when the server says goodbye.
  const connection = {
    state: 'Disconnected',
    onreconnecting: (fn: () => void) => (h.reconnecting = fn),
    onclose: (fn: (error?: Error) => void) => (h.close = fn),
    start: async () => { connection.state = 'Connected' },
    stop: async () => { connection.state = 'Disconnected'; h.close() },
  }
  const builder = { withUrl: () => builder, withAutomaticReconnect: () => builder, configureLogging: () => builder, build: () => connection }
  return {
    HubConnectionBuilder: function () { return builder },
    HubConnectionState: { Disconnected: 'Disconnected', Connected: 'Connected' },
    LogLevel: { Warning: 3 },
  }
})

it('counts choosing a status without a connection as failed', async () => {
  await disconnectGateway()
  await expect(gateway.presenceUpdate('DoNotDisturb')).rejects.toThrow('Not connected')
})

describe('a dropped connection', () => {
  const dropped = vi.fn<() => void>()
  beforeEach(async () => {
    await disconnectGateway()
    onGatewayDropped(dropped)
    dropped.mockClear()
    await connectGateway()
  })

  it('is reported when the server closes it, which it does without an error', () => {
    h.close()
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('is reported when it breaks', () => {
    h.reconnecting(new Error('gone'))
    expect(dropped).toHaveBeenCalledTimes(1)
  })

  it('is not reported when we close it ourselves', async () => {
    await disconnectGateway()
    expect(dropped).not.toHaveBeenCalled()
  })
})
