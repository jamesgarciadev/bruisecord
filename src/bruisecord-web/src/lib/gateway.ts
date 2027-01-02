// SignalR gateway wrapper (bible §8). One connection per browser tab. The page keeps it alive itself: SignalR's own way takes up to
// 30 s to notice a dead connection and then waits up to 30 s between attempts, and a call rings for only 30 s. The hub path is
// proxied by Vite (dev) and the reverse proxy (prod) — never hardcode ports.

import { HttpTransportType, HubConnection, HubConnectionBuilder, HubConnectionState, LogLevel } from '@microsoft/signalr'

import { api, freshAccessToken } from '@/lib/api'
import type { ReadyDto } from '@/lib/api'

export type GatewayEvents = {
  ready: ReadyDto
  'guild.created': { id: string; name: string; iconKey: string | null; ownerId: string }
  'guild.updated': { id: string; name: string; iconKey: string | null; ownerId: string }
  'guild.deleted': { id: string }
  'guild.joined': import('@/lib/api').GuildJoinedPayload
  'guild.member.added': import('@/lib/api').MemberDto
  'guild.member.updated': import('@/lib/api').MemberDto
  'guild.member.removed': import('@/lib/api').MemberDto
  'channel.created': import('@/lib/api').ChannelDto
  'channel.updated': import('@/lib/api').ChannelDto
  'channel.deleted': { id: string; guildId: string }
  'presence.updated': { userId: string; presence: string; customStatusText: string | null }
  /** The status we chose, in this or another window. Nobody else gets it. */
  'user.status.updated': { status: string }
  'voice.state.updated': import('@/lib/api').VoiceStateDto
  'message.created': import('@/lib/api').MessageDto
  'message.updated': import('@/lib/api').MessageDto
  'message.deleted': import('@/lib/api').MessageDto
  /** Messages were removed for good, with an account. */
  'conversation.reset': { conversationId: string }
  /** A private conversation or group is new to us, or its people or name changed. */
  'conversation.updated': import('@/lib/api').ConversationDto
  'conversation.removed': { conversationId: string; rev: number }
  /** Someone calls us. Again with the same `ringId`: something about it changed. */
  'call.ringing': import('@/lib/api').RingDto
  'call.ring.ended': { ringId: string; conversationId: string }
  /** Only to whoever called. */
  'call.declined': { ringId: string; conversationId: string; userId: string }
  /** Only sent to those who are Moderator or higher at that moment. */
  'audit.entry.created': import('@/lib/api').AuditLogEntryDto
  /** All Lock In groups in that channel, each time one of them changes. */
  'lockin.updated': import('@/lib/api').LockInChannelDto
  'lockin.invited': { channelId: string; groupId: string; fromUserId: string }
  /** The tab in `fromChannelId` switches to `toChannelId`; others ignore it. */
  'voice.moved': { fromChannelId: string; toChannelId: string }
  /**
   * 'disconnected' (by a moderator) | 'kicked' | 'left' | 'channel_deleted' | 'device_removed' | 'call_ended' (it was over when we
   * arrived to join it). In a conversation, whose ID `channelId` then is, only 'kicked', 'device_removed' and 'call_ended'.
   */
  'voice.disconnected': { channelId: string; reason: string }
}

type Handler = (payload: never) => void

/** From signing in to signing out. Its connection is replaced when it breaks; the listeners stay. */
interface Session {
  hub: HubConnection | null
  /** The hub answered, so it can be used. */
  open: boolean
  /** `ready` came. Until then the server answers nothing else. */
  ready: boolean
  handlers: Map<string, Set<Handler>>
  /** Attempts since the last `ready`, not since the last connection: the server may close it again and again. */
  tries: number
  /** Ends whatever `run` is waiting for. */
  wake: () => void
  /** Takes away the timer and the listeners. */
  end: () => void
}

/** Before each new attempt; from then on always the last one. So after a break without any news it takes at most 15 s. */
const PAUSES_MS = [0, 1_000, 2_000, 5_000]
const OPEN_MS = 8_000
const CHECK_EVERY_MS = 10_000
const ANSWER_MS = 5_000

let session: Session | null = null

let droppedHandler: () => void = () => {}
/** Called each time the connection is lost without us closing it. The server also closes it when it removes a device. */
export function onGatewayDropped(handler: () => void): void { droppedHandler = handler }

function build(s: Session): HubConnection {
  const hub = new HubConnectionBuilder()
    // Straight to the WebSocket: the request that normally comes first could go over an old HTTP connection, which may be dead too.
    .withUrl('/hubs/gateway', { accessTokenFactory: async () => (await freshAccessToken()) ?? '', transport: HttpTransportType.WebSockets, skipNegotiation: true })
    .configureLogging(LogLevel.None) // a failed attempt is nothing special
    .build()
  hub.on('ready', () => {
    if (s.hub !== hub) return
    s.ready = true
    s.tries = 0
  })
  for (const name of s.handlers.keys()) listen(s, hub, name)
  // No error doesn't mean it was us: that is also how the server cuts off a removed device.
  hub.onclose(() => lose(s, hub))
  return hub
}

