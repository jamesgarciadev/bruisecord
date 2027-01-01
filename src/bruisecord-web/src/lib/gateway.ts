// SignalR gateway wrapper (bible §8). One connection per browser tab; the
// access token comes from the in-memory store via accessTokenFactory so the
// 15-min JWT is refreshed on every reconnect/negotiation. The hub path is
// proxied by Vite (dev) and the reverse proxy (prod) — never hardcode ports.

import {
  HubConnection,
  HubConnectionBuilder,
  HubConnectionState,
  LogLevel,
} from '@microsoft/signalr'

import { getAccessToken } from '@/lib/api'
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

type Handler<K extends keyof GatewayEvents> = (payload: GatewayEvents[K]) => void

let connection: HubConnection | null = null

let droppedHandler: () => void = () => {}
/** Called when the connection is lost without us closing it. The server also closes it when it removes a device. */
export function onGatewayDropped(handler: () => void): void { droppedHandler = handler }

export function gatewayState(): HubConnectionState | 'none' {
  return connection?.state ?? 'none'
}

export async function connectGateway(): Promise<HubConnection> {
  if (connection && connection.state !== HubConnectionState.Disconnected) return connection
  const opened = new HubConnectionBuilder()
    .withUrl('/hubs/gateway', {
      accessTokenFactory: () => getAccessToken() ?? '',
    })
    // Keeps trying: by default it gives up after 42 seconds, and the page then stays dead until it is reloaded.
    .withAutomaticReconnect({
      nextRetryDelayInMilliseconds: ({ previousRetryCount: n }) => [0, 2_000, 10_000][n] ?? 30_000,
    })
    .configureLogging(LogLevel.Warning)
    .build()
  connection = opened
  opened.onreconnecting(() => droppedHandler())
  opened.onclose(() => {
    // No error doesn't mean it was us: that is also how the server cuts off a removed device.
    if (connection === opened) droppedHandler()
  })
  await opened.start()
  return opened
}

export async function disconnectGateway(): Promise<void> {
  const ours = connection
  connection = null
  await ours?.stop()
}

/** Subscribe to a §8.2 event. Returns an unsubscribe function. */
export function onGatewayEvent<K extends keyof GatewayEvents>(
  event: K,
  handler: Handler<K>,
): () => void {
  if (!connection) throw new Error('gateway not connected')
  connection.on(event, handler as (payload: unknown) => void)
  return () => connection?.off(event, handler as (payload: unknown) => void)
}

/** §8.1 client→server methods (Phase 1 subset). */
export const gateway = {
  /** 'Online' | 'DoNotDisturb' | 'Invisible'. Fails without a connection, unlike the others here: someone is waiting for it. */
  presenceUpdate: async (status: string): Promise<void> => {
    if (!connection) throw new Error('Not connected')
    await connection.invoke('PresenceUpdate', status, null)
  },
  presenceActivity: (idle: boolean) => connection?.invoke('PresenceActivity', idle),
  heartbeat: () => connection?.invoke('Heartbeat'),
  /** §8.1 voice.state.update — channelId null = leave. Idempotent: the voice store's 30 s
   *  heartbeat re-sends the same payload (server: TTL refresh, no broadcast). */
  voiceStateUpdate: (channelId: string | null, selfMute: boolean, selfDeaf: boolean, selfVideo = false, selfStream = false) =>
    connection?.invoke('VoiceStateUpdate', channelId, selfMute, selfDeaf, selfVideo, selfStream),
}
