<script setup lang="ts">
// Beside someone who has joined a Shared Lock In: they may not hear the rest of the room.
import { Lock } from 'lucide-vue-next'

defineProps<{ number: number }>()
</script>

<template>
  <span
    v-if="number"
    role="img"
    class="inline-flex shrink-0 items-center gap-0.5 text-[10px] font-semibold text-muted"
    :aria-label="`Lock In ${number}`"
    :title="`In Lock In ${number}. They may not hear people outside it.`"
  >
    <Lock :size="10" />{{ number }}
  </span>
</template>
