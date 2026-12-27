<script setup lang="ts">
// Server Settings: member roles (Admin+) and the moderation log (Moderator+).
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { X } from 'lucide-vue-next'

import { api, AUDIT_PAGE, type AuditLogEntryDto, type MemberDto } from '@/lib/api'
import { canActOn, grantableRoles } from '@/lib/permissions'
import { useNoticesStore } from '@/stores/notices'

const props = defineProps<{
  guildId: string
  guildName: string
  me: MemberDto
  members: MemberDto[]
  tab?: 'members' | 'log'
}>()
const emit = defineEmits<{ close: [] }>()
const notices = useNoticesStore()

const tabs = [
  { id: 'members', label: 'Members' },
  { id: 'log', label: 'Moderation Log' },
] as const
const active = ref<'members' | 'log'>(props.tab ?? 'members')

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

// ---- moderation log ----
const entries = ref<AuditLogEntryDto[]>([])
const more = ref(false)
const loading = ref(false)
const logError = ref('')

async function load(before?: string): Promise<void> {
  loading.value = true
  logError.value = ''
  try {
    const page = await api.auditLog(props.guildId, before)
    entries.value = before ? [...entries.value, ...page] : page
    more.value = page.length === AUDIT_PAGE
  } catch (err) {
    logError.value = errText(err)
  } finally {
    loading.value = false
  }
}
watch(active, (t) => { if (t === 'log') void load() }, { immediate: true })

const VERBS: Record<string, string> = {
  'member.server_mute': 'server-muted',
  'member.server_unmute': 'lifted the server mute of',
  'member.server_deafen': 'deafened',
  'member.server_undeafen': 'undeafened',
  'member.kick': 'kicked',
}
function describe(e: AuditLogEntryDto): string {
  const { actor, target, channel, before, after, from, to, outcome } = e.changes
  if (e.action === 'member.role_update') return `${actor} changed ${target}'s role from ${before} to ${after}`
  if (e.action === 'member.voice_disconnect') return `${actor} disconnected ${target} from ${channel ?? 'voice'}`
  if (e.action === 'member.room_mute') return `${actor} muted ${target} in ${channel}`
  if (e.action === 'member.room_unmute') return `${actor} lifted the room mute of ${target} in ${channel}`
  if (e.action === 'member.voice_move') {
    if (outcome === 'moved') return `${actor} moved ${target} from ${from} to ${to}`
    const why = { left: "they left but didn't arrive", returned: 'they came back' }[outcome ?? ''] ?? 'result unknown'
    return `${actor} tried to move ${target} from ${from} to ${to} (${why})`
  }
  const verb = VERBS[e.action]
  return verb ? `${actor} ${verb} ${target}` : `${actor}: ${e.action} (${target})`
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
        <div class="flex gap-1 px-4 pt-3" role="tablist">
          <button
            v-for="t in tabs"
            :key="t.id"
            role="tab"
            :aria-selected="active === t.id"
            class="rounded px-3 py-1.5 text-sm"
            :class="active === t.id ? 'bg-active text-header' : 'text-muted hover:bg-hover hover:text-body'"
            @click="active = t.id"
          >
            {{ t.label }}
          </button>
        </div>

        <ul v-if="active === 'members'" class="min-h-0 flex-1 space-y-1 overflow-y-auto p-4">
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

        <div v-else class="min-h-0 flex-1 overflow-y-auto p-4">
          <p v-if="logError" class="text-sm text-danger">{{ logError }}</p>
          <p v-else-if="!loading && !entries.length" class="text-sm text-muted">Nothing has been logged yet.</p>
          <ul class="space-y-1">
            <li v-for="e in entries" :key="e.id" class="rounded px-2 py-1.5 text-sm hover:bg-hover">
              <span class="break-words">{{ describe(e) }}</span>
              <span class="block break-words text-xs text-muted">
                {{ new Date(e.createdAt).toLocaleString() }}<template v-if="e.reason"> · Reason: {{ e.reason }}</template>
              </span>
            </li>
          </ul>
          <button
            v-if="more"
            data-test="older"
            :disabled="loading"
            class="mt-3 rounded bg-composer px-3 py-1.5 text-sm hover:bg-hover disabled:opacity-50"
            @click="load(entries[entries.length - 1]?.id)"
          >
            Show older
          </button>
        </div>
      </section>
    </div>
  </Teleport>
</template>
