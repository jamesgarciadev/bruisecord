// Typed API client (bible §9). Access token lives in memory ONLY (§6.1) —
// the refresh token rides an httpOnly cookie scoped to /api/auth, so every
// request sends credentials. A 401 triggers exactly one refresh+retry.

export interface PublicUser {
  id: string
  username: string
  displayName: string | null
  email: string
  status: string
  avatarKey: string | null
  customStatusText: string | null
  /** On the whole server; guild roles are separate. */
  instanceRole: 'Owner' | 'Admin' | 'Member'
}

/** The app adds this to the user agent itself. Only guidance: any browser could claim it. */
export const inWindowsApp = (): boolean => /\bMistWindows\//.test(navigator.userAgent)

/** GET /api/pairing: what this browser or app may do here (docs/phase5-clients-design.md). */
export interface PairingStatus {
  required: boolean; paired: boolean; deviceId: string | null; needsSetup: boolean; canRegister: boolean
}
export interface PairingCodeDto { code: string; expiresAt: string }

/** GET /api/instance/accounts, for the Owner only. */
export interface InstanceOverview {
  accounts: Array<{
    id: string; username: string; displayName: string | null; role: PublicUser['instanceRole']
    disabled: boolean; createdAt: string; lastSeenAt: string | null
  }>
  devices: Array<{
    id: string; name: string; type: string; pairedById: string | null; pairedAt: string; lastUsedAt: string; accountIds: string[]
  }>
  addresses: Array<{ address: string; userId: string | null; deviceId: string | null; lastAt: string }>
}

// Flat shape returned by login/register/refresh — the refresh token itself is
// never in the body, only the httpOnly cookie (bible §6.1).
export interface AuthResult {
  user: PublicUser
  accessToken: string
  expiresAt: string
}

export interface GuildDto { id: string; name: string; iconKey: string | null; ownerId: string }

export interface ChannelDto {
  id: string; guildId: string; parentId: string | null; type: string; name: string
  position: number; userLimit: number | null; bitrate: number; isLocked: boolean
  videoEnabled: boolean; streamingEnabled: boolean; soundboardEnabled: boolean
  requirePushToTalk: boolean; slowModeSeconds: number; isReadOnly: boolean
  /** Where its messages are; text channels only. */
  conversationId: string | null
}

/** docs/messages-design.md, 2.3. `seq`: its place, never changes. `rev`: the conversation's number at its last change. */
export interface MessageDto {
  id: string; conversationId: string; seq: number; rev: number; nonce: string
  author: PersonDto
  content: string; createdAt: string; editedAt: string | null; isDeleted: boolean
  /** added, removed, left, renamed or call: a line that nobody typed. `content` of a call: its seconds, empty while it is on. */
  event: string | null
  /** Who was added or removed; null once that account is deleted. */
  target: PersonDto | null
}
export interface PersonDto { id: string; username: string; displayName: string | null; avatarKey: string | null }
/** A private conversation or a group. `rev`: how new this is; notices can arrive in the wrong order. */
export interface ConversationDto {
  id: string; rev: number; kind: 'private' | 'group'; name: string | null
  /** Who can remove people; groups only. */
  creatorId: string | null
  people: PersonDto[]; createdAt: string
  /** Only in the list. */
  last: MessageDto | null
}
/** Our own copy of a ring. The server decides on `sound` and `notify` (outside Mist, while its window is closed); we only obey. */
export interface RingDto {
  ringId: string; conversationId: string; caller: PersonDto; remainingMs: number; sound: boolean; notify: boolean
  /** We are in another call, maybe on another device. */
  leavesCall: boolean
}
/** Newest first. */
export interface MessagePageDto { rev: number; more: boolean; messages: MessageDto[] }
export interface MessageChangesDto { reset: boolean; rev: number; messages: MessageDto[] }

export interface MemberDto {
  guildId: string; userId: string; username: string; displayName: string | null; nickname: string | null
  role: string; presence: string; avatarKey: string | null; joinedAt: string
  serverMuted: boolean; serverDeafened: boolean
}

/** GET /api/friends: everyone who shares a server with you. */
export interface FriendDto {
  id: string; username: string; displayName: string | null; avatarKey: string | null; presence: string
}

/** A moderation log entry (§10.7). `changes` keeps the names as they were at the time. */
export interface AuditLogEntryDto {
  guildId: string
  id: string; actorId: string; action: string; targetUserId: string | null; channelId: string | null
  reason: string | null; changes: Record<string, string | null>; createdAt: string
}

/** `applied` false: saved, but the voice server couldn't be reached. The server keeps retrying. */
export interface MemberUpdateResult { member: MemberDto; applied: boolean }

export interface PresenceDto { userId: string; presence: string; customStatusText: string | null }

