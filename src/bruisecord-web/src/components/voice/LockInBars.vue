<script setup lang="ts">
// The two Lock In volumes, in view for as long as it is on, whichever channel is being looked at.
import { computed } from 'vue'

import VolumeBar from '@/components/voice/VolumeBar.vue'
import type { ParticipantView } from '@/lib/participants'
import { MAX_GROUP_VOLUME, useLockInStore, type LockInGroup } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'

const props = defineProps<{ participants: ParticipantView[] }>()
const lockIn = useLockInStore()
const shared = useLockInGroupStore()

const here = (group: LockInGroup): number =>
  props.participants.filter((p) => !p.isYou && lockIn.groupOf(p.identity) === group).length
const groups = computed(() => [
  { id: 'chosen' as const, label: 'Locked in', count: here('chosen') },
  { id: 'others' as const, label: 'Everyone else', count: here('others') },
])
const note = computed(() => {
  if (!groups.value[0]?.count) return 'None of your people are here.'
  return shared.mine ? 'Shared with your group. The rest of the room can still hear you.' : 'Only changes what you hear.'
})
</script>

<template>
  <section v-if="lockIn.on" class="shrink-0 border-t border-black/20 bg-sidebar px-4 py-2" aria-label="Lock In volumes">
    <div class="mx-auto max-w-md">
      <div v-for="g in groups" :key="g.id" class="flex items-center gap-2">
        <span class="w-32 shrink-0 truncate text-sm text-body">{{ g.label }} ({{ g.count }})</span>
        <VolumeBar
          class="min-w-0 flex-1"
          :label="g.label.toLowerCase()"
          :level="lockIn.bars[g.id].volume"
          :max="MAX_GROUP_VOLUME"
          :muted="lockIn.bars[g.id].muted"
          @level="lockIn.setVolume(g.id, $event)"
          @toggle-mute="lockIn.toggleMute(g.id)"
        />
      </div>
      <div class="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
        <span role="status">{{ note }}</span>
        <button type="button" class="shrink-0 rounded px-2 py-1 hover:bg-hover hover:text-body" @click="shared.end()">
          End Lock In
        </button>
      </div>
    </div>
  </section>
</template>
