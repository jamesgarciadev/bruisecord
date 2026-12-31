// Choosing Online or Do Not Disturb from your own avatar and name. Only the connection and the call are fake.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import NoticeToast from '@/components/moderation/NoticeToast.vue'
import UserPanel from '@/components/UserPanel.vue'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'

const h = vi.hoisted(() => ({
  handlers: new Map<string, (p: unknown) => void>(),
  asked: [] as string[],
  answer: (() => Promise.resolve()) as () => Promise<void>,
}))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h,
  disconnectGateway: async () => undefined,
  gateway: {
    presenceUpdate: (status: string) => {
      h.asked.push(status)
      return h.answer()
    },
  },
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    h.handlers.set(name, fn)
    return () => h.handlers.delete(name)
  },
}))
vi.mock('@/stores/voice', () => ({ useVoiceStore: () => ({ status: 'idle', participants: [] }) }))

enableAutoUnmount(afterEach)

beforeEach(() => {
  setActivePinia(createPinia())
  h.handlers.clear()
  h.asked = []
  h.answer = () => Promise.resolve()
})

/** What the server tells every window of the account. */
async function confirm(status: string): Promise<void> {
  h.handlers.get('user.status.updated')!({ status })
  await flushPromises()
}

async function open(status = 'Online') {
  useAuthStore().user = { id: 'me', username: 'james', displayName: 'James', status } as never
  await useGuildsStore().start()
  const Page = { components: { UserPanel, NoticeToast }, template: '<div><p id="elsewhere">x</p><UserPanel /><NoticeToast /></div>' }
  const w = mount(Page, { global: { stubs: { VoiceDeviceMenu: true } }, attachTo: document.body })
  const button = w.get('button[title="Change your status"]')
  return {
    w,
    button,
    menu: () => w.find('[role=menu]').exists(),
    items: () => w.findAll('[role=menuitemradio]'),
    checked: () => w.findAll('[role=menuitemradio]').filter((i) => i.attributes('aria-checked') === 'true').map((i) => i.attributes('data-choice')),
    choose: async (choice: string) => {
      await w.get(`[data-choice=${choice}]`).trigger('click')
      await flushPromises()
    },
    press: async (key: string) => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
      await flushPromises()
    },
    focused: () => (document.activeElement as HTMLElement).dataset.choice,
    shown: () => [w.get('[data-status]').text(), w.get('[data-dot]').classes().find((c) => c.startsWith('bg-'))],
  }
}

describe('your own status', () => {
  it('offers both, and checks the one that is active', async () => {
    const { button, menu, items, checked, w } = await open()
    expect(button.text()).toContain('James')
    expect(menu()).toBe(false)
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    expect(items().map((i) => i.attributes('data-choice'))).toEqual(['Online', 'DoNotDisturb'])
    expect(w.get('[role=menu]').text()).toContain("Calls don't ring. Others see the red dot.")
    expect(checked()).toEqual(['Online'])
    await confirm('DoNotDisturb') // chosen in another window
    expect(checked()).toEqual(['DoNotDisturb'])
  })

  it('asks the server once, and shows it only when the server confirms', async () => {
    const { button, menu, checked, choose, shown } = await open()
    await button.trigger('click')
    await choose('DoNotDisturb')
    expect(h.asked).toEqual(['DoNotDisturb'])
    expect(menu()).toBe(false)
    expect(shown()).toEqual(['Online', 'bg-status-online'])
    await confirm('DoNotDisturb')
    expect(shown()).toEqual(['Do Not Disturb', 'bg-status-dnd'])
    await button.trigger('click')
    expect(checked()).toEqual(['DoNotDisturb'])
    await choose('Online')
    expect(h.asked).toEqual(['DoNotDisturb', 'Online'])
    expect(shown()).toEqual(['Do Not Disturb', 'bg-status-dnd'])
    await confirm('Online')
    expect(shown()).toEqual(['Online', 'bg-status-online'])
  })

  it('says so when it fails, and nothing changes', async () => {
    const { w, button, choose, shown } = await open()
    h.answer = () => Promise.reject(new Error('An unexpected error occurred invoking PresenceUpdate'))
    await button.trigger('click')
    await choose('DoNotDisturb')
    expect(w.get('[role=status]').text()).toContain("Couldn't change your status.")
    expect(shown()).toEqual(['Online', 'bg-status-online'])
  })

  it('can not be chosen while the connection is lost', async () => {
    const { button, items, choose } = await open()
    await button.trigger('click')
    useGuildsStore().lost = true
    await flushPromises()
    expect(items().map((i) => i.attributes('aria-disabled'))).toEqual(['true', 'true'])
    await choose('DoNotDisturb')
    expect(h.asked).toEqual([])
  })

  it('closes with Escape, by clicking elsewhere and with its own button', async () => {
    const { w, button, menu, press } = await open()
    await button.trigger('click')
    await press('Escape')
    expect(menu()).toBe(false)
    expect(document.activeElement).toBe(button.element) // the keyboard goes on from there
    await button.trigger('click')
    await w.get('[role=menu]').trigger('mousedown')
    expect(menu()).toBe(true)
    await w.get('#elsewhere').trigger('mousedown')
    expect(menu()).toBe(false)
    await button.trigger('click')
    await button.trigger('mousedown') // a real click begins with this; it must not close and open again
    await button.trigger('click')
    expect(menu()).toBe(false)
    expect(h.asked).toEqual([])
  })

  it('works with the keyboard alone', async () => {
    const { button, menu, press, focused } = await open('DoNotDisturb')
    expect(button.element.tagName).toBe('BUTTON') // so Enter and Space open it
    await button.trigger('click')
    await flushPromises()
    expect(focused()).toBe('DoNotDisturb')
    await press('ArrowDown')
    expect(focused()).toBe('Online') // round and round
    await press('ArrowUp')
    expect(focused()).toBe('DoNotDisturb')
    await press('Home')
    expect(focused()).toBe('Online')
    await press('End')
    expect(focused()).toBe('DoNotDisturb')
    await press('ArrowUp')
    expect(document.activeElement!.tagName).toBe('BUTTON')
    ;(document.activeElement as HTMLElement).click() // what Enter does on a button
    await flushPromises()
    expect(h.asked).toEqual(['Online'])
    expect(document.activeElement).toBe(button.element)
    await button.trigger('click')
    await flushPromises()
    await press('Tab')
    expect(menu()).toBe(false)
  })

  it('checks neither while you are invisible', async () => {
    const { button, checked, focused } = await open('Invisible')
    await button.trigger('click')
    await flushPromises()
    expect(checked()).toEqual([])
    expect(focused()).toBe('Online')
  })

  it('is not undone by an older answer about your profile', async () => {
    const { shown } = await open()
    await confirm('DoNotDisturb')
    useAuthStore().setUser({ id: 'me', username: 'james', displayName: 'Jim', status: 'Online' } as never) // asked before the change
    await flushPromises()
    expect(useAuthStore().user!.displayName).toBe('Jim')
    expect(shown()[0]).toBe('Do Not Disturb')
  })
})