/** §5.8 VoiceState — ephemeral (Redis-backed). `channelId: null` = user left voice (§8.2 voice.state.updated). */
export interface VoiceStateDto {
  userId: string; channelId: string | null; sessionId: string
  /** One of these two: a server's channel, or a call in a conversation. */
  guildId: string | null; conversationId?: string | null
  selfMute: boolean; selfDeaf: boolean; selfVideo: boolean; selfStream: boolean
  serverMute: boolean; serverDeaf: boolean; joinedAt: string
  /** Muted by a moderator in this channel only; serverMute is the server-wide one. */
  roomMute: boolean
}

export interface InvitePreviewDto { code: string; guildName: string; guildIconKey: string | null; memberCount: number }

/** Response of POST /api/invites/{code}/accept — guildId for immediate navigation. */
export interface InviteAcceptedDto { guildId: string; member: MemberDto }

/** §8.2 guild.joined — personal realtime event: the joined guild + its channels. */
export interface GuildJoinedPayload { guild: GuildDto; channels: ChannelDto[] }

export interface InviteDto {
  id: string; code: string; guildId: string; maxUses: number | null
  uses: number; expiresAt: string | null; createdAt: string
}

/** Shared Lock In (docs/shared-lock-in-design.md). `invited`: no answer yet. `declined`: "Not now". */
export interface LockInGroupDto {
  id: string
  starterId: string
  /** `away`: dropped out of the call. Their place is held for a minute, but they may join another group. */
  people: Array<{ userId: string; state: 'joined' | 'invited' | 'declined'; away?: boolean }>
}
export interface LockInChannelDto { channelId: string; groups: LockInGroupDto[] }
/** `group` null: nobody picked could be added, so there is no group. */
export interface LockInResult {
  group: LockInGroupDto | null
  skipped: Array<{ userId: string; reason: 'not_here' | 'in_another' | 'already_listed' }>
}

export interface ReadyDto {
  lockIns: LockInChannelDto[]
  user: PublicUser
  guilds: GuildDto[]
  channels: ChannelDto[]
  voiceStates: VoiceStateDto[]
  presences: PresenceDto[]
  rings: RingDto[]
}

export class ApiError extends Error {
  constructor(public status: number, message: string, public detail?: unknown) {
    super(message)
  }
}

let accessToken: string | null = null

let receivedAt = 0

export function setAccessToken(token: string | null): void {
  accessToken = token
  receivedAt = Date.now()
}

const MINUTE = 60_000
/** A pass is good for 15 minutes (bible ADR-008), counted from its arrival, because the clock here may be wrong. */
const RENEW_AFTER = 10 * MINUTE
const SURELY_GOOD = 14 * MINUTE

/** For the live connection, which can't renew its pass after a 401 as `request` does. Null: signed out. */
export async function freshAccessToken(): Promise<string | null> {
  const age = Date.now() - receivedAt
  if (accessToken && age < RENEW_AFTER) return accessToken
  const renewed = tryRefresh()
  if (!accessToken || age >= SURELY_GOOD) await renewed
  else {
    // A slow answer doesn't hold up the connection while the old one still works.
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([renewed, new Promise((r) => (timer = setTimeout(r, 1500)))])
    clearTimeout(timer)
  }
  return accessToken
}

type Lost = 'device' | 'session'
let lostHandler: (what: Lost) => void = () => {}
/** Called when the server stops accepting this device, or this login. */
export function onAccessLost(handler: (what: Lost) => void): void { lostHandler = handler }

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

