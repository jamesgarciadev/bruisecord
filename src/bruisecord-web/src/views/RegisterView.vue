<script setup lang="ts">
// §6.1 Register — validation mirrors the server (age gate, terms, common-password deny list).
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import PasswordInput from '@/components/PasswordInput.vue'
import { useAuthStore } from '@/stores/auth'
import { useDeviceStore } from '@/stores/device'

const auth = useAuthStore()
const device = useDeviceStore()
const router = useRouter()
const route = useRoute()

const form = ref({
  email: '',
  username: '',
  displayName: '',
  password: '',
  dateOfBirth: '',
  agreeTerms: false,
  inviteCode: '',
})

const minAge = computed(() => {
  const dob = new Date(form.value.dateOfBirth)
  if (Number.isNaN(dob.getTime())) return false
  const age = (Date.now() - dob.getTime()) / (365.25 * 24 * 3600 * 1000)
  return age >= 13
})

// Project password standard: ≥10 chars, ≥1 capital, ≥1 digit, ≥1 symbol (mirrors AuthService).
const passwordRules = [
  { label: 'At least 10 characters', test: (p: string) => p.length >= 10 },
  { label: '1 capital letter', test: (p: string) => /[A-Z]/.test(p) },
  { label: '1 number', test: (p: string) => /[0-9]/.test(p) },
  { label: '1 symbol', test: (p: string) => /[^A-Za-z0-9]/.test(p) },
]

const valid = computed(
  () =>
    /.+@.+\..+/.test(form.value.email) &&
    /^[a-z0-9_.]{2,32}$/i.test(form.value.username) &&
    passwordRules.every((r) => r.test(form.value.password)) &&
    minAge.value &&
    form.value.agreeTerms &&
    device.status.canRegister,
)

async function submit(): Promise<void> {
  if (!valid.value || auth.busy) return
  try {
    await auth.register({
      email: form.value.email,
      username: form.value.username,
      displayName: form.value.displayName || null,
      password: form.value.password,
      dateOfBirth: form.value.dateOfBirth,
      agreeTerms: form.value.agreeTerms,
      inviteCode: form.value.inviteCode || null,
    })
    router.push((route.query.redirect as string) ?? '/')
  } catch {
    /* error surfaced by the store */
  }
}
</script>

<template>
  <div class="flex min-h-full items-center justify-center bg-main p-6">
    <div class="w-full max-w-md rounded-lg bg-floating p-8 shadow-xl">
      <h1 class="mb-1 text-2xl font-semibold text-header">Create an account</h1>

      <p v-if="!device.status.canRegister" class="mt-4 rounded bg-composer px-3 py-2 text-sm text-body" role="alert">
        Every new account needs its own code.
        <RouterLink :to="{ name: 'connect', query: route.query }" class="text-brand hover:underline">Enter another code</RouterLink>
      </p>

      <form class="mt-6 space-y-4" @submit.prevent="submit">
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Email</span>
          <input v-model="form.email" type="email" required autocomplete="email"
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
        </label>
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Username</span>
          <input v-model="form.username" type="text" required autocomplete="username" pattern="[A-Za-z0-9_.]{2,32}"
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
          <span class="mt-1 block text-xs text-muted">2–32 characters: letters, numbers, dots, underscores.</span>
        </label>
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Display name (optional)</span>
          <input v-model="form.displayName" type="text"
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
        </label>
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Password</span>
          <PasswordInput v-model="form.password" required minlength="10" autocomplete="new-password"
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
          <span v-if="form.password" class="mt-1 block text-xs text-muted">
            <span
              v-for="rule in passwordRules"
              :key="rule.label"
              :class="rule.test(form.password) ? 'text-status-online' : 'text-muted'"
              class="mr-2"
            >
              {{ rule.test(form.password) ? '✓' : '○' }} {{ rule.label }}
            </span>
          </span>
        </label>
        <label class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Date of birth</span>
          <input v-model="form.dateOfBirth" type="date" required
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
          <span v-if="form.dateOfBirth && !minAge" class="mt-1 block text-xs text-danger" role="alert">
            You must be at least 13 years old.
          </span>
        </label>
        <!-- where codes are required, the one that let this device in was the invitation -->
        <label v-if="!device.status.required" class="block">
          <span class="mb-1 block text-xs font-bold tracking-wide text-muted uppercase">Invite code (optional)</span>
          <input v-model="form.inviteCode" type="text"
            class="w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand" />
        </label>
        <label class="flex items-start gap-2 text-sm text-body">
          <input v-model="form.agreeTerms" type="checkbox" class="mt-1 accent-[var(--brand)]" />
          <span>I agree to the Terms of Service and Privacy Policy.</span>
        </label>

        <p class="text-xs text-muted">
          The owner of this server can see your account, your devices, and the internet addresses you connect from.
          Addresses are deleted after 90 days.
        </p>

        <p v-if="auth.error" class="text-sm text-danger" role="alert">{{ auth.error }}</p>

        <button
          type="submit"
          :disabled="!valid || auth.busy"
          class="w-full rounded bg-brand py-2.5 font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {{ auth.busy ? 'Creating account…' : 'Continue' }}
        </button>
      </form>

      <p class="mt-4 text-sm text-muted">
        Already have an account?
        <RouterLink :to="{ name: 'login', query: route.query }" class="text-brand hover:underline">Log In</RouterLink>
      </p>
    </div>
  </div>
</template>
