<script setup lang="ts">
// Above your own panel on every page: the call you are in, and the button that ends it (bible §6.3).
import { computed, onUnmounted, ref, watch } from 'vue'
import { PhoneOff, X } from 'lucide-vue-next'

import { titleOf } from '@/lib/conversations'
import { callStatus } from '@/lib/labels'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useVoiceStore } from '@/stores/voice'

const auth = useAuthStore()
const conversations = useConversationsStore()
const guilds = useGuildsStore()
const lockIn = useLockInStore()
const shared = useLockInGroupStore()
const voice = useVoiceStore()

// From the call's own channel, not the open page, so it stays right in another server.
const channel = computed(() => guilds.channels.find((c) => c.id === voice.channelId))
const guildName = computed(() => guilds.guilds.find((g) => g.id === channel.value?.guildId)?.name ?? '')
const place = computed(() => {
  if (channel.value) return `${channel.value.name} — ${guildName.value}`
  const talk = voice.channelId ? conversations.find(voice.channelId) : null
  return talk ? titleOf(talk, auth.user?.id) : ''
})

/** "Left X" for a few seconds. */
const justLeft = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined
watch(
  () => voice.lastLeft,
  (info) => {
    if (!info) return
    justLeft.value = true
    clearTimeout(timer)
    timer = setTimeout(() => (justLeft.value = false), 2800)
  },
)
onUnmounted(() => clearTimeout(timer))
</script>

<template>
  <div
    v-if="voice.inRoom || voice.status === 'error'"
    data-call-panel
    class="border-t border-black/20 bg-rail px-2 py-1.5 text-xs"
  >
    <div class="flex items-center gap-1.5">
      <span
        class="h-2 w-2 shrink-0 rounded-full"
        :class="callStatus(voice).dot"
      />
      <span class="min-w-0 flex-1 leading-tight">
        <span class="block truncate font-semibold text-header">{{ callStatus(voice).text }}</span>
        <span v-if="place" data-call-place class="block truncate text-muted">{{ place }}</span>
      </span>
      <!-- Shows that Lock In is on; one click ends it. -->
      <button
        v-if="lockIn.on"
        type="button"
        class="inline-flex shrink-0 items-center gap-1 rounded bg-brand px-1.5 py-1 font-semibold text-white hover:opacity-90"
        title="End Lock In"
        @click="shared.end()"
      >
        Lock In <X :size="12" />
      </button>
      <button
        class="shrink-0 rounded p-1 text-muted transition-colors hover:bg-hover hover:text-danger"
        title="Disconnect from voice"
        @click="voice.leave()"
      >
        <PhoneOff :size="15" />
      </button>
    </div>
    <p v-if="voice.errorMsg" class="mt-1 break-words text-danger">{{ voice.errorMsg }}</p>
  </div>
  <div
    v-else-if="voice.lastLeft && justLeft"
    class="flex items-center gap-2 border-t border-black/20 bg-rail px-2 py-1.5 text-xs text-muted"
  >
    <!-- Pairs with the leave chime (voice store); hides itself after a few seconds. -->
    <PhoneOff :size="13" class="shrink-0" />
    <span class="min-w-0 truncate">
      Left {{ voice.lastLeft.channelName }}<template v-if="voice.lastLeft.guildName"> — {{ voice.lastLeft.guildName }}</template>
    </span>
  </div>
</template>
