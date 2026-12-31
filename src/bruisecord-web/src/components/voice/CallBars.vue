<script setup lang="ts">
// At the bottom of every page: Lock In invitations and volumes, and on a phone the call controls.
import { HeadphoneOff, Headphones, Mic, MicOff, PhoneOff, X } from 'lucide-vue-next'

import LockInBars from '@/components/voice/LockInBars.vue'
import LockInInvite from '@/components/voice/LockInInvite.vue'
import { callStatus, deafenLabel, micLabel } from '@/lib/labels'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useVoiceStore } from '@/stores/voice'

const lockIn = useLockInStore()
const shared = useLockInGroupStore()
const voice = useVoiceStore()
</script>

<template>
  <LockInInvite />
  <LockInBars :participants="voice.participants" />

  <!-- Mobile voice bar (bible §7.4): the sidebar voice panel lives inside the nav
       drawer, so the live controls move to a bottom bar below 768px. Mirrors
       CallPanel: status dot, mic, deafen, disconnect. -->
  <div
    v-if="voice.inRoom || voice.status === 'error'"
    data-call-bar
    class="flex shrink-0 items-center gap-1 border-t border-black/20 bg-rail px-2 py-1.5 md:hidden"
  >
    <span
      class="h-2 w-2 shrink-0 rounded-full"
      :class="callStatus(voice).dot"
    />
    <span class="min-w-0 flex-1 truncate text-xs font-semibold text-header">
      {{ callStatus(voice).text }}
    </span>
    <!-- Shows that Lock In is on; one click ends it. -->
    <button
      v-if="lockIn.on"
      type="button"
      class="inline-flex shrink-0 items-center gap-1 rounded bg-brand px-2 py-1.5 text-xs font-semibold text-white"
      title="End Lock In"
      @click="shared.end()"
    >
      Lock In <X :size="12" />
    </button>
    <button
      type="button"
      class="rounded p-1.5 transition-colors hover:bg-hover hover:text-body"
      :class="[voice.micMuted || voice.serverMuted ? 'text-danger' : 'text-muted', voice.serverMuted && 'cursor-not-allowed opacity-60']"
      :title="micLabel(voice)"
      :aria-disabled="voice.serverMuted"
      :aria-label="micLabel(voice)"
      @click="voice.toggleMic()"
    >
      <MicOff v-if="voice.micMuted || voice.serverMuted" :size="17" />
      <Mic v-else :size="17" :class="voice.micStarting && 'animate-pulse opacity-40'" />
    </button>
    <button
      type="button"
      class="rounded p-1.5 transition-colors hover:bg-hover hover:text-body"
      :class="[voice.deafened || voice.serverDeafened ? 'text-danger' : 'text-muted', voice.serverDeafened && 'cursor-not-allowed opacity-60']"
      :title="deafenLabel(voice)"
      :aria-disabled="voice.serverDeafened"
      :aria-label="deafenLabel(voice)"
      @click="voice.toggleDeafen()"
    >
      <HeadphoneOff v-if="voice.deafened || voice.serverDeafened" :size="17" />
      <Headphones v-else :size="17" />
    </button>
    <button
      type="button"
      class="shrink-0 rounded p-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
      title="Disconnect from voice"
      aria-label="Disconnect from voice"
      @click="voice.leave()"
    >
      <PhoneOff :size="17" />
    </button>
  </div>
</template>
