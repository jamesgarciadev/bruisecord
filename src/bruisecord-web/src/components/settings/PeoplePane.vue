<script setup lang="ts">
// Owner only: everyone on this server, their devices and saved addresses.
import { computed, onMounted, ref } from 'vue'

import { api, type InstanceOverview } from '@/lib/api'
import { useDeviceStore } from '@/stores/device'

type Account = InstanceOverview['accounts'][number]
type Device = InstanceOverview['devices'][number]
type Address = InstanceOverview['addresses'][number]

const mine = useDeviceStore()
const all = ref<InstanceOverview | null>(null)
const busy = ref(false)
const error = ref('')

const nameOf = (a: Account): string => a.displayName || a.username
const byId = computed(() => new Map(all.value?.accounts.map((a) => [a.id, a])))
const devicesOf = (a: Account): Device[] => all.value!.devices.filter((d) => d.accountIds.includes(a.id))
/** Newest first. The same address can be there once per device. */
const addressesOf = (a: Account): Address[] => {
  const seen = new Set<string>()
  return all.value!.addresses.filter((x) => x.userId === a.id && !seen.has(x.address) && seen.add(x.address))
}
const unused = computed(() => all.value?.devices.filter((d) => !d.accountIds.length) ?? [])
const addressesOn = (d: Device): Address[] => all.value!.addresses.filter((x) => x.deviceId === d.id)
const when = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never'
const pairedBy = (d: Device): string => {
  const by = d.pairedById && byId.value.get(d.pairedById)
  return by ? `code from ${nameOf(by)}` : 'setup code'
}

async function load(): Promise<void> {
  all.value = await api.instance()
}

/** Does it, then shows what the server has now, also after a failure. */
async function change(what: () => Promise<void>): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    await what()
  } catch (e) {
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  }
  await load().catch(() => {})
  busy.value = false
}

const setRole = (a: Account, e: Event): Promise<void> => {
  const role = (e.target as HTMLSelectElement).value as 'Admin' | 'Member'
  return change(() => api.changeAccount(a.id, { role }))
}

function setDisabled(a: Account): void {
  if (!a.disabled && !window.confirm(`Disable ${nameOf(a)}?\n\nThey are signed out everywhere at once, also from a call, and can't log in until you enable the account again.`)) return
  void change(() => api.changeAccount(a.id, { disabled: !a.disabled }))
}

function removeDevice(d: Device): void {
  const people = d.accountIds.map((id) => byId.value.get(id)).filter((a) => a !== undefined).map(nameOf).join(', ')
  const note = d.id === mine.status.deviceId ? '\n\nThis is the device you are using now.' : ''
  if (!window.confirm(`Remove "${d.name}"${people ? ` (${people})` : ''}?\n\nIt is cut off at once, also from a call, and needs a new code to connect again.${note}`)) return
  void change(() => api.removeDevice(d.id))
}

onMounted(() => change(async () => {}))

const small = 'rounded bg-composer px-3 py-1 text-xs font-medium transition-opacity hover:opacity-80 disabled:opacity-50'
</script>

<template>
  <div class="space-y-4 text-sm text-body">
    <p class="text-muted">Only you can see this page. Addresses are deleted after 90 days.</p>
    <p v-if="error" class="text-danger" role="alert">{{ error }}</p>
    <p v-if="!all && !busy" class="text-muted">Could not load this page. <button class="text-brand hover:underline" @click="change(async () => {})">Try again</button></p>

    <template v-if="all">
      <section v-for="a in all.accounts" :key="a.id" :data-account="a.username" class="rounded-lg border border-white/5 bg-black/20 p-4">
        <div class="flex flex-wrap items-center gap-3">
          <span class="min-w-0 flex-1">
            <span class="block truncate font-semibold text-header">
              {{ nameOf(a) }} <span class="font-normal text-muted">@{{ a.username }}</span>
              <span v-if="a.disabled" class="ml-1 text-danger">disabled</span>
            </span>
            <span class="block text-xs text-muted">Last seen {{ when(a.lastSeenAt) }}</span>
          </span>
          <span v-if="a.role === 'Owner'" class="text-muted">Owner</span>
          <template v-else>
            <select
              :value="a.role" :disabled="busy" :aria-label="`Role of ${nameOf(a)}`"
              class="rounded bg-composer px-2 py-1 text-body focus:outline-none focus:ring-2 focus:ring-brand"
              @change="setRole(a, $event)"
            >
              <option value="Admin">Admin</option>
              <option value="Member">Member</option>
            </select>
            <button :class="[small, a.disabled ? 'text-body' : 'text-danger']" :disabled="busy" @click="setDisabled(a)">
              {{ a.disabled ? 'Enable' : 'Disable' }}
            </button>
          </template>
        </div>

        <ul v-if="devicesOf(a).length" class="mt-3 space-y-2">
          <li v-for="d in devicesOf(a)" :key="d.id" :data-device="d.id" class="flex items-center gap-3">
            <span class="min-w-0 flex-1">
              <span class="block truncate">{{ d.name }}<span v-if="d.id === mine.status.deviceId" class="text-status-online"> · this device</span></span>
              <span class="block text-xs text-muted">{{ d.type }} · last used {{ when(d.lastUsedAt) }} · connected {{ when(d.pairedAt) }} with a {{ pairedBy(d) }}</span>
            </span>
            <button :class="[small, 'text-danger']" :disabled="busy" @click="removeDevice(d)">Remove</button>
          </li>
        </ul>
        <p v-else class="mt-3 text-xs text-muted">No connected devices.</p>

        <details v-if="addressesOf(a).length" class="mt-3 text-xs text-muted">
          <summary class="cursor-pointer">Addresses ({{ addressesOf(a).length }})</summary>
          <ul class="mt-1 space-y-0.5">
            <li v-for="x in addressesOf(a)" :key="x.address"><span class="font-mono text-body">{{ x.address }}</span> · {{ when(x.lastAt) }}</li>
          </ul>
        </details>
      </section>

      <section v-if="unused.length" data-unused class="rounded-lg border border-white/5 bg-black/20 p-4">
        <h2 class="font-semibold text-header">Connected, but nobody has logged in yet</h2>
        <ul class="mt-3 space-y-2">
          <li v-for="d in unused" :key="d.id" :data-device="d.id" class="flex items-center gap-3">
            <span class="min-w-0 flex-1">
              <span class="block truncate">{{ d.name }}</span>
              <span class="block text-xs text-muted">{{ d.type }} · connected {{ when(d.pairedAt) }} with a {{ pairedBy(d) }} · {{ addressesOn(d).map((x) => x.address).join(', ') || 'no saved address' }}</span>
            </span>
            <button :class="[small, 'text-danger']" :disabled="busy" @click="removeDevice(d)">Remove</button>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>
