<script setup lang="ts">
// Server Settings: member roles (Admin+). The moderation log is the mod-log channel.
import { onMounted, onUnmounted } from 'vue'
import { X } from 'lucide-vue-next'

import { api, type MemberDto } from '@/lib/api'
import { canActOn, grantableRoles } from '@/lib/permissions'
import { useNoticesStore } from '@/stores/notices'

const props = defineProps<{
  guildId: string
  guildName: string
  me: MemberDto
  members: MemberDto[]
}>()
const emit = defineEmits<{ close: [] }>()
const notices = useNoticesStore()

const nameOf = (m: MemberDto): string => m.nickname || m.displayName || m.username
const errText = (e: unknown): string => (e instanceof Error ? e.message : "That didn't work. Please try again.")

async function setRole(m: MemberDto, e: Event): Promise<void> {
  const select = e.target as HTMLSelectElement
  try {
    await api.updateMember(props.guildId, m.userId, { role: select.value })
  } catch (err) {
    select.value = m.role
    notices.show(errText(err))
  }
}

function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => window.addEventListener('keydown', onKey))
onUnmounted(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')">
      <section
        role="dialog"
        aria-modal="true"
        :aria-label="`Settings for ${guildName}`"
        class="flex max-h-full w-full max-w-2xl flex-col rounded-lg bg-main text-body shadow-xl sm:h-[36rem]"
      >
        <header class="flex items-center gap-2 border-b border-black/20 px-4 py-3">
          <h2 class="min-w-0 flex-1 truncate text-lg font-semibold text-header">{{ guildName }}</h2>
          <button class="rounded p-1 text-muted hover:bg-hover hover:text-body" aria-label="Close" @click="emit('close')">
            <X :size="18" />
          </button>
        </header>
        <ul class="min-h-0 flex-1 space-y-1 overflow-y-auto p-4">
          <li v-for="m in members" :key="m.userId" class="flex items-center gap-3 rounded px-2 py-1.5 hover:bg-hover">
            <span class="min-w-0 flex-1 truncate text-sm">{{ nameOf(m) }}</span>
            <select
              v-if="canActOn(me, m, 'Admin')"
              :value="m.role"
              :aria-label="`Role for ${nameOf(m)}`"
              class="rounded bg-composer px-2 py-1 text-sm text-body focus:outline-none focus:ring-2 focus:ring-brand"
              @change="setRole(m, $event)"
            >
              <option v-for="r in grantableRoles(me)" :key="r" :value="r">{{ r }}</option>
            </select>
            <span v-else class="px-2 text-sm text-muted">{{ m.role }}</span>
          </li>
        </ul>
      </section>
    </div>
  </Teleport>
</template>
