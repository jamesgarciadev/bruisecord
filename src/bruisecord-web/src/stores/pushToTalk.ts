import { defineStore } from 'pinia'
import { ref } from 'vue'

import { inWindowsApp } from '@/lib/api'

// The Windows app (docs/phase5-clients-design.md): push-to-talk, and the menu of its icon. The app owns the key and watches
// it; the page is only told whether it is held, and can never choose it.

interface AppWindow {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (e: { data: unknown }) => void): void
}

/** Each "held" opens the mic for this long at most; the app repeats it five times a second. */
export const HELD_SECONDS = 1

export const usePushToTalkStore = defineStore('pushToTalk', () => {
  const app = inWindowsApp()
    ? (window as unknown as { chrome?: { webview?: AppWindow } }).chrome?.webview
    : undefined
  /** Null until the app has answered; the mic stays silent until then. */
  const on = ref<boolean | null>(app ? null : false)
  const keyName = ref('')
  let talk: (seconds: number) => void = () => undefined
  let menu: { mute(on: boolean): void; leave(): void } | null = null

  app?.addEventListener('message', ({ data }) => {
    const m = data as { type?: unknown; on?: unknown; key?: unknown; held?: unknown } | null
    if (m?.type === 'push-to-talk') {
      on.value = m.on !== false
      keyName.value = typeof m.key === 'string' ? m.key : ''
    } else if (m?.type === 'talk' && on.value) {
      talk(m.held === true ? HELD_SECONDS : 0)
    } else if (m?.type === 'mute') {
      menu?.mute(m.on !== false)
    } else if (m?.type === 'leave') {
      menu?.leave()
    }
  })

  return {
    inApp: !!app,
    on,
    keyName,
    /** Who opens the mic, for this many seconds from now. */
    onTalk: (fn: (seconds: number) => void): void => void (talk = fn),
    /** The app watches the key only during a call. It answers with the current setting. */
    call: (inCall: boolean): void => app?.postMessage(inCall ? 'call-on' : 'call-off'),
    /** What the menu of the app's icon does. */
    onMenu: (fns: NonNullable<typeof menu>): void => void (menu = fns),
    /** For the same menu. */
    muted: (on: boolean): void => app?.postMessage(on ? 'muted' : 'unmuted'),
    chooseKey: (): void => app?.postMessage('key-window'),
  }
})
