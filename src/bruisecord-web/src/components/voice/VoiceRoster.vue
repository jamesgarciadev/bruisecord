<script setup lang="ts">
// Who is in the voice channel, each with their own volume, and where Lock In is set up.
import { computed, ref } from 'vue'
import { Lock, LockOpen, MicOff } from 'lucide-vue-next'

import VolumeBar from '@/components/voice/VolumeBar.vue'
import { initials, type ParticipantView } from '@/lib/participants'
import { useAudioStore } from '@/stores/audio'
import { useLockInStore } from '@/stores/lockIn'

const props = defineProps<{ participants: ParticipantView[] }>()
const emit = defineEmits<{ menu: [userId: string, e: MouseEvent] }>()

const audio = useAudioStore()
const lockIn = useLockInStore()

const others = computed(() => props.participants.filter((p) => !p.isYou))

/** Being ticked before Lock In starts; null when not choosing. */
const ticked = ref<string[] | null>(null)
const tickedHere = computed(() =>
  others.value.map((p) => p.identity).filter((id) => ticked.value?.includes(id)),
)
function choose(): void {
  ticked.value = [...lockIn.picks]
}
function start(): void {
  lockIn.start(tickedHere.value)
  ticked.value = null
}

const lists = computed(() => {
  if (!lockIn.on) return [{ label: 'In this channel', heading: false, people: props.participants }]
  const inGroup = (group: 'chosen' | 'others') => others.value.filter((p) => lockIn.groupOf(p.identity) === group)
  return [
    { label: 'You', heading: false, people: props.participants.filter((p) => p.isYou) },
    { label: 'Locked in', heading: true, people: inGroup('chosen') },
    { label: 'Everyone else', heading: true, people: inGroup('others') },
  ]
})

/** Why this person can't be heard, apart from the Lock In bars. Several can apply at once. */
function silentBecause(p: ParticipantView): string {
  const reasons = []
  if (!p.isYou && audio.participantMuted(p.identity)) reasons.push('muted by you')
  if (p.moderatorMuted) reasons.push('muted by a moderator')
  else if (p.micMuted) reasons.push(p.isYou ? 'muted' : 'muted themselves')
  const text = reasons.join(', ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

const isPicked = (p: ParticipantView): boolean => lockIn.groupOf(p.identity) === 'chosen'
</script>

<template>
  <div class="text-left">
    <template v-for="list in lists" :key="list.label">
      <h2 v-if="list.heading" class="mb-1 mt-4 text-xs font-semibold uppercase tracking-wide text-muted">
        {{ list.label }}
      </h2>
      <ul class="space-y-2" :aria-label="list.label">
        <li
          v-for="p in list.people"
          :key="p.sid"
          class="flex flex-wrap items-center gap-2 rounded-lg bg-floating px-3 py-2"
          :class="p.speaking ? 'ring-2 ring-status-online' : ''"
          @contextmenu="emit('menu', p.identity, $event)"
        >
          <input
            v-if="ticked && !p.isYou"
            v-model="ticked"
            type="checkbox"
            class="h-5 w-5 shrink-0 accent-brand"
            :value="p.identity"
            :aria-label="`Lock in ${p.name}`"
          />
          <span
            class="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-composer text-[10px] font-bold"
          >
            {{ initials(p.name) }}
          </span>
          <span class="min-w-0 flex-1 text-sm text-body">
            <span class="block truncate"><span data-name>{{ p.name }}</span><template v-if="p.isYou"> (you)</template></span>
            <span v-if="silentBecause(p)" class="block text-xs text-muted">{{ silentBecause(p) }}</span>
          </span>
          <MicOff v-if="p.micMuted" :size="14" class="shrink-0 text-danger" aria-hidden="true" />
          <button
            v-if="lockIn.on && !p.isYou"
            type="button"
            class="shrink-0 rounded p-1 text-muted transition-colors hover:bg-hover hover:text-body disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="isPicked(p) && lockIn.picks.length === 1"
            :title="isPicked(p) ? `Move ${p.name} to everyone else` : `Lock in ${p.name}`"
            :aria-label="isPicked(p) ? `Move ${p.name} to everyone else` : `Lock in ${p.name}`"
            @click="lockIn.togglePick(p.identity)"
          >
            <Lock v-if="isPicked(p)" :size="16" />
            <LockOpen v-else :size="16" />
          </button>
          <VolumeBar
            v-if="!p.isYou"
            class="basis-full sm:basis-44"
            :label="`${p.name} for you`"
            :level="audio.participantVolume(p.identity)"
            :muted="audio.participantMuted(p.identity)"
            @level="audio.setParticipantVolume(p.identity, $event)"
            @toggle-mute="audio.toggleParticipantMute(p.identity)"
          />
        </li>
      </ul>
    </template>

    <div v-if="ticked" class="mt-3 flex items-center gap-2">
      <span class="min-w-0 flex-1 text-sm text-muted">Tick the people you want to hear.</span>
      <button type="button" class="rounded px-3 py-2 text-sm text-muted hover:text-body" @click="ticked = null">Cancel</button>
      <button
        type="button"
        class="rounded bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
        :disabled="tickedHere.length === 0"
        @click="start"
      >
        Start
      </button>
    </div>
    <button
      v-else-if="!lockIn.on && others.length"
      type="button"
      class="mt-3 inline-flex items-center gap-2 rounded-lg bg-composer px-4 py-2 text-sm font-medium text-body hover:bg-hover"
      @click="choose"
    >
      <Lock :size="16" /> Lock In
    </button>
  </div>
</template>
