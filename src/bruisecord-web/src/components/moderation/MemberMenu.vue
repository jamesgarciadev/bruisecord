<script setup lang="ts">
// Right-click menu on a person (docs/moderation-design.md, slice B). Offers only what the server
// would allow. Results arrive as gateway events, so nothing is changed locally here.
import { computed, onMounted, ref } from 'vue'
import { ArrowRight, Check, HeadphoneOff, MicOff, PhoneOff, UserX } from 'lucide-vue-next'

import { api, type MemberDto } from '@/lib/api'
import { canActOn, grantableRoles } from '@/lib/permissions'
import { useNoticesStore } from '@/stores/notices'

const props = defineProps<{
  me: MemberDto
  member: MemberDto
  /** The voice channel of this server they are in; what Disconnect and Move are about. */
  channelId: string | null
  /** Room Mute is set for them in that channel. */
  roomMuted: boolean
  voiceChannels: Array<{ id: string; name: string }>
  x: number
  y: number
}>()
const emit = defineEmits<{ close: []; kick: [] }>()
const notices = useNoticesStore()

const canModerate = computed(() => canActOn(props.me, props.member, 'Moderator'))
const canAdminister = computed(() => canActOn(props.me, props.member, 'Admin'))

// Keep the menu on screen.
const menu = ref<HTMLElement | null>(null)
const height = ref(0)
onMounted(() => (height.value = menu.value?.offsetHeight ?? 0))
const place = computed(() => ({
  left: `${Math.max(8, Math.min(props.x, window.innerWidth - 232))}px`,
  top: `${Math.max(8, Math.min(props.y, window.innerHeight - height.value - 8))}px`,
}))

const name = computed(() => props.member.nickname || props.member.displayName || props.member.username)
const channelName = (id: string | null): string =>
  props.voiceChannels.find((c) => c.id === id)?.name ?? 'their channel'
const otherChannels = computed(() => props.voiceChannels.filter((c) => c.id !== props.channelId))

async function run(action: () => Promise<unknown>): Promise<void> {
  emit('close')
  try {
    await action()
  } catch (e) {
    notices.show(e instanceof Error ? e.message : "That didn't work. Please try again.")
  }
}

function update(change: { serverMuted?: boolean; serverDeafened?: boolean; role?: string }): void {
  save(() => api.updateMember(props.member.guildId, props.member.userId, change))
}

function save(request: () => Promise<{ applied: boolean }>): void {
  void run(async () => {
    const { applied } = await request()
    if (!applied)
      notices.show("Saved, but the voice server can't be reached, so it isn't in effect yet. It will be retried.")
  })
}

function toggleRoomMute(channelId: string): void {
  save(() => api.setRoomMute(props.member.guildId, channelId, props.member.userId, !props.roomMuted))
}

function move(toId: string): void {
  const fromId = props.channelId
  if (!fromId) return
  const [who, from, to] = [name.value, channelName(fromId), channelName(toId)]
  void run(async () => {
    notices.show(`Moving ${who} to ${to}…`)
    const { outcome } = await api.moveMember(props.member.guildId, props.member.userId, fromId, toId)
    notices.show(
      {
        moved: `Moved ${who} to ${to}.`,
        left: `${who} left ${from} but didn't arrive in ${to}.`,
        returned: `${who} left and came back to ${from}, so they stay there.`,
        unknown: `The voice server can't be reached, so it isn't clear whether ${who} was moved.`,
      }[outcome],
    )
  })
}

function setRole(role: string): void {
  if (role === props.member.role) emit('close')
  else update({ role })
}

const row = 'flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left text-sm transition-colors hover:bg-hover'
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-40" @click="emit('close')" @contextmenu.prevent="emit('close')" />
    <div
      ref="menu"
      class="fixed z-50 max-h-[calc(100vh-1rem)] w-56 overflow-y-auto rounded-lg bg-floating p-1.5 text-body shadow-xl"
      role="menu"
      :aria-label="`Actions for ${name}`"
      :style="place"
      @keydown.esc="emit('close')"
    >
      <p class="truncate px-2 py-1 text-xs font-semibold text-muted">
        {{ name }}
      </p>
      <template v-if="canModerate">
        <button
          v-if="channelId"
          role="menuitemcheckbox"
          :aria-checked="roomMuted"
          :class="row"
          :title="`Only in ${channelName(channelId)}`"
          @click="channelId && toggleRoomMute(channelId)"
        >
          <MicOff :size="16" class="shrink-0" /> Room Mute
          <Check v-if="roomMuted" :size="14" class="ml-auto shrink-0" />
        </button>
        <button
          role="menuitemcheckbox"
          :aria-checked="member.serverMuted"
          :class="row"
          title="In every voice channel of this server"
          @click="update({ serverMuted: !member.serverMuted })"
        >
          <MicOff :size="16" class="shrink-0" /> Server Mute
          <Check v-if="member.serverMuted" :size="14" class="ml-auto shrink-0" />
        </button>
        <button
          role="menuitemcheckbox"
          :aria-checked="member.serverDeafened"
          :class="row"
          @click="update({ serverDeafened: !member.serverDeafened })"
        >
          <HeadphoneOff :size="16" class="shrink-0" /> Server Deafen
          <Check v-if="member.serverDeafened" :size="14" class="ml-auto shrink-0" />
        </button>
        <button
          v-if="channelId"
          role="menuitem"
          :class="row"
          title="They can join again straight away"
          @click="run(() => api.disconnectMember(member.guildId, member.userId))"
        >
          <PhoneOff :size="16" class="shrink-0" /> Disconnect
        </button>
        <template v-if="channelId && otherChannels.length">
          <div class="my-1 h-px bg-black/20" />
          <p class="px-2 py-1 text-xs font-semibold text-muted">Move to</p>
          <button v-for="c in otherChannels" :key="c.id" role="menuitem" :class="row" @click="move(c.id)">
            <ArrowRight :size="16" class="shrink-0" /> <span class="truncate">{{ c.name }}</span>
          </button>
        </template>
      </template>
      <template v-if="canAdminister">
        <div class="my-1 h-px bg-black/20" />
        <p class="px-2 py-1 text-xs font-semibold text-muted">Role</p>
        <button
          v-for="r in grantableRoles(me)"
          :key="r"
          role="menuitemradio"
          :aria-checked="r === member.role"
          :class="row"
          @click="setRole(r)"
        >
          {{ r }}
          <Check v-if="r === member.role" :size="14" class="ml-auto shrink-0" />
        </button>
        <div class="my-1 h-px bg-black/20" />
        <button role="menuitem" :class="[row, 'text-danger']" @click="emit('kick'), emit('close')">
          <UserX :size="16" class="shrink-0" /> Kick from Server
        </button>
      </template>
    </div>
  </Teleport>
</template>
