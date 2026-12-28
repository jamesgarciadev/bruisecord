<script setup lang="ts">
// Owner and Admins: a code that lets one friend's device in.
import { computed, onMounted, onUnmounted, ref } from 'vue'

import { api, type PairingCodeDto } from '@/lib/api'

const live = ref<PairingCodeDto | null>(null)
const now = ref(Date.now())
const busy = ref(false)
const error = ref('')
const used = ref(false)

const left = computed(() => (live.value ? Math.max(0, Math.ceil((Date.parse(live.value.expiresAt) - now.value) / 1000)) : 0))
const clock = computed(() => `${Math.floor(left.value / 60)}:${String(left.value % 60).padStart(2, '0')}`)
const shown = computed(() => (live.value && left.value > 0 ? live.value.code : ''))
const address = location.origin

/** Also tells whether the friend got in: a used code is gone before its time. */
async function look(): Promise<void> {
  const before = shown.value
  const found = (await api.pairingCode()) ?? null
  if (busy.value) return // a new one is being made meanwhile
  if (!found && before && shown.value) used.value = true
  live.value = found
}

async function make(): Promise<void> {
  busy.value = true
  error.value = ''
  used.value = false
  try {
    live.value = await api.newPairingCode()
    now.value = Date.now()
  } catch (e) {
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  } finally {
    busy.value = false
  }
}

let ticks = 0
const timer = setInterval(() => {
  now.value = Date.now()
  if (++ticks % 3 === 0 && shown.value && !busy.value) look().catch(() => {}) // tries again in 3 seconds
}, 1000)
onMounted(() => look().catch((e: unknown) => (error.value = e instanceof Error ? e.message : 'Could not load your code.')))
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <section class="space-y-4 text-sm text-body">
    <p class="text-muted">
      Your friend opens <strong class="text-body">{{ address }}</strong> and enters the code. It connects one device and lets
      them create one account. It works once and runs out after 3 minutes.
    </p>
    <div v-if="shown" class="rounded-lg border border-white/5 bg-black/20 p-6 text-center">
      <p data-code class="font-mono text-4xl font-semibold tracking-[0.3em] text-header">{{ shown }}</p>
      <p class="mt-2 text-muted">Runs out in {{ clock }}</p>
    </div>
    <p v-else-if="used" class="text-status-online" role="status">The code was used: the device is connected.</p>
    <p v-else-if="live" class="text-muted" role="status">The code has run out.</p>
    <p v-if="error" class="text-danger" role="alert">{{ error }}</p>
    <div class="flex items-center gap-3">
      <button
        class="rounded bg-brand px-4 py-1.5 font-medium text-white transition-opacity hover:opacity-80 disabled:opacity-50"
        :disabled="busy" @click="make"
      >
        {{ shown ? 'Make a new code' : 'Make a code' }}
      </button>
      <span v-if="shown" class="text-xs text-muted">The current code stops working.</span>
    </div>
  </section>
</template>
