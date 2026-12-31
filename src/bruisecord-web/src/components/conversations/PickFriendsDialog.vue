<script setup lang="ts">
// Choose friends for a new group, or for one that is there. From a private conversation it is always a new one, so that the
// private one stays private.
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { X } from 'lucide-vue-next'

import type { ConversationDto } from '@/lib/api'
import { MAX_PEOPLE, othersIn, personName } from '@/lib/conversations'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore } from '@/stores/friends'

const props = defineProps<{ from?: ConversationDto | null }>()
const emit = defineEmits<{ close: [] }>()
const router = useRouter()
const auth = useAuthStore()
const conversations = useConversationsStore()
const friends = useFriendsStore()

const adding = computed(() => props.from?.kind === 'group')
/** In it already, or in the new one in any case. */
const fixed = computed(() => (props.from ? othersIn(props.from, auth.user?.id) : []))
const picked = ref<string[]>([])
const name = ref('')
const search = ref('')
const busy = ref(false)
const error = ref('')

const choices = computed(() => friends.friends.filter((f) => !fixed.value.some((p) => p.id === f.id)))
const shown = computed(() => {
  const q = search.value.trim().toLowerCase()
  return choices.value.filter((f) => `${f.name}\n${f.username}`.toLowerCase().includes(q))
})
const room = computed(() => MAX_PEOPLE - 1 - fixed.value.length - picked.value.length)

async function done(): Promise<void> {
  if (!picked.value.length || busy.value) return
  busy.value = true
  error.value = ''
  try {
    if (props.from && adding.value) {
      for (const id of picked.value) {
        await conversations.add(props.from.id, id)
        picked.value = picked.value.filter((x) => x !== id) // if the next one fails, this one isn't tried again
      }
      emit('close')
    } else {
      const id = await conversations.createGroup([...fixed.value.map((p) => p.id), ...picked.value], name.value.trim())
      emit('close')
      void router.push({ name: 'conversation', params: { conversationId: id } })
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  } finally {
    busy.value = false
  }
}

const onKey = (e: KeyboardEvent): void => {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => window.addEventListener('keydown', onKey))
onUnmounted(() => window.removeEventListener('keydown', onKey))

const box = 'w-full rounded bg-composer px-3 py-2 text-sm text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand'
const heading = computed(() => (adding.value ? 'Add friends' : 'New group'))
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')">
      <form class="flex max-h-full w-full max-w-md flex-col rounded-lg bg-main p-6 shadow-xl" role="dialog" aria-modal="true" :aria-label="heading" @submit.prevent="done()">
        <div class="flex items-center justify-between">
          <h1 class="text-xl font-semibold text-header">{{ heading }}</h1>
          <button type="button" class="rounded p-1 text-muted hover:bg-hover hover:text-body" title="Close" @click="emit('close')"><X :size="18" /></button>
        </div>
        <p v-if="adding" class="mt-1 text-sm text-muted">They only see messages from now on.</p>
        <p v-else-if="from" class="mt-1 text-sm text-muted">
          This starts a new group with {{ fixed.map(personName).join(', ') }}. Your private messages stay between you two.
        </p>
        <input v-if="!adding" v-model="name" name="new-group-name" :class="[box, 'mt-4']" maxlength="100" placeholder="Name (you can leave this empty)" aria-label="Name of the group" autocomplete="off" />
        <input v-model="search" type="search" name="find-friend" :class="[box, 'mt-3']" placeholder="Search your friends" aria-label="Search your friends" />
        <ul class="discord-scroll mt-3 min-h-24 flex-1 overflow-y-auto">
          <li v-for="f in shown" :key="f.id">
            <label class="flex cursor-pointer items-center gap-3 rounded px-2 py-2 text-sm text-body hover:bg-hover">
              <input v-model="picked" type="checkbox" :value="f.id" :disabled="busy || (room <= 0 && !picked.includes(f.id))" />
              <span class="truncate">{{ f.name }} <span v-if="f.name !== f.username" class="text-muted">{{ f.username }}</span></span>
            </label>
          </li>
          <li v-if="!shown.length" class="py-6 text-center text-sm text-muted">{{ choices.length ? 'Nobody found.' : 'No other friends to add.' }}</li>
        </ul>
        <p class="mt-2 text-xs text-muted">{{ room > 0 ? `Room for ${room} more.` : `A group can have at most ${MAX_PEOPLE} people.` }}</p>
        <p v-if="error" class="mt-2 text-sm text-danger" role="alert">{{ error }}</p>
        <button type="submit" class="mt-4 rounded bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50" :disabled="!picked.length || busy">
          {{ adding ? 'Add' : 'Create group' }}
        </button>
      </form>
    </div>
  </Teleport>
</template>
