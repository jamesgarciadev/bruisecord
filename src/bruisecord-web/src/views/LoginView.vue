<script setup lang="ts">
// §6.1 Login — email or username + password. "Forgot password" is Phase 4.
import { ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import PasswordInput from '@/components/PasswordInput.vue'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()

const identifier = ref('')
const password = ref('')

async function submit(): Promise<void> {
  if (!identifier.value || !password.value) return
  try {
    await auth.login(identifier.value, password.value)
    router.push((route.query.redirect as string) ?? '/')
  } catch {
    /* error surfaced by the store */
  }
}
</script>

<template>
  <div class="flex min-h-full items-center justify-center bg-main p-6">
    <div class="w-full max-w-md rounded-lg bg-floating p-8 shadow-xl">
      <h1 class="mb-1 text-2xl font-semibold text-header">Welcome back</h1>
      <p class="mb-6 text-sm text-muted">We're so excited to see you again!</p>

      <form class="space-y-4" @submit.prevent="submit">
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Email or username</span>
          <input
            v-model="identifier"
            type="text"
            autocomplete="username"
            required
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand"
          />
        </label>
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Password</span>
          <PasswordInput
            v-model="password"
            autocomplete="current-password"
            required
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand"
          />
        </label>

        <p v-if="auth.error" class="text-sm text-danger" role="alert">{{ auth.error }}</p>

        <button
          type="submit"
          :disabled="auth.busy"
          class="w-full rounded bg-brand py-2.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {{ auth.busy ? 'Signing in…' : 'Log In' }}
        </button>
      </form>

      <p class="mt-4 text-sm text-muted">
        Need an account?
        <RouterLink :to="{ name: 'register', query: route.query }" class="text-brand hover:underline">Register</RouterLink>
      </p>
    </div>
  </div>
</template>
