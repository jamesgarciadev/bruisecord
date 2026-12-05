<script setup lang="ts">
// Invite landing page (/invite/:code) — anonymous preview + join (bible §6.4).

import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { api, type InvitePreviewDto, ApiError } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const guilds = useGuildsStore()

const code = route.params.code as string
const preview = ref<InvitePreviewDto | null>(null)
const error = ref<string | null>(null)
const joining = ref(false)

onMounted(async () => {
  try {
    preview.value = await api.invitePreview(code)
  } catch (err) {
    error.value = err instanceof ApiError ? `${err.status}: ${err.message}` : 'Could not load this invite.'
  }
})

async function join(): Promise<void> {
  // Not signed in -> bounce to login and come back to this invite.
  if (!auth.isAuthenticated) {
    void router.push({ name: 'login', query: { redirect: route.fullPath } })
    return
  }
  joining.value = true
  error.value = null
  try {
    const res = await api.acceptInvite(code)
    // The guild.joined realtime event (or a fresh ready payload) hydrates the
    // store; wait briefly for it, then open the guild by id.
    await guilds.start()
    const deadline = Date.now() + 3000
    while (!guilds.guilds.some((g) => g.id === res.guildId) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100))
    const joined = guilds.guilds.some((g) => g.id === res.guildId)
    void router.push(joined ? { name: 'guild', params: { guildId: res.guildId } } : '/')
  } catch (err) {
    error.value = err instanceof ApiError ? `${err.status}: ${err.message}` : 'Could not accept this invite.'
  } finally {
    joining.value = false
  }
}
</script>

<template>
  <div class="flex h-full items-center justify-center bg-main p-6">
    <div class="w-full max-w-md rounded-lg bg-floating p-8 text-center shadow-xl">
      <template v-if="preview">
        <span
          class="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-brand text-2xl font-bold text-white"
        >
          {{ preview.guildName.slice(0, 2).toUpperCase() }}
        </span>
        <h1 class="mt-4 text-xl font-semibold text-body">Join {{ preview.guildName }}</h1>
        <p class="mt-1 text-sm text-muted">{{ preview.memberCount }} member{{ preview.memberCount === 1 ? '' : 's' }}</p>
        <p v-if="auth.isAuthenticated" class="mt-4 text-sm text-muted">
          Joining as <span class="font-medium text-body">{{ auth.user?.displayName ?? auth.user?.username }}</span>
        </p>
        <button
          class="mt-6 w-full rounded bg-brand px-4 py-2.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
          :disabled="joining"
          @click="join"
        >
          {{ joining ? 'Joining…' : auth.isAuthenticated ? 'Join server' : 'Log in to join' }}
        </button>
      </template>
      <template v-else-if="error">
        <h1 class="text-xl font-semibold text-body">Invite unavailable</h1>
        <p class="mt-2 text-sm text-danger">{{ error }}</p>
      </template>
      <p v-else class="text-sm text-muted">Loading invite…</p>
      <RouterLink to="/" class="mt-6 inline-block text-sm text-brand hover:underline">Back to home</RouterLink>
    </div>
  </div>
</template>
