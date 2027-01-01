// The real page, stores and SignalR client, over a real WebSocket to mistServer.ts, through a relay that can lose the network.
// Fake: only the voice server and the microphone. There is no layout here, so "phone" means: the panel is in the drawer.
import { performance } from 'node:perf_hooks'
import timers from 'node:timers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'

import App from '@/App.vue'
import { watchAccess } from '@/lib/access'
import { setAccessToken } from '@/lib/api'
import { disconnectGateway, onGatewayEvent } from '@/lib/gateway'
import { watchSession } from '@/lib/session'
import appRouter from '@/router'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useVoiceStore } from '@/stores/voice'
import { startServer } from './mistServer'

// Under Node the client takes whole addresses only. Nothing else of it is changed.
vi.mock('@microsoft/signalr', async (orig) => {
  const real = await orig<typeof import('@microsoft/signalr')>()
  return {
    ...real,
    HubConnectionBuilder: class extends real.HubConnectionBuilder {
      override withUrl(url: string, options?: unknown) { return super.withUrl(new URL(url, location.href).href, options as never) }
    },
  }
})
const room = vi.hoisted(() => ({
  on: () => room, disconnect: vi.fn<() => Promise<void>>(async () => undefined), remoteParticipants: new Map(),
  localParticipant: { sid: 'me', identity: 'me', permissions: { canPublish: true, canSubscribe: true }, getTrackPublication: () => undefined, setMicrophoneEnabled: async () => undefined },
}))
vi.mock('@/lib/livekit', () => ({ joinVoiceChannel: async () => room }))
vi.mock('@/lib/mic', () => ({ startMic: async () => null }))

declare const jsdom: { reconfigure: (o: { url: string }) => void }
let server: Awaited<ReturnType<typeof startServer>>
let page: VueWrapper
let router: Router
let speed: number

const find = (sel: string): HTMLElement | null => document.querySelector(sel)
/** In the page's time. */
const wait = (ms: number): Promise<void> => new Promise((done) => timers.setTimeout(done, ms / speed))
/** How long it took, in the page's time; fails after `ms`. */
async function until(ok: () => unknown, ms: number, what = 'this'): Promise<number> {
  const from = performance.now()
  const took = (): number => (performance.now() - from) * speed
  while (!ok()) {
    if (took() > ms) throw new Error(`${what} did not happen within ${ms} ms`)
    await new Promise((done) => timers.setTimeout(done, 5))
  }
  return took()
}
const online = (): void => void window.dispatchEvent(new Event('online'))
const ringing = (): HTMLElement | null => find('[data-ring]')
/** The server doesn't notice at once that a connection went silent, so it can have more than one. */
const connected = (): boolean => server.state.hubs.size > 0 && !useGuildsStore().lost
const at = () => router.currentRoute.value.name

const MOUSE = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']
const FINGER = ['pointerdown', 'touchstart', 'pointerup', 'touchend', 'mousedown', 'mouseup', 'click']
/** As a browser does it: no click if the button went away between pressing and letting go. */
async function press(sel: string, by = MOUSE): Promise<void> {
  const el = find(sel)
  if (!el) throw new Error(`no ${sel}`)
  for (const type of by) {
    if (!el.isConnected) return
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
    await wait(0)
  }
}

async function open(path = '/', faster = 1): Promise<void> {
  speed = faster
  server = await startServer(speed)
  jsdom.reconfigure({ url: server.url })
  if (speed !== 1) {
    vi.stubGlobal('setTimeout', (fn: () => void, ms = 0, ...args: []) => timers.setTimeout(fn, ms / speed, ...args))
    vi.stubGlobal('setInterval', (fn: () => void, ms = 0, ...args: []) => timers.setInterval(fn, ms / speed, ...args))
    vi.stubGlobal('clearTimeout', timers.clearTimeout)
    vi.stubGlobal('clearInterval', timers.clearInterval)
  }
  const real = globalThis.fetch
  vi.stubGlobal('fetch', (p: string, o?: RequestInit) => real(new URL(p, server.url), o && { method: o.method, headers: o.headers, body: o.body }))
  const pinia = createPinia()
  setActivePinia(pinia)
  router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
  watchAccess(router)
  watchSession(router)
  await useAuthStore().bootstrap() // as the guard in router/index.ts does
  await router.push(path)
  page = mount(App, { global: { plugins: [pinia, router] }, attachTo: document.body })
  await until(() => connected() && find('[data-user-panel]'), 5000 * speed, 'connecting')
  // HomeView asks for the friends 300 ms after that. During a break this request would notice what the connection has to notice.
  await wait(400)
}

