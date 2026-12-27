import { defineStore } from 'pinia'
import { ref } from 'vue'

const VISIBLE_MS = 8_000

/** One short message at a time, for things that happened to the user rather than because of them. */
export const useNoticesStore = defineStore('notices', () => {
  const text = ref('')
  let timer: ReturnType<typeof setTimeout> | undefined

  function show(message: string): void {
    clearTimeout(timer)
    text.value = message
    timer = setTimeout(clear, VISIBLE_MS)
  }

  function clear(): void {
    clearTimeout(timer)
    text.value = ''
  }

  return { text, show, clear }
})
