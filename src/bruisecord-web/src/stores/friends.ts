import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { api, type FriendDto } from '@/lib/api'
import { useConversationsStore } from '@/stores/conversations'
import { useGuildsStore } from '@/stores/guilds'

export interface Friend {
  id: string
  name: string
  username: string
  presence: string
  /** The voice channel they are in, if it is in a server we are both in. */
  room: Room | null
  /** In such a channel, or in the call of a conversation that we are both in. */
  inVoice: boolean
}
interface Room { channelId: string; channelName: string; guildId: string; guildName: string }

/** Everyone who shares a server with us (docs/messages-design.md, section 1). */
export const useFriendsStore = defineStore('friends', () => {
  const conversations = useConversationsStore()
  const guilds = useGuildsStore()
  const list = ref<FriendDto[]>([])
  const loaded = ref(false)
  const failed = ref(false)
  let latest = 0

  async function load(): Promise<void> {
    const mine = ++latest
    try {
      const answer = await api.friends()
      if (mine !== latest) return // a newer question, or another account by now
      list.value = answer
      loaded.value = true
      failed.value = false
    } catch {
      if (mine === latest) failed.value = true
    }
  }

  /** Signed out: the next account must not see these. */
  function clear(): void {
    latest++
    list.value = []
    loaded.value = false
    failed.value = false
  }

  function roomOf(userId: string): Room | null {
    const id = guilds.voiceStates[userId]?.channelId
    const channel = id ? guilds.channels.find((c) => c.id === id) : undefined
    const guild = channel && guilds.guilds.find((g) => g.id === channel.guildId)
    return channel && guild ? { channelId: channel.id, channelName: channel.name, guildId: guild.id, guildName: guild.name } : null
  }

  function inSharedCall(userId: string): boolean {
    const id = guilds.voiceStates[userId]?.channelId
    return !!id && !!conversations.find(id)?.people.some((p) => p.id === userId)
  }

  const friends = computed<Friend[]>(() =>
    list.value
      .map((f) => {
        const presence = guilds.presence[f.id]?.presence ?? f.presence
        // Invisible people look offline, so don't give them away here.
        const hidden = presence === 'Offline'
        const room = hidden ? null : roomOf(f.id)
        const inVoice = !hidden && (room !== null || inSharedCall(f.id))
        return { id: f.id, name: f.displayName || f.username, username: f.username, presence, room, inVoice }
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  )

  /** Voice channels with friends in them. */
  const activeNow = computed(() => {
    const rooms = new Map<string, Room & { people: Friend[] }>()
    for (const f of friends.value) {
      if (!f.room) continue
      const room = rooms.get(f.room.channelId) ?? { ...f.room, people: [] }
      room.people.push(f)
      rooms.set(room.channelId, room)
    }
    return [...rooms.values()].sort((a, b) => a.guildName.localeCompare(b.guildName) || a.channelName.localeCompare(b.channelName))
  })

  return { friends, activeNow, loaded, failed, load, clear }
})
