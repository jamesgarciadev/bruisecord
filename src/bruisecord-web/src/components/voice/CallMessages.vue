<script setup lang="ts">
// What is wrong with the sound of the call you are in: your microphone, or a browser that plays nothing.
import { useVoiceStore } from '@/stores/voice'

const voice = useVoiceStore()
</script>

<template>
  <p v-if="voice.warnMsg" class="mt-3 text-sm text-status-idle">{{ voice.warnMsg }}</p>
  <div
    v-if="voice.soundLocked"
    class="mt-3 flex items-center justify-between gap-2 rounded-lg bg-floating px-3 py-2 text-sm"
  >
    <span>🔇 Your browser blocked Mist from playing sound.</span>
    <button
      class="shrink-0 rounded bg-brand px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
      @click="voice.enableSound()"
    >
      Tap to enable sound
    </button>
  </div>
</template>
