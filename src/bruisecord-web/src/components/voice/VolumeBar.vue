<script setup lang="ts">
// One volume control: mute icon, number, slider. Used per person and for the two Lock In groups.
import { Volume2, VolumeX } from 'lucide-vue-next'

defineProps<{
  /** Who or what it controls, e.g. "Mute <label>". */
  label: string
  /** 0..1; kept while muted. */
  level: number
  muted: boolean
}>()
const emit = defineEmits<{ level: [level: number]; toggleMute: [] }>()

const onInput = (e: Event): void => emit('level', Number((e.target as HTMLInputElement).value) / 100)
</script>

<template>
  <div class="flex items-center gap-2">
    <button
      type="button"
      class="shrink-0 rounded p-1 transition-colors hover:bg-hover"
      :class="muted ? 'text-danger' : 'text-header'"
      :title="`${muted ? 'Unmute' : 'Mute'} ${label}`"
      :aria-label="`${muted ? 'Unmute' : 'Mute'} ${label}`"
      @click="emit('toggleMute')"
    >
      <VolumeX v-if="muted" :size="17" />
      <Volume2 v-else :size="17" />
    </button>
    <output class="w-7 shrink-0 text-right text-xs tabular-nums" :class="muted ? 'text-muted' : 'text-body'">{{
      Math.round(level * 100)
    }}</output>
    <input
      type="range"
      min="0"
      max="100"
      step="1"
      class="min-w-0 flex-1 accent-brand"
      :class="muted && 'opacity-50'"
      :value="Math.round(level * 100)"
      :aria-label="`Volume for ${label}`"
      @input="onInput"
    />
  </div>
</template>
