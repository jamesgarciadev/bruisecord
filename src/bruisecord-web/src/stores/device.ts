import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import { api, ApiError, type PairingStatus } from '@/lib/api'

const OPEN: PairingStatus = { required: false, paired: false, deviceId: null, needsSetup: false, canRegister: true }

/** Whether this browser or app was let in on this server with a code. The cookie itself is out of reach for the page. */
export const useDeviceStore = defineStore('device', () => {
  const status = ref<PairingStatus>(OPEN)
  const loaded = ref(false)
  /** The server doesn't talk to us before we enter a code. */
  const locked = computed(() => status.value.required && !status.value.paired)

  /** Keeps what we knew if the server can't be reached; the next page asks again. */
  async function load(): Promise<void> {
    try {
      status.value = await api.pairingStatus()
      loaded.value = true
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) loaded.value = true // a server from before codes existed
    }
  }

  async function pair(code: string, name: string): Promise<void> {
    await api.pair(code, name)
    await load()
  }

  function lost(): void {
    status.value = { ...status.value, required: true, paired: false, deviceId: null, canRegister: false }
  }

  return { status, loaded, locked, load, pair, lost }
})
