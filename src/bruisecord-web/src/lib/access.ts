import type { Router } from 'vue-router'

import { onAccessLost } from '@/lib/api'
import { onGatewayDropped } from '@/lib/gateway'
import { useAuthStore } from '@/stores/auth'
import { useDeviceStore } from '@/stores/device'
import { useGuildsStore } from '@/stores/guilds'
import { useNoticesStore } from '@/stores/notices'
import { useRingsStore } from '@/stores/rings'

/** Leaves the app when the server stops accepting this device or this login, also while nobody is clicking. */
export function watchAccess(router: Router): void {
  const auth = useAuthStore()
  const device = useDeviceStore()
  const notices = useNoticesStore()
  const guilds = useGuildsStore()
  const rings = useRingsStore()

  async function leave(name: 'connect' | 'login', why: string): Promise<void> {
    const from = router.currentRoute.value
    const wasIn = auth.isAuthenticated
    if (from.name === name) return
    await auth.forget()
    if (wasIn) notices.show(why)
    await router.push({ name, query: from.meta.requiresAuth ? { redirect: from.fullPath } : {} })
  }

  const deviceLost = (): Promise<void> => {
    device.lost()
    return leave('connect', 'This device was removed. Ask for a new code to connect it again.')
  }
  onAccessLost((what) => void (what === 'device' ? deviceLost() : leave('login', 'You were signed out.')))
  onGatewayDropped(async () => {
    guilds.lost = true
    rings.clear() // here and not at the next `ready`: a new ring can arrive before that
    await device.load()
    if (device.locked) await deviceLost()
  })
}