async function rawRequest<T>(method: Method, path: string, body?: unknown, extra?: Record<string, string>): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extra }
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`
  const res = await fetch(path, {
    method,
    headers,
    credentials: 'include',
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (res.status === 204) return undefined as T
  const text = await res.text()
  const parsed = text ? JSON.parse(text) : null
  if (!res.ok) {
    // RFC 7807 ProblemDetails: { title, status, detail?, errors? }
    const detail = parsed?.detail ?? parsed?.title ?? res.statusText
    const error = new ApiError(res.status, String(detail), parsed)
    if (parsed?.code === 'device_required') lostHandler('device')
    throw error
  }
  return parsed as T
}

let refreshPromise: Promise<boolean> | null = null

/**
 * One tab after the other. All of them come back at the same moment when the network does, and the server takes a second use of
 * the same cookie for theft and ends the login. Not every browser can do this, and none on plain http.
 */
const oneTabAtATime = <T>(work: () => Promise<T>): Promise<T> =>
  'locks' in navigator ? (navigator.locks.request('mist.refresh', work) as Promise<T>) : work()

/** One in-flight refresh at a time; resolves true when a new token was stored. Never cancel it, for the same reason. */
async function tryRefresh(): Promise<boolean> {
  refreshPromise ??= (async () => {
    const before = accessToken
    try {
      const result = await oneTabAtATime(() => rawRequest<AuthResult>('POST', '/api/auth/refresh'))
      if (accessToken !== before) return accessToken !== null // signed out meanwhile, or someone else signed in
      setAccessToken(result.accessToken)
      return true
    } catch (e) {
      // Only when refused. If the server is merely unreachable, the login may still be good.
      if (accessToken !== before || !(e instanceof ApiError && (e.status === 401 || e.status === 403))) return false
      setAccessToken(null)
      if (before !== null) lostHandler('session')
      return false
    } finally {
      // allow a fresh attempt after this settles
      setTimeout(() => { refreshPromise = null }, 0)
    }
  })()
  return refreshPromise
}

async function request<T>(method: Method, path: string, body?: unknown, retry = true, extra?: Record<string, string>): Promise<T> {
  try {
    return await rawRequest<T>(method, path, body, extra)
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && retry && !path.startsWith('/api/auth/')) {
      if (await tryRefresh()) return request<T>(method, path, body, false, extra)
    }
    throw err
  }
}

export const AUDIT_PAGE = 50

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),

  // ---- auth ----
  login: (identifier: string, password: string) =>
    request<AuthResult>('POST', '/api/auth/login', { identifier, password }, false),
  register: (body: {
    email: string; username: string; displayName?: string | null; password: string
    dateOfBirth: string; agreeTerms: boolean; inviteCode?: string | null
  }) => request<AuthResult>('POST', '/api/auth/register', body, false),
  logout: () => request<void>('POST', '/api/auth/logout'),
  usernameAvailable: (username: string) =>
    request<{ available: boolean }>('GET', `/api/auth/username-available?u=${encodeURIComponent(username)}`, undefined, false),

  // ---- this device and this server ----
  pairingStatus: () => request<PairingStatus>('GET', '/api/pairing'),
  pair: (code: string, name: string) =>
    request<void>('POST', '/api/pairing', { code, name, type: inWindowsApp() ? 'windows' : 'browser' }),
  pairingCode: () => request<PairingCodeDto | undefined>('GET', '/api/instance/pairing-code'),
  newPairingCode: () => request<PairingCodeDto>('POST', '/api/instance/pairing-code'),
  instance: () => request<InstanceOverview>('GET', '/api/instance/accounts'),
  changeAccount: (id: string, change: { role?: 'Admin' | 'Member'; disabled?: boolean }) =>
    request<void>('PATCH', `/api/instance/accounts/${id}`, change),
  removeDevice: (id: string) => request<void>('DELETE', `/api/instance/devices/${id}`),

  friends: () => request<FriendDto[]>('GET', '/api/friends'),

  // ---- private conversations and groups ----
  conversations: () => request<ConversationDto[]>('GET', '/api/conversations'),
  conversation: (id: string) => request<ConversationDto>('GET', `/api/conversations/${encodeURIComponent(id)}`),
  openPrivate: (userId: string) => request<ConversationDto>('POST', `/api/conversations/private/${userId}`),
  createGroup: (userIds: string[], name: string) => request<ConversationDto>('POST', '/api/conversations/groups', { userIds, name }),
  renameGroup: (id: string, name: string) => request<ConversationDto>('PATCH', `/api/conversations/${id}`, { name }),
  addToGroup: (id: string, userId: string) => request<ConversationDto>('PUT', `/api/conversations/${id}/members/${userId}`),
  removeFromGroup: (id: string, userId: string) => request<void>('DELETE', `/api/conversations/${id}/members/${userId}`),
  /** Stops the ring on all our devices, but lets nobody in: join the call afterwards. 409: it is over. */
  answerRing: (id: string) => request<{ leavesCall: boolean }>('POST', `/api/conversations/${id}/ring/answer`),
  declineRing: (id: string) => request<void>('POST', `/api/conversations/${id}/ring/decline`),

  // ---- messages ----
  messages: (conversationId: string, before?: number) =>
    request<MessagePageDto>('GET', `/api/conversations/${conversationId}/messages${before === undefined ? '' : `?before=${before}`}`),
  messageChanges: (conversationId: string, since: number) =>
    request<MessageChangesDto>('GET', `/api/conversations/${conversationId}/changes?since=${since}`),
  sendMessage: (conversationId: string, nonce: string, content: string) =>
    request<MessageDto>('POST', `/api/conversations/${conversationId}/messages`, { nonce, content }),
  editMessage: (conversationId: string, id: string, content: string) =>
    request<MessageDto>('PATCH', `/api/conversations/${conversationId}/messages/${id}`, { content }),
  deleteMessage: (conversationId: string, id: string) =>
    request<void>('DELETE', `/api/conversations/${conversationId}/messages/${id}`),

  // ---- guilds ----
  listGuilds: () => request<GuildDto[]>('GET', '/api/guilds'),
  createGuild: (name: string) => request<GuildDto>('POST', '/api/guilds', { name }),
  renameGuild: (guildId: string, name: string) => request<GuildDto>('PATCH', `/api/guilds/${guildId}`, { name }),
  deleteGuild: (guildId: string) => request<void>('DELETE', `/api/guilds/${guildId}`),
  disableAccount: () => request<void>('POST', '/api/users/@me/disable'),
  deleteAccount: () => request<void>('DELETE', '/api/users/@me'),
  updateProfile: (displayName: string | null) =>
    request<PublicUser>('PATCH', '/api/users/@me', { displayName }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<void>('POST', '/api/auth/change-password', { currentPassword, newPassword }),
  listChannels: (guildId: string) => request<ChannelDto[]>('GET', `/api/guilds/${guildId}/channels`),
  createChannel: (guildId: string, body: { name: string; type: string; parentId?: string | null }) =>
    request<ChannelDto>('POST', `/api/guilds/${guildId}/channels`, body),
  // Channel mutate routes are Discord-style: no guild segment (bible §7.2)
  renameChannel: (channelId: string, name: string) =>
    request<ChannelDto>('PATCH', `/api/channels/${channelId}`, { name }),
  deleteChannel: (channelId: string) =>
    request<void>('DELETE', `/api/channels/${channelId}`),
  listMembers: (guildId: string) => request<MemberDto[]>('GET', `/api/guilds/${guildId}/members`),
  updateMember: (guildId: string, userId: string, body: { nickname?: string | null; role?: string | null; serverMuted?: boolean | null; serverDeafened?: boolean | null }) =>
    request<MemberUpdateResult>('PATCH', `/api/guilds/${guildId}/members/${userId}`, body),
  setRoomMute: (guildId: string, channelId: string, userId: string, muted: boolean) =>
    request<{ muted: boolean; applied: boolean }>(
      'PUT', `/api/guilds/${guildId}/channels/${channelId}/members/${userId}/room-mute`, { muted }),
  disconnectMember: (guildId: string, userId: string) =>
    request<void>('POST', `/api/guilds/${guildId}/members/${userId}/voice/disconnect`),
  /** Answers when the move is over, which can take 10 seconds. */
  moveMember: (guildId: string, userId: string, fromChannelId: string, toChannelId: string) =>
    request<{ outcome: 'moved' | 'left' | 'returned' | 'unknown' }>(
      'POST', `/api/guilds/${guildId}/members/${userId}/voice/move`, { fromChannelId, toChannelId }),
  startLockIn: (channelId: string, userIds: string[]) =>
    request<LockInResult>('POST', `/api/channels/${channelId}/lock-in`, { userIds }),
  inviteToLockIn: (channelId: string, groupId: string, userIds: string[]) =>
    request<LockInResult>('POST', `/api/channels/${channelId}/lock-in/${groupId}/invites`, { userIds }),
  joinLockIn: (channelId: string, groupId: string) =>
    request<void>('POST', `/api/channels/${channelId}/lock-in/${groupId}/join`),
  declineLockIn: (channelId: string, groupId: string) =>
    request<void>('POST', `/api/channels/${channelId}/lock-in/${groupId}/decline`),
  leaveLockIn: (channelId: string, groupId: string) =>
    request<void>('DELETE', `/api/channels/${channelId}/lock-in/${groupId}/me`),
  removeFromLockIn: (channelId: string, groupId: string, userId: string) =>
    request<void>('DELETE', `/api/channels/${channelId}/lock-in/${groupId}/people/${userId}`),
  // Percent-encoded: headers can't carry accents or emoji.
  kickMember: (guildId: string, userId: string, reason: string) =>
    request<void>('DELETE', `/api/guilds/${guildId}/members/${userId}`, undefined, true,
      reason ? { 'X-Audit-Reason': encodeURIComponent(reason) } : undefined),
  /** Newest first, AUDIT_PAGE at a time. */
  auditLog: (guildId: string, before?: string) =>
    request<AuditLogEntryDto[]>('GET', `/api/guilds/${guildId}/audit-log${before ? `?before=${before}` : ''}`),
  leaveGuild: (guildId: string) => request<void>('DELETE', `/api/guilds/${guildId}/members/@me`),

  // ---- invites ----
  createInvite: (guildId: string, body: { maxUses?: number | null; expiresInDays?: number | null } = {}) =>
    request<InviteDto>('POST', `/api/guilds/${guildId}/invites`, body),
  invitePreview: (code: string) => request<InvitePreviewDto>('GET', `/api/invites/${code}`, undefined, false),
  acceptInvite: (code: string) => request<InviteAcceptedDto>('POST', `/api/invites/${code}/accept`, {}),
}
