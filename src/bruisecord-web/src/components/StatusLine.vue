<script setup lang="ts">
// The small line under a name: "Online", or a green speaker with "In voice".
import { Volume2 } from 'lucide-vue-next'

defineProps<{ status: string; inVoice: boolean }>()

const label = (status: string): string => (status === 'DoNotDisturb' ? 'Do Not Disturb' : status)
</script>

<template>
  <span data-status class="flex items-center gap-1 text-xs text-muted">
    <Volume2 v-if="inVoice" :size="13" class="shrink-0 text-status-online" aria-hidden="true" />
    <span class="truncate">{{ inVoice ? 'In voice' : label(status) }}</span>
  </span>
</template>