beforeEach(() => {
  localStorage.clear()
  room.disconnect.mockClear()
})
afterEach(async () => {
  useVoiceStore().leave()
  page.unmount()
  await disconnectGateway()
  setAccessToken(null)
  server.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('the menus next to your name', () => {
  const NAME = 'button[title="Change your status"]'
  const STATUS = '[aria-label="Your status"]'
  const shown = () => find('[data-user-panel] [data-status]')!.textContent
  const escape = async (on: Element): Promise<void> => {
    on.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await wait(0)
  }

  it.each([['mouse', 'PC'], ['finger', 'PC'], ['mouse', 'phone'], ['finger', 'phone']])('A1: Do Not Disturb and back to Online, with the %s, on a %s', async (by, size) => {
    const how = by === 'mouse' ? MOUSE : FINGER
    vi.stubGlobal('innerWidth', size === 'phone' ? 360 : 1280)
    await open()
    if (size === 'phone') await press('[aria-label="Open navigation menu"]', how)
    for (const [choice, words] of [['DoNotDisturb', 'Do Not Disturb'], ['Online', 'Online']] as const) {
      await press(NAME, how)
      expect(find(STATUS)).not.toBeNull()
      await press(`[data-choice=${choice}]`, how)
      await until(() => server.state.status === choice, 1000, `asking the server for ${choice}`)
      await until(() => shown() === words, 1000, `showing ${words}`)
      expect(find(STATUS)).toBeNull()
    }
    expect(server.state.told).toEqual([['PresenceUpdate', 'DoNotDisturb', null], ['PresenceUpdate', 'Online', null]])
  })

  it('A2: the status menu closes with your name again, with Escape wherever the keyboard is, and with a click elsewhere', async () => {
    await open()
    await press(NAME)
    await press(NAME)
    expect(find(STATUS)).toBeNull()
    for (const on of [() => document.activeElement!, () => document.body]) {
      await press(NAME)
      expect(find(STATUS)).not.toBeNull()
      await escape(on())
      expect(find(STATUS)).toBeNull()
      expect(document.activeElement).toBe(find(NAME))
    }
    await press(NAME)
    await press('h1')
    expect(find(STATUS)).toBeNull()
    expect(server.state.told).toEqual([])
  })

  it('A2: the microphone and headphone menus work as before, one menu at a time', async () => {
    await open()
    const MIC = '[title="Input settings"]'
    const EARS = '[title="Output settings"]'
    const menus = () => [...document.querySelectorAll('[data-user-panel] [role=menu]')].map((m) => m.getAttribute('aria-label') ?? /(In|Out)put Device/.exec(m.textContent)?.[0])
    for (const [button, name] of [[MIC, 'Input Device'], [EARS, 'Output Device']] as const) {
      await press(button)
      expect(menus()).toEqual([name])
      await press('[data-user-panel] [role=menu] [role=menuitem]') // opens the list of devices, and stays open
      await press('[data-user-panel] [role=menuitemradio]')
      expect(menus()).toEqual([name])
      await press(button)
      expect(menus()).toEqual([])
      await press(button)
      await escape(document.body)
      expect(menus()).toEqual([])
      await press(button)
      await press('h1')
      expect(menus()).toEqual([])
    }
    await press(MIC)
    await press(EARS)
    expect(menus()).toEqual(['Output Device'])
    await press(NAME)
    expect(menus()).toEqual(['Your status'])
    await press(MIC)
    expect(menus()).toEqual(['Input Device'])
  })
})

describe('a call while the network was gone', () => {
  it.each(['cut', 'silent'] as const)('A4: rings within 2 s when the browser says "online", for the time that is left (connection: %s)', async (how) => {
    await open()
    server.down(how)
    await wait(3200) // the page has tried at 0, 1 and 3 s, and would not do so again before 8 s
    server.ring()
    await wait(200)
    expect(ringing()).toBeNull()
    server.up()
    online()
    await until(ringing, 2000, 'the ring')
    expect(server.left()).toBeGreaterThan(25_000)
  })

  it('A4: rings also when the browser says nothing, because the page tries every 5 s', async () => {
    await open()
    server.down('cut')
    await wait(3200) // 0, 1 and 3 s are over; it used to wait until 12 s from here
    server.ring()
    server.up()
    expect(await until(ringing, 15_000, 'the ring')).toBeLessThan(6500)
    expect(server.left()).toBeGreaterThan(20_000)
  }, 20_000)

  it.each([0, 9000])('A4: rings within 15 s when the browser says nothing and the connection only went silent, %s ms after connecting', async (ms) => {
    await open('/', 5)
    await wait(ms)
    server.down('silent')
    server.ring()
    await wait(500)
    server.up()
    expect(await until(ringing, 20_000, 'the ring')).toBeLessThan(15_000)
  }, 15_000)

  it('A4, A5: stops when the time of the server is over, and does not ring when the network comes back after that', async () => {
    await open('/', 10)
    server.down('cut')
    await wait(10_000)
    server.ring()
    await wait(15_000)
    server.up()
    online()
    await until(ringing, 5000, 'the ring')
    const late = server.left()
    expect(late).toBeGreaterThan(5000)
    const took = await until(() => !ringing(), 20_000, 'the end')
    expect(Math.abs(took - late)).toBeLessThan(2500)

    server.down('cut')
    server.ring()
    await wait(31_000)
    server.up()
    online()
    await until(connected, 5000, 'connecting')
    await wait(3000)
    expect(ringing()).toBeNull()
  }, 20_000)
})

describe('the login when the network is back', () => {
  it.each([['the page knows that the pass is old', 20], ['the page takes it for good', 0]])('A6: connects again by itself with an expired pass (%s)', async (_, minutes) => {
    await open()
    const before = server.state.refreshes
    server.down('cut')
    await wait(200)
    server.state.pass++
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + minutes * 60_000 })
    server.up()
    online()
    await until(connected, 4000, 'connecting')
    expect(server.state.refreshes).toBe(before + 1)
    expect(at()).toBe('home')
  })

  it('A6: goes to the sign-in page when the login was ended', async () => {
    await open()
    server.down('cut')
    await wait(200)
    server.state.pass++
    server.state.refresh = 401
    server.up()
    online()
    await until(() => at() === 'login', 4000, 'the sign-in page')
    expect(useAuthStore().user).toBeNull()
    const tried = server.state.refused
    await wait(1500)
    expect(server.state.refused).toBe(tried)
  })

  it('A6: signs nobody out while the server can not be reached or is broken, also with an expired pass', async () => {
    await open('/', 5)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 20 * 60_000 })
    server.down('cut')
    await wait(12_000)
    expect([at(), useAuthStore().user?.id, find('[data-user-panel] [data-status]')!.textContent]).toEqual(['home', 'me', 'Reconnecting…'])
    server.state.pass++
    server.state.refresh = 503
    server.up()
    await wait(12_000)
    expect([at(), useAuthStore().user?.id]).toEqual(['home', 'me'])
    server.state.refresh = 200
    await until(connected, 10_000, 'connecting')
  }, 20_000)
})

