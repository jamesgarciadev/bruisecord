import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

import { api, setAccessToken, type PublicUser } from '@/lib/api'
import { disconnectGateway, gateway } from '@/lib/gateway'
import { useNoticesStore } from '@/stores/notices'

export const useAuthStore = defineStore('auth', () => {
  const user = ref<PublicUser | null>(null)
  const initialized = ref(false)
  const busy = ref(false)
  const error = ref<string | null>(null)

  const isAuthenticated = computed(() => user.value !== null)

  function setError(err: unknown, fallback: string): void {
    const anyErr = err as { status?: number; message?: string; detail?: { errors?: Record<string, string[]> } }
    if (anyErr?.detail?.errors) {
      // RFC7807 validation payload: flatten first message per field
      error.value = Object.values(anyErr.detail.errors).flat().join(' ')
    } else if (anyErr?.status === 429) {
      error.value = 'Too many attempts — please wait a moment.'
    } else {
      error.value = anyErr?.message ?? fallback
    }
  }

  /** Called once at app start: try the httpOnly refresh cookie to restore a session. */
  async function bootstrap(): Promise<void> {
    if (initialized.value) return
    initialized.value = true
    try {
      const result = await api.post<{ user: PublicUser; accessToken: string; expiresAt: string }>(
        '/api/auth/refresh',
      )
      setAccessToken(result.accessToken)
      user.value = result.user
    } catch {
      setAccessToken(null)
      user.value = null
    }
  }

  async function login(identifier: string, password: string): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const result = await api.login(identifier, password)
      setAccessToken(result.accessToken)
      user.value = result.user
      // NOTE: the gateway is connected by the guilds store (handlers must be
      // subscribed before the `ready` event fires), not here.
    } catch (err) {
      setError(err, 'Login failed.')
      throw err
    } finally {
      busy.value = false
    }
  }

  async function register(body: {
    email: string
    username: string
    displayName?: string | null
    password: string
    dateOfBirth: string
    agreeTerms: boolean
    inviteCode?: string | null
  }): Promise<void> {
    busy.value = true
    error.value = null
    try {
      const result = await api.register(body)
      setAccessToken(result.accessToken)
      user.value = result.user
    } catch (err) {
      setError(err, 'Registration failed.')
      throw err
    } finally {
      busy.value = false
    }
  }

  async function logout(): Promise<void> {
    try {
      await api.logout()
    } catch {
      /* cookie may already be gone — still clear local state */
    }
    await forget()
  }

  /** Signed out here, whatever the server thinks. */
  async function forget(): Promise<void> {
    setAccessToken(null)
    user.value = null
    await disconnectGateway()
  }

  /** Replace the cached user after a profile edit. Not the status: that answer can be older than the last notice about it. */
  function setUser(u: PublicUser): void { user.value = { ...u, status: user.value?.status ?? u.status } }

  /** Asks the server. What shows changes with its notice (`statusUpdated`), in all our windows at once. */
  async function setStatus(status: string): Promise<void> {
    try {
      await gateway.presenceUpdate(status)
    } catch {
      useNoticesStore().show("Couldn't change your status.")
    }
  }

  /** §8.2 user.status.updated, also sent once after every `ready`. */
  function statusUpdated(status: string): void {
    if (user.value) user.value.status = status
  }

  return { user, initialized, busy, error, isAuthenticated, bootstrap, login, register, logout, forget, setUser, setStatus, statusUpdated }
})
