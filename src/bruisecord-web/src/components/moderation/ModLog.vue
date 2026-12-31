<script setup lang="ts">
// The mod-log channel (docs/room-mute-and-lock-in-design.md, part E): the server's audit log, newest first.
// Read-only: it is a view of the log, not a text channel. The API decides who may see it.
import { onMounted, onUnmounted, ref } from 'vue'
import { ScrollText } from 'lucide-vue-next'

import { api, AUDIT_PAGE, type AuditLogEntryDto } from '@/lib/api'
import { onGatewayEvent } from '@/lib/gateway'

const props = defineProps<{ guildId: string }>()

const entries = ref<AuditLogEntryDto[]>([])
const more = ref(false)
const loading = ref(false)
const error = ref('')
/** Live entries since the last load started: the page being loaded may not have them yet. */
let live: AuditLogEntryDto[] = []

/** One list, newest first, each entry once. */
function merge(...lists: AuditLogEntryDto[][]): AuditLogEntryDto[] {
  const byId = new Map(lists.flat().map((e) => [e.id, e]))
  return [...byId.values()].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : -1),
  )
}

async function load(before?: string): Promise<void> {
  loading.value = true
  error.value = ''
  live = []
  try {
    const page = await api.auditLog(props.guildId, before)
    // Without `before` this starts over, so that nothing missed during a disconnect leaves a gap.
    entries.value = merge(before ? entries.value : live, page)
    more.value = page.length === AUDIT_PAGE
  } catch (e) {
    error.value = e instanceof Error ? e.message : "The log couldn't be loaded. Please try again."
  } finally {
    loading.value = false
  }
}

const offs: Array<() => void> = []
onMounted(() => {
  offs.push(
    onGatewayEvent('audit.entry.created', (e) => {
      if (e.guildId !== props.guildId) return
      live.push(e)
      entries.value = merge(entries.value, [e])
    }),
    onGatewayEvent('ready', () => void load()), // reconnected
  )
  void load()
})
onUnmounted(() => offs.forEach((off) => off()))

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
  if (e.action === 'message.delete') return `${actor} deleted a message by ${target} in #${channel}`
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
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col" aria-label="mod-log">
    <header class="hidden h-12 shrink-0 items-center gap-2 border-b border-black/20 px-4 lg:flex">
      <ScrollText :size="18" class="shrink-0 text-muted" />
      <h1 class="font-semibold text-header">mod-log</h1>
      <span class="min-w-0 truncate text-sm text-muted">Only Moderators and up can see this.</span>
    </header>
    <div class="min-h-0 flex-1 overflow-y-auto p-4">
      <p v-if="error" role="alert" class="mb-3 text-sm text-danger">
        {{ error }} <button type="button" class="underline hover:text-body" @click="load()">Try again</button>
      </p>
      <p v-else-if="!loading && !entries.length" class="text-sm text-muted">Nothing has been logged yet.</p>
      <ul class="space-y-1">
        <li v-for="e in entries" :key="e.id" data-entry class="rounded px-2 py-1.5 text-sm text-body hover:bg-hover">
          <span class="break-words">{{ describe(e) }}</span>
          <span class="block break-words text-xs text-muted">
            {{ new Date(e.createdAt).toLocaleString() }}<template v-if="e.reason"> · Reason: {{ e.reason }}</template>
          </span>
        </li>
      </ul>
      <button
        v-if="more"
        type="button"
        data-test="older"
        :disabled="loading"
        class="mt-3 rounded bg-composer px-3 py-1.5 text-sm text-body hover:bg-hover disabled:opacity-50"
        @click="load(entries[entries.length - 1]?.id)"
      >
        Show older
      </button>
    </div>
  </section>
</template>
