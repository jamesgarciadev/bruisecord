<script setup lang="ts">
// Opens above your own avatar and name (UserPanel). The check follows what the server confirmed, not the click.
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { Check } from 'lucide-vue-next'

import { presenceClass } from '@/lib/labels'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'

/** `toButton`: put the keyboard back on the button that opened this. */
const emit = defineEmits<{ close: [toButton: boolean] }>()
const auth = useAuthStore()
const guilds = useGuildsStore()

const CHOICES = [
  { status: 'Online', label: 'Online', hint: '' },
  { status: 'DoNotDisturb', label: 'Do Not Disturb', hint: "Calls don't ring. Others see the red dot." },
]

const menu = ref<HTMLElement | null>(null)
const items = (): HTMLElement[] => [...menu.value!.querySelectorAll<HTMLElement>('[role=menuitemradio]')]

function choose(status: string): void {
  if (guilds.lost) return
  emit('close', true)
  void auth.setStatus(status)
}

function onKey(e: KeyboardEvent): void {
  const all = items()
  const at = all.indexOf(document.activeElement as HTMLElement)
  switch (e.key) {
    case 'ArrowDown': all[(at + 1) % all.length]!.focus(); break
    case 'ArrowUp': all[at <= 0 ? all.length - 1 : at - 1]!.focus(); break
    case 'Home': all[0]!.focus(); break
    case 'End': all[all.length - 1]!.focus(); break
    case 'Tab': emit('close', true); return // and on to what comes after the button
    default: return
  }
  e.preventDefault()
}

function onPointer(e: MouseEvent): void {
  // The button closes it itself.
  if (!(e.target as Element).closest?.('[data-status-area]')) emit('close', false)
}
/** Wherever the keyboard is: a click on the edge of the menu takes it away from the choices. */
function onEscape(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close', true)
}
onMounted(() => {
  document.addEventListener('mousedown', onPointer)
  document.addEventListener('keydown', onEscape)
  const all = items()
  ;(all.find((i) => i.getAttribute('aria-checked') === 'true') ?? all[0]!).focus()
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onPointer)
  document.removeEventListener('keydown', onEscape)
})
</script>

<template>
  <div
    ref="menu"
    role="menu"
    aria-label="Your status"
    class="absolute bottom-full left-0 z-50 mb-2 w-64 rounded-lg border border-black/30 bg-floating p-1.5 shadow-xl"
    @keydown="onKey"
  >
    <button
      v-for="c in CHOICES"
      :key="c.status"
      type="button"
      role="menuitemradio"
      tabindex="-1"
      :data-choice="c.status"
      :aria-checked="auth.user?.status === c.status"
      :aria-disabled="guilds.lost"
      class="flex w-full items-start gap-2.5 rounded px-2 py-1.5 text-left text-sm text-body transition-colors hover:bg-hover"
      :class="guilds.lost && 'cursor-not-allowed opacity-60'"
      @click="choose(c.status)"
    >
      <span class="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" :class="presenceClass(c.status)" />
      <span class="min-w-0 flex-1">
        {{ c.label }}
        <span v-if="c.hint" class="block text-xs text-muted">{{ c.hint }}</span>
      </span>
      <Check v-if="auth.user?.status === c.status" :size="14" class="mt-1 shrink-0" aria-hidden="true" />
    </button>
  </div>
</template>
