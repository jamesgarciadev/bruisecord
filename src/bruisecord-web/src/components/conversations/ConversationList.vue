<script setup lang="ts">
// Below "Friends" on the home page: our private conversations and groups, newest first.
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Plus, Users } from 'lucide-vue-next'

import type { ConversationDto } from '@/lib/api'
import { eventText, othersIn, titleOf } from '@/lib/conversations'
import { presenceClass } from '@/lib/labels'
import { initials } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore } from '@/stores/friends'

const emit = defineEmits<{ opened: []; create: [] }>()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const conversations = useConversationsStore()
const friends = useFriendsStore()

const presence = (c: ConversationDto): string | undefined => {
  const other = c.kind === 'private' ? othersIn(c, auth.user?.id)[0] : undefined
  return other && (friends.friends.find((f) => f.id === other.id)?.presence ?? 'Offline')
}
function preview(c: ConversationDto): string {
  if (!c.last) return c.kind === 'group' ? `${c.people.length} people` : 'No messages yet'
  if (c.last.isDeleted) return 'Message deleted'
  return eventText(c.last) ?? (c.last.author.id === auth.user?.id ? `You: ${c.last.content}` : c.last.content)
}
const rows = computed(() =>
  conversations.list.map((c) => ({ id: c.id, group: c.kind === 'group', title: titleOf(c, auth.user?.id), preview: preview(c), presence: presence(c) })),
)

function open(id: string): void {
  void router.push({ name: 'conversation', params: { conversationId: id } })
  emit('opened')
}
</script>

<template>
  <div class="mt-4">
    <div class="flex items-center justify-between px-2">
      <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">Private messages</h2>
      <button type="button" class="rounded p-1 text-muted hover:bg-hover hover:text-body" title="New group" aria-label="New group" @click="emit('create')">
        <Plus :size="16" />
      </button>
    </div>
    <button
      v-for="r in rows"
      :key="r.id"
      type="button"
      :data-conversation="r.id"
      class="mt-0.5 flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left"
      :class="route.params.conversationId === r.id ? 'bg-active text-header' : 'text-muted hover:bg-hover hover:text-body'"
      :aria-current="route.params.conversationId === r.id ? 'page' : undefined"
      @click="open(r.id)"
    >
      <span class="relative shrink-0">
        <span class="flex h-8 w-8 items-center justify-center rounded-full bg-composer text-[11px] font-bold text-body">
          <Users v-if="r.group" :size="16" /><template v-else>{{ initials(r.title) }}</template>
        </span>
        <span v-if="r.presence" class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-sidebar" :class="presenceClass(r.presence)" />
      </span>
      <span class="min-w-0 flex-1 leading-tight">
        <span class="block truncate text-sm font-medium">{{ r.title }}</span>
        <span class="block truncate text-xs text-muted">{{ r.preview }}</span>
      </span>
    </button>
    <p v-if="conversations.failed" class="px-2 py-2 text-xs text-muted">
      Couldn't load your conversations.
      <button type="button" class="underline hover:text-body" @click="conversations.load()">Try again</button>
    </p>
    <p v-else-if="conversations.loaded && !rows.length" class="px-2 py-2 text-xs text-muted">Write to a friend, and it shows up here.</p>
  </div>
</template>