function listen(s: Session, hub: HubConnection, name: string): void {
  hub.on(name, (payload: never) => {
    // Nothing late from a connection that was given up, or from the last account.
    if (session !== s || s.hub !== hub) return
    s.handlers.get(name)!.forEach((fn) => {
      try {
        fn(payload)
      } catch (e) {
        // SignalR would keep it to itself (LogLevel.None), and skip the other listeners. Never the payload: it can be a message.
        console.error(`A listener for ${name} failed:`, e)
      }
    })
  })
}

/** True if `work` succeeds within `ms`. `s.wake()` ends it early. Without `work`, just a pause. */
function wait(s: Session, ms: number, work?: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (ok: boolean): void => {
      clearTimeout(timer)
      resolve(ok)
    }
    const timer = ms === Infinity ? undefined : setTimeout(() => done(false), ms)
    s.wake = () => done(false)
    work?.then(() => done(true), () => done(false))
  })
}

async function run(s: Session): Promise<void> {
  while (session === s) {
    s.ready = false
    const hub = (s.hub = build(s))
    const opened = await wait(s, OPEN_MS, hub.start())
    if (session === s && opened && hub.state === HubConnectionState.Connected) {
      s.open = true
      await wait(s, Infinity) // until it is lost
    } else if (session === s) askWhy()
    void hub.stop() // also closes one that opens only now
    if (session !== s) return
    await wait(s, PAUSES_MS[Math.min(s.tries++, PAUSES_MS.length - 1)]!)
  }
}

let asking: Promise<unknown> | null = null
/** A refused WebSocket gives no reason. After an ordinary request, lib/api.ts renews the pass, or leaves if this login or device is gone. */
function askWhy(): void {
  asking ??= api.listGuilds().catch(() => undefined).finally(() => (asking = null))
}

function lose(s: Session, hub: HubConnection): void {
  if (session !== s || s.hub !== hub || !s.open) return
  s.open = false
  droppedHandler()
  s.wake()
}

/** A connection whose network is gone looks fine until somebody asks. */
async function check(s: Session): Promise<void> {
  const { hub } = s
  if (!hub || !s.open || !s.ready) return
  const late = setTimeout(() => lose(s, hub), ANSWER_MS)
  await hub.invoke('Heartbeat').catch(() => lose(s, hub))
  clearTimeout(late)
}

/** Starts connecting, and keeps at it until `disconnectGateway`. The same object for all that time, whatever happens to the connection. */
export async function connectGateway(): Promise<unknown> {
  if (session) return session
  const s: Session = { hub: null, open: false, ready: false, handlers: new Map(), tries: 0, wake: () => {}, end: () => {} }
  session = s
  // The network was gone, and with it every connection, also one that is just being made.
  const online = (): void => {
    s.tries = 0
    if (s.open) lose(s, s.hub!)
    else s.wake()
  }
  const look = (): void => void (document.visibilityState === 'visible' && check(s))
  const changed = (): void => void check(s)
  const network = (navigator as { connection?: EventTarget }).connection // from Wi-Fi to mobile data; not in every browser
  const timer = setInterval(changed, CHECK_EVERY_MS)
  window.addEventListener('online', online)
  document.addEventListener('visibilitychange', look)
  network?.addEventListener('change', changed)
  s.end = () => {
    clearInterval(timer)
    window.removeEventListener('online', online)
    document.removeEventListener('visibilitychange', look)
    network?.removeEventListener('change', changed)
  }
  void run(s)
  return s
}

export async function disconnectGateway(): Promise<void> {
  const s = session
  if (!s) return
  session = null
  s.end()
  // What was just sent still goes out. One that isn't open yet may take long to give up, and `run` closes it.
  const closed = s.open ? s.hub!.stop() : undefined
  s.open = false
  s.wake()
  await closed
}

/** Subscribe to a §8.2 event. Returns an unsubscribe function. */
export function onGatewayEvent<K extends keyof GatewayEvents>(event: K, handler: (payload: GatewayEvents[K]) => void): () => void {
  const s = session
  if (!s) throw new Error('gateway not connected')
  if (!s.handlers.has(event)) {
    s.handlers.set(event, new Set())
    if (s.hub) listen(s, s.hub, event)
  }
  const ours = s.handlers.get(event)!
  ours.add(handler as Handler)
  return () => void ours.delete(handler as Handler)
}

const openHub = (): HubConnection | undefined => (session?.open ? session.hub! : undefined)

/** §8.1 client→server methods (Phase 1 subset). */
export const gateway = {
  /** 'Online' | 'DoNotDisturb' | 'Invisible'. Fails without a connection, unlike the others here: someone is waiting for it. */
  presenceUpdate: async (status: string): Promise<void> => {
    const hub = openHub()
    if (!hub) throw new Error('Not connected')
    await hub.invoke('PresenceUpdate', status, null)
  },
  presenceActivity: (idle: boolean) => openHub()?.invoke('PresenceActivity', idle),
  /** §8.1 voice.state.update — channelId null = leave. Idempotent: the voice store's 30 s
   *  heartbeat re-sends the same payload (server: TTL refresh, no broadcast). */
  voiceStateUpdate: (channelId: string | null, selfMute: boolean, selfDeaf: boolean, selfVideo = false, selfStream = false) =>
    openHub()?.invoke('VoiceStateUpdate', channelId, selfMute, selfDeaf, selfVideo, selfStream),
}
