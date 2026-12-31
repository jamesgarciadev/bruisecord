<script setup lang="ts">
// Post-login lobby: guild rail list + create-guild (Phase 1 of the bible).
// Full workspace lives at /guild/:guildId (GuildView).

import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'

import AppShell from '@/components/layout/AppShell.vue'
import UserPanel from '@/components/UserPanel.vue'
import SettingsOverlay from '@/components/settings/SettingsOverlay.vue'
import CallBars from '@/components/voice/CallBars.vue'
import CallPanel from '@/components/voice/CallPanel.vue'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useVoiceStore } from '@/stores/voice'

const router = useRouter()
const auth = useAuthStore()
const settingsOpen = ref(false)
const guilds = useGuildsStore()
const voice = useVoiceStore()

const newName = ref('')
const inviteInput = ref('')
const creating = ref(false)
const createError = ref<string | null>(null)

onMounted(async () => {
  await guilds.start()
})

function signOut(): void {
  voice.leave() // now, not when the server has answered
  void auth.logout().then(() => router.push('/login'))
}

async function create(): Promise<void> {
  const name = newName.value.trim()
  if (!name) return
  creating.value = true
  createError.value = null
  try {
    const guild = await guilds.createGuild(name)
    newName.value = ''
    void router.push({ name: 'guild', params: { guildId: guild.id } })
  } catch (err) {
    createError.value = (err as { message?: string })?.message ?? 'Could not create the server.'
  } finally {
    creating.value = false
  }
}

/** Join by invite: accepts a bare code or a full /invite/… link. */
function joinByInvite(): void {
  const raw = inviteInput.value.trim()
  if (!raw) return
  const code = raw.includes('/invite/') ? raw.split('/invite/').pop()! : raw
  inviteInput.value = ''
  void router.push(`/invite/${encodeURIComponent(code)}`)
}

const initials = (name: string): string =>
  name.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?'
</script>

<template>
  <AppShell>
    <template #user-panel>
      <UserPanel @settings="settingsOpen = true" />
    </template>

    <template #voice-panel>
      <CallPanel />
    </template>

    <div class="flex min-h-0 flex-1 overflow-y-auto p-6">
      <div class="m-auto w-full max-w-lg">
        <div class="flex items-center justify-between">
          <h1 class="text-2xl font-bold text-header">Mist</h1>
          <div v-if="auth.user" class="flex items-center gap-4 text-sm text-muted">
            <!-- also here: a new owner has no server yet, but needs to connect friends -->
            <button class="hover:text-body" title="User settings" @click="settingsOpen = true">Settings</button>
            <button class="hover:text-body" @click="signOut()">
              Sign out ({{ auth.user.displayName ?? auth.user.username }})
            </button>
          </div>
        </div>

        <!-- Your servers -->
        <section class="mt-6">
          <h2 class="text-xs font-semibold uppercase tracking-wide text-muted">Your servers</h2>
          <ul class="mt-2 space-y-2">
            <li v-for="g in guilds.guilds" :key="g.id">
              <button
                class="flex w-full items-center gap-3 rounded bg-composer px-3 py-2.5 text-left transition-colors hover:bg-hover"
                @click="router.push({ name: 'guild', params: { guildId: g.id } })"
              >
                <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand font-semibold text-white">
                  {{ initials(g.name) }}
                </span>
                <span class="min-w-0 flex-1 truncate font-medium text-body">{{ g.name }}</span>
                <span class="text-sm text-muted">Open →</span>
              </button>
            </li>
          </ul>
          <p v-if="!guilds.guilds.length" class="mt-2 text-sm text-muted">
            No servers yet — create your first one below.
          </p>
        </section>

        <!-- Create a server -->
        <section class="mt-8 rounded-lg bg-floating p-4">
          <h2 class="text-sm font-semibold text-body">Create a server</h2>
          <form class="mt-3 flex gap-2" @submit.prevent="create">
            <input
              v-model="newName"
              type="text"
              required
              minlength="2"
              maxlength="100"
              placeholder="Server name"
              class="min-w-0 flex-1 rounded bg-composer px-3 py-2 text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
            />
            <button
              type="submit"
              class="rounded bg-brand px-4 py-2 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              :disabled="creating"
            >
              {{ creating ? 'Creating…' : 'Create' }}
            </button>
          </form>
          <p v-if="createError" class="mt-2 text-sm text-danger">{{ createError }}</p>
        </section>

        <!-- Join a server (invite code or link) -->
        <section class="mt-8 rounded-lg bg-floating p-4">
          <h2 class="text-sm font-semibold text-body">Join a server</h2>
          <p class="mt-1 text-xs text-muted">Have an invite? Paste the code or the full invite link.</p>
          <form class="mt-3 flex gap-2" @submit.prevent="joinByInvite">
            <input
              v-model="inviteInput"
              type="text"
              required
              placeholder="Invite code or link"
              class="min-w-0 flex-1 rounded bg-composer px-3 py-2 text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
            />
            <button
              type="submit"
              class="rounded bg-brand px-4 py-2 font-medium text-white transition-opacity hover:opacity-90"
            >
              Join
            </button>
          </form>
        </section>
      </div>
    </div>
    <CallBars />
    <SettingsOverlay v-if="settingsOpen" @close="settingsOpen = false" />
  </AppShell>
</template>
