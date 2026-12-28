<script setup lang="ts">
// "James wants to lock in with you", in view on every channel until it is answered. Nothing changes before that.
import { Lock } from 'lucide-vue-next'

import type { LockInGroupDto } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useLockInGroupStore } from '@/stores/lockInGroup'

const auth = useAuthStore()
const shared = useLockInGroupStore()

/** ": Ann, Bob", the others in the group. */
function withWhom(group: LockInGroupDto, from: string): string {
  const others = group.people.map((p) => p.userId).filter((id) => id !== from && id !== auth.user?.id)
  return others.length ? `: ${others.map(shared.nameOf).join(', ')}` : ''
}
</script>

<template>
  <div role="status">
    <section
      v-for="{ group, from } in shared.invitations"
      :key="group.id"
      class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-black/20 bg-floating px-4 py-3"
      aria-label="Lock In invitation"
    >
      <Lock :size="18" class="shrink-0 text-brand" />
      <p class="min-w-0 flex-1 basis-52 break-words text-sm text-body">
        {{ shared.nameOf(from) }} wants to lock in with you{{ withWhom(group, from) }}.
        <span class="block text-xs text-muted">You'll hear the group, and everyone else is muted for you.</span>
      </p>
      <span class="ml-auto flex shrink-0 gap-2">
        <button
          type="button"
          class="rounded px-3 py-2 text-sm text-muted hover:text-body disabled:opacity-50"
          :disabled="shared.busy"
          @click="shared.decline(group.id)"
        >
          Not now
        </button>
        <button
          type="button"
          class="rounded bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          :disabled="shared.busy"
          @click="shared.join(group.id)"
        >
          Join
        </button>
      </span>
    </section>
  </div>
</template>
