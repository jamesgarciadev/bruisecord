<script setup lang="ts">
// In-app invite dialog: pops over the interface for signed-in users
// (router guard forwards /invite/:code -> /?invite=CODE -> store.open).

import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import { api, type InvitePreviewDto, ApiError } from '@/lib/api'
import { useInviteStore } from '@/stores/invite'
import { useGuildsStore } from '@/stores/guilds'

const router = useRouter()
const invite = useInviteStore()
const guilds = useGuildsStore()

const preview = ref<InvitePreviewDto | null>(null)
const error = ref<string | null>(null)
const joining = ref(false)

const open = computed(() => invite.code !== null)

watch(open, async (isOpen) => {
  if (!isOpen) return
  preview.value = null
  error.value = null
  try {
    preview.value = await api.invitePreview(invite.code as string)
  } catch (err) {
    error.value = err instanceof ApiError ? `${err.status}: ${err.message}` : 'Could not load this invite.'
  }
})

async function join(): Promise<void> {
  const code = invite.code
  if (!code) return
  joining.value = true
  error.value = null
  try {
    const res = await api.acceptInvite(code)
    // The guild.joined realtime event hydrates the store; wait briefly for it,
    // then open the guild by id.
    await guilds.start()
    const deadline = Date.now() + 3000
    while (!guilds.guilds.some((g) => g.id === res.guildId) && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100))
    invite.close()
    void router.push(guilds.guilds.some((g) => g.id === res.guildId) ? { name: 'guild', params: { guildId: res.guildId } } : '/')
  } catch (err) {
    error.value = err instanceof ApiError ? `${err.status}: ${err.message}` : 'Could not accept this invite.'
  } finally {
    joining.value = false
  }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') invite.close()
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      @keydown.esc="onKeydown"
      @click.self="invite.close()"
      tabindex="-1"
    >
      <div class="w-full max-w-sm rounded-lg bg-floating p-6 text-center shadow-xl">
        <template v-if="preview">
          <span
            class="mx-auto flex h-20 w-20 items-center justify-center rounded-full bg-brand text-2xl font-bold text-white"
          >
            {{ preview.guildName.slice(0, 2).toUpperCase() }}
          </span>
          <h1 class="mt-4 text-xl font-semibold text-body">Join {{ preview.guildName }}</h1>
          <p class="mt-1 text-sm text-muted">{{ preview.memberCount }} member{{ preview.memberCount === 1 ? '' : 's' }}</p>
          <div class="mt-6 flex gap-3">
            <button
              class="flex-1 rounded bg-surface px-4 py-2.5 text-sm font-medium text-body transition-colors hover:bg-subtle"
              :disabled="joining"
              @click="invite.close()"
            >
              Cancel
            </button>
            <button
              class="flex-1 rounded bg-brand px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              :disabled="joining"
              @click="join"
            >
              {{ joining ? 'Joining…' : 'Join server' }}
            </button>
          </div>
        </template>
        <template v-else-if="error">
          <h1 class="text-xl font-semibold text-body">Invite unavailable</h1>
          <p class="mt-2 text-sm text-danger">{{ error }}</p>
          <button
            class="mt-6 rounded bg-surface px-4 py-2.5 text-sm font-medium text-body transition-colors hover:bg-subtle"
            @click="invite.close()"
          >
            Close
          </button>
        </template>
        <p v-else class="text-sm text-muted">Loading invite…</p>
      </div>
    </div>
  </Teleport>
</template>
