import { defineStore } from 'pinia'
import { ref } from 'vue'

const VISIBLE_MS = 8_000

export interface NoticeAction { label: string; run: () => void }

/** One short message at a time, for things that happened to the user rather than because of them. */
export const useNoticesStore = defineStore('notices', () => {
  const text = ref('')
  const action = ref<NoticeAction | null>(null)
  let timer: ReturnType<typeof setTimeout> | undefined

  /** With an action it stays until it is used, dismissed or replaced. */
  function show(message: string, act: NoticeAction | null = null): void {
    clear()
    text.value = message
    action.value = act
    if (!act) timer = setTimeout(clear, VISIBLE_MS)
  }

  function clear(): void {
    clearTimeout(timer)
    text.value = ''
    action.value = null
  }

  function act(): void {
    const run = action.value?.run
    clear()
    run?.()
  }

  return { text, action, show, act, clear }
})
