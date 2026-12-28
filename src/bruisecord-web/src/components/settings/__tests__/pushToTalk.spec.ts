import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import VoiceSettingsPane from '@/components/settings/VoiceSettingsPane.vue'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('is only in the Windows app', () => {
  expect(mount(VoiceSettingsPane).text()).not.toContain('Push-to-talk')
})

it('shows the key and only asks the app to open its window', async () => {
  const sent: string[] = []
  let listener: (e: { data: unknown }) => void = () => undefined
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Edg/159 MistWindows/1')
  vi.stubGlobal('chrome', {
    webview: { postMessage: (m: string) => sent.push(m), addEventListener: (_: string, l: typeof listener) => (listener = l) },
  })
  const w = mount(VoiceSettingsPane)
  const button = () => w.findAll('button').find((b) => /key/.test(b.text()))!
  expect(button().text()).toBe('Choose a key')
  listener({ data: { type: 'push-to-talk', on: true, key: 'Mouse 4' } })
  await w.vm.$nextTick()
  expect(w.text()).toContain('hold Mouse 4 to talk')
  await button().trigger('click')
  expect(sent).toEqual(['key-window'])
})
