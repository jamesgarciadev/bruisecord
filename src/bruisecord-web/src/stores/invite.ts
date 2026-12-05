import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * Transient state for the in-app invite dialog.
 * The router guard forwards signed-in /invite/:code visits to /?invite=CODE,
 * and App.vue calls open(code) to pop the dialog over the interface.
 */
export const useInviteStore = defineStore('invite', () => {
  const code = ref<string | null>(null)

  function open(c: string): void {
    code.value = c
  }

  function close(): void {
    code.value = null
  }

  return { code, open, close }
})
