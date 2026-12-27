<script setup lang="ts">
// Right-click menu on a person (docs/moderation-design.md, slice B). Offers only what the server
// would allow. Results arrive as gateway events, so nothing is changed locally here.
import { computed } from 'vue'
import { Check, HeadphoneOff, MicOff, PhoneOff, UserX } from 'lucide-vue-next'

import { api, type MemberDto } from '@/lib/api'
import { canActOn, grantableRoles } from '@/lib/permissions'
import { useNoticesStore } from '@/stores/notices'

const props = defineProps<{
  me: MemberDto
  member: MemberDto
  /** In a voice channel of this server. */
  inVoice: boolean
  x: number
  y: number
}>()
const emit = defineEmits<{ close: []; kick: [] }>()
const notices = useNoticesStore()

const canModerate = computed(() => canActOn(props.me, props.member, 'Moderator'))
const canAdminister = computed(() => canActOn(props.me, props.member, 'Admin'))

// Keep the menu on screen.
const place = computed(() => ({
  left: `${Math.max(8, Math.min(props.x, window.innerWidth - 232))}px`,
  top: `${Math.max(8, Math.min(props.y, window.innerHeight - 330))}px`,
}))

async function run(action: () => Promise<unknown>): Promise<void> {
  emit('close')
  try {
    await action()
  } catch (e) {
    notices.show(e instanceof Error ? e.message : "That didn't work. Please try again.")
  }
}

function update(change: { serverMuted?: boolean; serverDeafened?: boolean; role?: string }): void {
  void run(async () => {
    const { applied } = await api.updateMember(props.member.guildId, props.member.userId, change)
    if (!applied)
      notices.show("Saved, but the voice server can't be reached, so it isn't in effect yet. It will be retried.")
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
      class="fixed z-50 w-56 rounded-lg bg-floating p-1.5 text-body shadow-xl"
      role="menu"
      :aria-label="`Actions for ${member.nickname || member.displayName || member.username}`"
      :style="place"
      @keydown.esc="emit('close')"
    >
      <p class="truncate px-2 py-1 text-xs font-semibold text-muted">
        {{ member.nickname || member.displayName || member.username }}
      </p>
      <template v-if="canModerate">
        <button
          role="menuitemcheckbox"
          :aria-checked="member.serverMuted"
          :class="row"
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
          v-if="inVoice"
          role="menuitem"
          :class="row"
          title="They can join again straight away"
          @click="run(() => api.disconnectMember(member.guildId, member.userId))"
        >
          <PhoneOff :size="16" class="shrink-0" /> Disconnect
        </button>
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