it('A7: after several breaks each notice arrives once, missed messages are there, typed text stays and the call goes on', async () => {
  await open('/messages/p1')
  await until(() => find('textarea[name=message]'), 2000, 'the conversation')
  const voice = useVoiceStore()
  await voice.join('p1')
  const box = find('textarea[name=message]') as HTMLTextAreaElement
  box.value = 'half a sent'
  box.dispatchEvent(new Event('input'))
  const heard = vi.fn<(p: unknown) => void>()
  onGatewayEvent('presence.updated', heard)
  for (const [n, how] of (['cut', 'silent', 'cut'] as const).entries()) {
    server.down(how)
    await wait(300)
    server.message(`missed ${n}`)
    server.up()
    online()
    await until(() => page.text().includes(`missed ${n}`) && connected(), 4000, 'the missed message')
    heard.mockClear()
    server.all('presence.updated', { userId: 'ann', presence: 'Idle', customStatusText: null })
    server.message(`after ${n}`)
    await until(() => page.text().includes(`after ${n}`), 2000, 'the new message')
    expect(heard).toHaveBeenCalledTimes(1)
  }
  expect(page.findAll('[data-message]')).toHaveLength(6)
  expect(find('textarea[name=message]')).toBe(box)
  expect(box.value).toBe('half a sent')
  expect([voice.status, voice.channelId, room.disconnect.mock.calls.length]).toEqual(['connected', 'p1', 0])
}, 20_000)

describe('the end', () => {
  it.each(['while connected', 'during a break'])('A8: a device that was removed %s ends on the code page', async (when) => {
    await open()
    if (when === 'while connected') server.removeDevice()
    else {
      server.down('cut')
      await wait(200)
      server.removeDevice()
      server.up()
      online()
    }
    await until(() => at() === 'connect', 4000, 'the code page')
    expect(page.text()).toContain('This device was removed.')
    await wait(300)
    const tried = server.state.refused
    await wait(1500)
    expect([server.state.refused, server.state.hubs.size]).toEqual([tried, 0])
  })

  it.each([['while connected', null], ['during a break', 'p1']])('A8: signing out %s leaves no connection', async (when, lastTold) => {
    await open('/messages/p1')
    await useVoiceStore().join('p1')
    await until(() => server.state.told.length, 1000, 'telling the server of the call')
    if (when === 'during a break') {
      server.down('cut')
      await wait(200)
    }
    const { opened } = server.state
    await useAuthStore().forget()
    await until(() => server.state.hubs.size === 0, 1000, 'closing')
    // If it can, it still says that it left the call.
    expect(server.state.told.slice(-1)[0]!.slice(0, 2)).toEqual(['VoiceStateUpdate', lastTold])
    server.up()
    online()
    await wait(1500)
    expect([server.state.opened, server.state.hubs.size]).toEqual([opened, 0])
  })
})
