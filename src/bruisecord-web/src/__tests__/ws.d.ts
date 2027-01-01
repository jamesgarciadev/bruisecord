// The little of `ws` that mistServer.ts uses. The package has no types of its own.
declare module 'ws' {
  import type { IncomingMessage, Server } from 'node:http'

  export default class WebSocket {
    static Server: new (options: { server: Server; verifyClient: (info: { req: IncomingMessage }) => boolean }) => {
      on(event: 'connection', fn: (ws: WebSocket) => void): void
      close(): void
    }
    readyState: number
    send(data: string): void
    close(): void
    on(event: 'message', fn: (data: unknown) => void): void
    on(event: 'close' | 'error', fn: () => void): void
  }
}
