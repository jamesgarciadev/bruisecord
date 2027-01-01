// Guild workspace state (bible §7). Hydrated from the gateway `ready` payload,
// then kept live by §8.2 events. This store is the single source of truth for
// the guild rail, channel sidebar, member list, and presence dots.

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import {
  api,
  type ChannelDto,
  type GuildDto,
  type LockInGroupDto,
  type MemberDto,
  type MessageDto,
  type PresenceDto,
  type ReadyDto,
  type VoiceStateDto,
} from '@/lib/api'
import { connectGateway, onGatewayEvent, type GatewayEvents } from '@/lib/gateway'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useMessagesStore } from '@/stores/messages'
import { useNoticesStore } from '@/stores/notices'
import { useRingsStore } from '@/stores/rings'

export interface GuildWorkspace {
  guild: GuildDto
  channels: ChannelDto[]
  members: MemberDto[]
  membersLoaded: boolean
}

export const useGuildsStore = defineStore('guilds', () => {
  const rings = useRingsStore()
  const guilds = ref<GuildDto[]>([])
  const channels = ref<ChannelDto[]>([])
  const members = ref<Record<string, MemberDto[]>>({})
  const membersLoaded = ref<Record<string, boolean>>({})
  const presence = ref<Record<string, PresenceDto>>({})
  const voiceStates = ref<Record<string, VoiceStateDto>>({}) // keyed by userId (§5.8)
  /** Why the server last ended our call (§8.2 voice.disconnected); the voice store explains it. */
  const voiceDisconnected = ref<GatewayEvents['voice.disconnected'] | null>(null)
  /** Someone declined our call; the voice store says so, if that call is in this window. */
  const callDeclined = ref<GatewayEvents['call.declined'] | null>(null)
  /** A moderator is moving us (§8.2 voice.moved); the voice store follows it. */
  const voiceMoved = ref<GatewayEvents['voice.moved'] | null>(null)
  /** Shared Lock In groups by channel; stores/lockInGroup.ts follows them. */
  const lockIns = ref<Record<string, LockInGroupDto[]>>({})
  /** Someone just picked us for a Lock In (§8.2 lockin.invited). */
  const lockInInvited = ref<GatewayEvents['lockin.invited'] | null>(null)
  const activeGuildId = ref<string | null>(null)
  const connected = ref(false)
  /** The connection to the server dropped and isn't back yet (lib/access.ts). */
  const lost = ref(false)
  /** The server list of this connection has arrived. */
  const loaded = ref(false)

  /** Goes up when people or servers came or went, so our friends may have changed (stores/friends.ts). */
  const peopleVersion = ref(0)

  let unsubscribe: (() => void) | null = null
  let connection: unknown

  // ---- derived -------------------------------------------------------------

  const workspace = computed<GuildWorkspace | null>(() => {
    if (!activeGuildId.value) return null
    const guild = guilds.value.find((g) => g.id === activeGuildId.value)
    if (!guild) return null
    return {
      guild,
      channels: channelsByGuild(guild.id),
      members: membersWithPresence(guild.id),
      membersLoaded: membersLoaded.value[guild.id] ?? false,
    }
  })

  function channelsByGuild(guildId: string): ChannelDto[] {
    return channels.value
      .filter((c) => c.guildId === guildId)
      .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
  }

  /** Channel tree: categories with their children, then orphans. */
  function channelTree(guildId: string) {
    const list = channelsByGuild(guildId)
    const categories = list.filter((c) => c.type === 'category')
    const children = list.filter((c) => c.type !== 'category')
    const groups = categories.map((cat) => ({
      category: cat,
      channels: children.filter((c) => c.parentId === cat.id),
    }))
    const orphaned = children.filter((c) => !c.parentId || !categories.some((cat) => cat.id === c.parentId))
    return { groups, orphaned }
  }

  function membersWithPresence(guildId: string): MemberDto[] {
    return (members.value[guildId] ?? []).map((m) => {
      const p = presence.value[m.userId]
      return p ? { ...m, presence: p.presence } : m
    })
  }

  function memberCount(guildId: string): number {
    return (members.value[guildId] ?? []).length
  }

  /** §5.8: voice states for a channel — sidebar participant rows for EVERY voice channel,
   *  not just the one the user is connected to. */
  function voiceStatesForChannel(channelId: string): VoiceStateDto[] {
    return Object.values(voiceStates.value).filter((v) => v.channelId === channelId)
  }

  /** In a voice channel of this guild. Calls elsewhere are nobody's business here. */
  function isInVoice(userId: string, guildId: string): boolean {
    const id = voiceStates.value[userId]?.channelId
    return !!id && channels.value.some((c) => c.id === id && c.guildId === guildId)
  }

  /** Display name for a voice-state row; 'Unknown member' when the guild's members aren't
   *  loaded yet (never a GUID — same rule as voice.ts D1). */
  function voiceStateName(userId: string, guildId: string): string {
    const m = (members.value[guildId] ?? []).find((x) => x.userId === userId)
    return m ? displayName(m) : 'Unknown member'
  }

  // ---- hydration -------------------------------------------------------------

  function hydrate(ready: ReadyDto): void {
    lost.value = false // comes with every connection, also after a drop
    useMessagesStore().connected()
    void useConversationsStore().load()
    peopleVersion.value++
    guilds.value = ready.guilds
    loaded.value = true
    channels.value = ready.channels
    presence.value = Object.fromEntries(ready.presences.map((p) => [p.userId, p]))
    voiceStates.value = Object.fromEntries(ready.voiceStates.map((v) => [v.userId, v]))
    lockIns.value = Object.fromEntries((ready.lockIns ?? []).map((l) => [l.channelId, l.groups]))
    rings.add(ready.rings ?? [])
    // members are lazy-loaded per guild via REST (ready only carries their presence)
  }

  function setLockIns(channelId: string, groups: LockInGroupDto[]): void {
    if (groups.length) lockIns.value[channelId] = groups
    else delete lockIns.value[channelId]
  }

  function upsertChannel(channel: ChannelDto): void {
    const idx = channels.value.findIndex((c) => c.id === channel.id)
    if (idx >= 0) channels.value[idx] = channel
    else channels.value.push(channel)
  }

  /** We are no longer in this guild, or it no longer exists. */
  function dropGuild(id: string): void {
    peopleVersion.value++
    guilds.value = guilds.value.filter((g) => g.id !== id)
    channels.value = channels.value.filter((c) => c.guildId !== id)
    delete members.value[id]
    delete membersLoaded.value[id]
    if (activeGuildId.value === id) activeGuildId.value = guilds.value[0]?.id ?? null
  }

  function upsertMember(member: MemberDto): void {
    peopleVersion.value++
    const list = members.value[member.guildId]
    if (!list) return // not loaded yet; loading it will include them
    const idx = list.findIndex((m) => m.userId === member.userId)
    if (idx >= 0) list[idx] = member
    else list.push(member)
  }

  function removeMember(guildId: string, userId: string): void {
    peopleVersion.value++
    const list = members.value[guildId]
    if (list) members.value[guildId] = list.filter((m) => m.userId !== userId)
  }

  // ---- gateway wiring ----------------------------------------------------------

  async function start(): Promise<void> {
    const current = await connectGateway()
    if (current !== connection) {
      stop() // our listeners were on the old one
      loaded.value = false // maybe another account
    }
    connection = current
    if (connected.value) return
    connected.value = true
    const offs: Array<() => void> = []
    const on = <K extends keyof GatewayEvents>(
      event: K,
      handler: (payload: GatewayEvents[K]) => void,
    ) => offs.push(onGatewayEvent(event, handler))

    on('ready', (ready) => hydrate(ready))
    on('guild.created', (g) => {
      if (!guilds.value.some((x) => x.id === g.id)) guilds.value.push(g)
    })
    // §8.2 guild.joined — personal event after accepting an invite: adds the guild
    // and seeds its channels so the sidebar hydrates without a page refresh.
    on('guild.joined', ({ guild, channels }) => {
      if (!guilds.value.some((x) => x.id === guild.id)) guilds.value.push(guild)
      channels.forEach(upsertChannel)
      peopleVersion.value++
    })
    on('guild.updated', (g) => {
      const idx = guilds.value.findIndex((x) => x.id === g.id)
      if (idx >= 0) guilds.value[idx] = g
    })
    on('guild.deleted', ({ id }) => dropGuild(id))
    on('channel.created', upsertChannel)
    on('channel.updated', upsertChannel)
    on('channel.deleted', ({ id, guildId }) => {
      channels.value = channels.value.filter((c) => !(c.id === id && c.guildId === guildId))
    })
    const messages = useMessagesStore()
    const conversations = useConversationsStore()
    const inChannel = (id: string): boolean => channels.value.some((c) => c.conversationId === id)
    const heard = (m: MessageDto): void => {
      messages.notice(m)
      if (!inChannel(m.conversationId)) conversations.heard(m)
    }
    on('message.created', heard)
    on('message.updated', heard)
    on('message.deleted', heard)
    on('conversation.updated', conversations.updated)
    on('conversation.removed', ({ conversationId: id, rev }) => {
      conversations.removed(id, rev)
      if (conversations.find(id)) return // an old notice: we are in it again
      // From now on nobody tells us who leaves its call.
      for (const v of voiceStatesForChannel(id)) delete voiceStates.value[v.userId]
    })
    on('conversation.reset', ({ conversationId: id }) => {
      messages.reset(id)
      if (!inChannel(id)) void conversations.load() // its newest message may be gone
    })
    on('guild.member.added', (m) => {
      // We may still have what they were when they left the last server we shared.
      presence.value[m.userId] = { userId: m.userId, presence: m.presence, customStatusText: null }
      upsertMember(m)
    })
    on('guild.member.updated', upsertMember)
    on('guild.member.removed', (m) => {
      if (m.userId !== useAuthStore().user?.id) return removeMember(m.guildId, m.userId)
      const name = guilds.value.find((g) => g.id === m.guildId)?.name
      dropGuild(m.guildId)
      if (name) useNoticesStore().show(`You're no longer a member of ${name}.`)
    })
    on('call.ringing', rings.ringing)
    on('call.ring.ended', ({ ringId }) => rings.end(ringId))
    on('call.declined', (e) => {
      callDeclined.value = e
    })
    on('voice.moved', (e) => {
      voiceMoved.value = e
    })
    on('voice.disconnected', (e) => {
      voiceDisconnected.value = e
    })
    on('lockin.updated', (e) => setLockIns(e.channelId, e.groups))
    on('lockin.invited', (e) => {
      lockInInvited.value = e
    })
    on('presence.updated', (p) => {
      presence.value[p.userId] = { userId: p.userId, presence: p.presence, customStatusText: p.customStatusText }
    })
    on('user.status.updated', ({ status }) => useAuthStore().statusUpdated(status))
    // §8.2 voice.state.updated — channelId null = user left voice (§6.3).
    on('voice.state.updated', (v) => {
      if (v.channelId === null) delete voiceStates.value[v.userId]
      else voiceStates.value[v.userId] = v
    })

    unsubscribe = () => offs.forEach((off) => off())
  }

  function stop(): void {
    unsubscribe?.()
    unsubscribe = null
    connected.value = false
    lost.value = false
  }

  // ---- actions ------------------------------------------------------------------

  async function selectGuild(guildId: string): Promise<void> {
    activeGuildId.value = guildId
    if (!(membersLoaded.value[guildId] ?? false)) {
      try {
        const list = await api.listMembers(guildId)
        members.value[guildId] = list
        membersLoaded.value[guildId] = true
      } catch {
        /* permission/network — sidebar just stays empty */
      }
    }
  }

  async function createGuild(name: string): Promise<GuildDto> {
    const guild = await api.createGuild(name)
    if (!guilds.value.some((g) => g.id === guild.id)) guilds.value.push(guild)
    return guild
  }

  async function createChannel(guildId: string, body: { name: string; type: string; parentId?: string | null }): Promise<ChannelDto> {
    // optimistic UI would go here; for Phase 1 the channel.created event does the job
    return api.createChannel(guildId, body)
  }

  function displayName(member: MemberDto): string {
    return member.nickname || member.displayName || member.username
  }

  return {
    guilds,
    channels,
    presence,
    voiceStates,
    voiceDisconnected,
    callDeclined,
    voiceMoved,
    lockIns,
    lockInInvited,
    setLockIns,
    activeGuildId,
    connected,
    lost,
    peopleVersion,
    workspace,
    channelTree,
    channelsByGuild,
    membersWithPresence,
    memberCount,
    voiceStatesForChannel,
    isInVoice,
    voiceStateName,
    hydrate,
    loaded,
    start,
    stop,
    selectGuild,
    createGuild,
    createChannel,
    displayName,
  }
})
