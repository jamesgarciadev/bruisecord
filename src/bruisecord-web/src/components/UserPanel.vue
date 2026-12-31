<script setup lang="ts">
// Bottom left on every page: who you are, online or in voice, microphone, headphones and settings.
import { computed, ref } from 'vue'
import { HeadphoneOff, Headphones, Mic, MicOff, Settings } from 'lucide-vue-next'

import StatusLine from '@/components/StatusLine.vue'
import StatusMenu from '@/components/StatusMenu.vue'
import VoiceDeviceMenu from '@/components/voice/VoiceDeviceMenu.vue'
import { deafenLabel, micLabel, presenceClass, speakingRing } from '@/lib/labels'
import { initials } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useVoiceStore } from '@/stores/voice'

const emit = defineEmits<{ settings: [] }>()
const auth = useAuthStore()
const guilds = useGuildsStore()
const voice = useVoiceStore()

/** What is true now, not the saved status. */
const myStatus = computed(() =>
  guilds.lost || voice.status === 'reconnecting' ? 'Reconnecting…' : (auth.user?.status ?? 'Offline'))

// Your name and the small arrows open a menu each, one at a time; the gear opens all settings.
type QuickMenu = 'status' | 'input' | 'output'
const quickMenu = ref<QuickMenu | null>(null)
function toggleQuickMenu(kind: QuickMenu): void {
  quickMenu.value = quickMenu.value === kind ? null : kind
}
const statusButton = ref<HTMLButtonElement | null>(null)
function closeStatusMenu(toButton: boolean): void {
  quickMenu.value = null
  if (toButton) statusButton.value?.focus()
}
function openSettings(): void {
  quickMenu.value = null
  emit('settings')
}
</script>

<template>
  <div v-if="auth.user" data-user-panel class="flex min-w-0 flex-1 items-center gap-2">
    <span data-status-area class="relative min-w-0 flex-1">
      <button
        ref="statusButton"
        type="button"
        class="flex w-full min-w-0 items-center gap-2 rounded p-0.5 text-left transition-colors hover:bg-hover"
        title="Change your status"
        aria-haspopup="menu"
        :aria-expanded="quickMenu === 'status'"
        @click="toggleQuickMenu('status')"
      >
        <span class="relative shrink-0">
          <span
            :data-avatar="auth.user.id"
            class="flex h-8 w-8 items-center justify-center rounded-full bg-composer text-xs font-bold"
            :class="speakingRing(voice, auth.user.id)"
          >
            {{ initials(auth.user.displayName ?? auth.user.username) }}
          </span>
          <span
            data-dot
            class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-rail"
            :class="presenceClass(guilds.lost ? 'Offline' : auth.user.status)"
            :title="myStatus"
          />
        </span>
        <span class="min-w-0 flex-1 leading-tight">
          <span class="block truncate text-sm font-medium text-body">
            {{ auth.user.displayName ?? auth.user.username }}
          </span>
          <StatusLine :status="myStatus" :in-voice="!guilds.lost && voice.status === 'connected'" />
        </span>
      </button>
      <StatusMenu v-if="quickMenu === 'status'" @close="closeStatusMenu" />
    </span>
    <!-- Mic + device chevron -->
    <button
      class="rounded p-1 transition-colors hover:bg-hover hover:text-body"
      :class="[voice.micMuted || voice.serverMuted ? 'text-danger' : 'text-muted', voice.serverMuted && 'cursor-not-allowed opacity-60']"
      :title="micLabel(voice)"
      :aria-disabled="voice.serverMuted"
      @click="voice.toggleMic()"
    >
      <MicOff v-if="voice.micMuted || voice.serverMuted" :size="17" />
      <Mic v-else :size="17" :class="voice.micStarting && 'animate-pulse opacity-40'" />
    </button>
    <!-- Input quick menu: device / profile / volume / level (Discord-style popover). -->
    <VoiceDeviceMenu
      kind="input"
      :open="quickMenu === 'input'"
      @toggle="toggleQuickMenu('input')"
      @close="quickMenu = null"
      @open-settings="openSettings()"
    />
    <!-- Headphones + device chevron. Deafen is live (PR-3, bible §6.4): it silences
         remote audio and auto-mutes the mic; undeafen leaves the mic muted. -->
    <button
      class="rounded p-1 transition-colors hover:bg-hover hover:text-body"
      :class="[voice.deafened || voice.serverDeafened ? 'text-danger' : 'text-muted', voice.serverDeafened && 'cursor-not-allowed opacity-60']"
      :title="deafenLabel(voice)"
      :aria-disabled="voice.serverDeafened"
      @click="voice.toggleDeafen()"
    >
      <HeadphoneOff v-if="voice.deafened || voice.serverDeafened" :size="17" />
      <Headphones v-else :size="17" />
    </button>
    <!-- Output quick menu: device / volume (Discord-style popover). -->
    <VoiceDeviceMenu
      kind="output"
      :open="quickMenu === 'output'"
      @toggle="toggleQuickMenu('output')"
      @close="quickMenu = null"
      @open-settings="openSettings()"
    />
    <!-- Settings gear (bottom, like the sample) — opens the full settings overlay -->
    <button
      class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-body"
      title="User settings"
      @click="emit('settings')"
    >
      <Settings :size="17" />
    </button>
  </div>
  <span v-else class="text-sm text-muted">Not signed in</span>
</template>
