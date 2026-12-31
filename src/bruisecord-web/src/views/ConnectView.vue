<script setup lang="ts">
// First thing a new device sees: the code from an admin, or the setup code from whoever installed the server.
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'

import { inWindowsApp } from '@/lib/api'
import { useAuthStore } from '@/stores/auth'
import { useDeviceStore } from '@/stores/device'

const auth = useAuthStore()
const device = useDeviceStore()
const route = useRoute()
const router = useRouter()

/** Once there is an owner, a setup code is only for an owner who lost access. */
const hasOwner = !device.status.needsSetup
const setup = ref(!hasOwner)
const code = ref('')
const name = ref(guessName())
const busy = ref(false)
const error = ref('')
const done = ref(false)

const digits = computed(() => code.value.replace(/[^a-z0-9]/gi, ''))
const complete = computed(() => (setup.value ? digits.value.length === 16 : /^\d{6}$/.test(digits.value)))
const mixedUp = computed(() => !setup.value && /[a-z]/i.test(digits.value))
/** Where they were going, for the pages after this one. */
const next = computed(() => (typeof route.query.redirect === 'string' ? { redirect: route.query.redirect } : {}))

function guessName(): string {
  if (inWindowsApp()) return 'Mist on Windows'
  const ua = navigator.userAgent
  const browser = /Edg/.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : 'Browser'
  const system = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : ''
  return system ? `${browser} on ${system}` : browser
}

function swap(): void {
  setup.value = !setup.value
  code.value = ''
  error.value = ''
}

async function submit(): Promise<void> {
  if (!complete.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    await device.pair(digits.value, name.value.trim())
    if (setup.value) {
      // Becoming the Owner happens when logging in, so end a login from before, also one we haven't restored yet.
      await auth.bootstrap()
      if (auth.isAuthenticated) await auth.logout()
    }
    if (auth.isAuthenticated) await router.push('/')
    else done.value = true
  } catch (e) {
    code.value = ''
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  } finally {
    busy.value = false
  }
}

const input = 'w-full rounded bg-rail px-3 py-2.5 text-body outline-none focus:ring-2 focus:ring-brand'
const label = 'mb-1 block text-xs font-bold tracking-wide text-muted uppercase'
const ways = computed(() => {
  const login = { name: 'login', text: 'I already have an account' }
  if (!device.status?.canRegister) return [login]
  const register = { name: 'register', text: 'Create an account' }
  // After a setup code, logging in comes first: a new account by mistake would take the owner's place.
  return setup.value ? [login, register] : [register, login]
})
const secondary = 'block w-full rounded bg-composer py-2.5 text-center font-medium text-body hover:opacity-90'
const primary = 'block w-full rounded bg-brand py-2.5 text-center font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50'
</script>

<template>
  <div class="flex min-h-full items-center justify-center bg-main p-6">
    <div class="w-full max-w-md rounded-lg bg-floating p-8 shadow-xl">
      <template v-if="done">
        <h1 class="mb-1 text-2xl font-semibold text-header">This device is connected</h1>
        <p class="mb-6 text-sm text-muted">
          <template v-if="setup">
            The first account in becomes the owner of this server.
            <strong class="text-body">If you have used Mist on this server before, log in with that account.</strong>
          </template>
          <template v-else>Now log in, or create your account.</template>
        </p>
        <div class="flex flex-col gap-3">
          <RouterLink v-for="(way, i) in ways" :key="way.name" :to="{ name: way.name, query: next }" :class="i ? secondary : primary">
            {{ way.text }}
          </RouterLink>
        </div>
      </template>

      <template v-else>
        <h1 class="mb-1 text-2xl font-semibold text-header">{{ !setup ? 'Connect to Mist' : hasOwner ? 'Get back into the Owner account' : 'Set up Mist' }}</h1>
        <p class="mb-6 text-sm text-muted">
          {{ setup
            ? 'Enter the 16-character setup code from the computer Mist is installed on.'
            : 'Ask the owner or an admin for a 6-digit code. It works once and runs out after 3 minutes.' }}
        </p>
        <p v-if="setup && hasOwner" class="mb-6 text-sm text-danger">
          This disconnects all the Owner's other devices, also the Mist app. To add a device, use a 6-digit code instead.
        </p>
        <form class="space-y-4" @submit.prevent="submit">
          <label class="block">
            <span :class="label">{{ setup ? 'Setup code' : 'Code' }}</span>
            <input
              v-model="code" name="code" type="text" required autofocus spellcheck="false"
              autocomplete="one-time-code" :inputmode="setup ? 'text' : 'numeric'" maxlength="24"
              :class="[input, 'text-center font-mono text-xl tracking-widest uppercase']"
            />
          </label>
          <label class="block">
            <span :class="label">Name of this device</span>
            <input v-model="name" name="device" type="text" maxlength="40" :class="input" />
            <span class="mt-1 block text-xs text-muted">The owner sees this name in their list of devices.</span>
          </label>
          <p v-if="mixedUp" class="text-sm text-danger" role="status">
            That's a setup code. You need a 6-digit code, made in the Mist app under Connect a friend.
          </p>
          <p v-if="error" class="text-sm text-danger" role="alert">{{ error }}</p>
          <button type="submit" :disabled="!complete || busy" :class="primary">{{ busy ? 'Connecting…' : 'Connect' }}</button>
        </form>
        <button type="button" class="mt-4 text-sm text-brand hover:underline" @click="swap">
          {{ setup ? 'I have a 6-digit code' : hasOwner ? 'Lost access to the Owner account?' : 'I have a setup code' }}
        </button>
      </template>
    </div>
  </div>
</template>
