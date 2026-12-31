<script setup lang="ts">
// The right column of a private conversation or group: who is in it.
import { computed, ref } from 'vue'
import { UserMinus } from 'lucide-vue-next'

import type { ConversationDto, PersonDto } from '@/lib/api'
import { personName } from '@/lib/conversations'
import { initials } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'

const props = defineProps<{ conversation: ConversationDto }>()
const auth = useAuthStore()
const conversations = useConversationsStore()
const mine = computed(() => props.conversation.creatorId === auth.user?.id)
const error = ref('')

async function remove(p: PersonDto): Promise<void> {
  if (!window.confirm(`Remove ${personName(p)} from this group?`)) return
  try {
    await conversations.remove(props.conversation.id, p.id)
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  }
}
</script>

<template>
  <h2 class="mb-3 font-semibold text-header">People — {{ conversation.people.length }}</h2>
  <ul>
    <li v-for="p in conversation.people" :key="p.id" :data-person="p.id" class="flex items-center gap-2 rounded px-1 py-1.5 text-sm text-body">
      <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-composer text-[11px] font-bold">{{ initials(personName(p)) }}</span>
      <span class="min-w-0 flex-1 truncate">
        {{ personName(p) }}<span v-if="p.id === auth.user?.id" class="text-muted"> (you)</span>
        <span v-if="p.id === conversation.creatorId" class="block text-xs text-muted">Can remove people</span>
      </span>
      <button
        v-if="mine && p.id !== auth.user?.id"
        type="button"
        class="rounded p-1.5 text-muted hover:bg-hover hover:text-danger"
        :title="`Remove ${personName(p)}`"
        :aria-label="`Remove ${personName(p)}`"
        @click="remove(p)"
      >
        <UserMinus :size="16" />
      </button>
    </li>
  </ul>
  <p v-if="error" class="mt-2 text-xs text-danger" role="alert">{{ error }}</p>
</template>
