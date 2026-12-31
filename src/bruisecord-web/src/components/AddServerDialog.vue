<script setup lang="ts">
// Behind the + below the servers: make a server, or join one with an invite.
import { onMounted, onUnmounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { X } from 'lucide-vue-next'

import { useGuildsStore } from '@/stores/guilds'
import { useInviteStore } from '@/stores/invite'

const emit = defineEmits<{ close: [] }>()
const router = useRouter()
const guilds = useGuildsStore()
const invites = useInviteStore()

const name = ref('')
const nameBox = ref<HTMLInputElement | null>(null)
const creating = ref(false)
const error = ref('')
const typed = ref('')

const onKey = (e: KeyboardEvent): void => {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => {
  window.addEventListener('keydown', onKey)
  nameBox.value?.focus()
})
onUnmounted(() => window.removeEventListener('keydown', onKey))

async function create(): Promise<void> {
  if (!name.value.trim() || creating.value) return
  creating.value = true
  error.value = ''
  try {
    const guild = await guilds.createGuild(name.value.trim())
    emit('close')
    void router.push({ name: 'guild', params: { guildId: guild.id } })
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Could not create the server.'
  } finally {
    creating.value = false
  }
}

/** Takes a code or a whole link. The invite window then shows the server before joining. */
function join(): void {
  const code = (/\/invite\/([^/?#\s]+)/.exec(typed.value)?.[1] ?? typed.value).trim()
  if (!code) return
  emit('close')
  invites.open(code)
}

const box = 'min-w-0 flex-1 rounded bg-composer px-3 py-2 text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand'
const button = 'rounded bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50'
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')">
      <div class="w-full max-w-md rounded-lg bg-main p-6 shadow-xl" role="dialog" aria-modal="true" aria-label="Add a server">
        <div class="flex items-center justify-between">
          <h1 class="text-xl font-semibold text-header">Add a server</h1>
          <button type="button" class="rounded p-1 text-muted hover:bg-hover hover:text-body" title="Close" @click="emit('close')">
            <X :size="18" />
          </button>
        </div>
        <form class="mt-5" @submit.prevent="create">
          <label for="server-name" class="text-sm font-semibold text-body">Create a server</label>
          <div class="mt-2 flex gap-2">
            <input
              id="server-name" ref="nameBox" v-model="name" name="server-name" :class="box"
              required minlength="2" maxlength="100" placeholder="Server name" autocomplete="off"
            />
            <button type="submit" :class="button" :disabled="creating">Create</button>
          </div>
          <p v-if="error" class="mt-2 text-sm text-danger" role="alert">{{ error }}</p>
        </form>
        <form class="mt-6 border-t border-black/20 pt-5" @submit.prevent="join">
          <label for="invite" class="text-sm font-semibold text-body">Join a server</label>
          <div class="mt-2 flex gap-2">
            <input id="invite" v-model="typed" name="invite" :class="box" required placeholder="Invite code or link" autocomplete="off" />
            <button type="submit" :class="button">Join</button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>
