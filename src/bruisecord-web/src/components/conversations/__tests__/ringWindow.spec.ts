// The ring window in the real App.vue, with the real pages, stores and sound. Fake: the connection, the server's answers, the call
// itself (stores/voice.switching.test.ts has the real one) and the browser's audio. Nothing here can be heard.
import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'

import App from '@/App.vue'
import type { ConversationDto, RingDto } from '@/lib/api'
import { watchAccess } from '@/lib/access'
import { watchSession } from '@/lib/session'
import { FakeAudioContext } from '@/lib/__tests__/fakeAudio'
import appRouter from '@/router'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useNoticesStore } from '@/stores/notices'

const h = vi.hoisted(() => ({
  on: new Map<string, Set<(p: unknown) => void>>(),
  dropped: [] as Array<() => void>,
  voice: {} as Record<string, unknown>,
}))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h,
  disconnectGateway: async () => undefined,
  onGatewayDropped: (fn: () => void) => void h.dropped.push(fn),
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    if (!h.on.has(name)) h.on.set(name, new Set())
    h.on.get(name)!.add(fn)
    return () => h.on.get(name)!.delete(fn)
  },
  gateway: {},
}))
vi.mock('@/stores/voice', () => ({ useVoiceStore: () => h.voice }))

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const person = (id: string, displayName: string | null = null) => ({ id, username: id, displayName, avatarKey: null })
const ME = person('me')
const P = { id: 'P', rev: 1, kind: 'private', name: null, creatorId: null, people: [person('ann', 'Ann'), ME], createdAt: '2027-01-01T00:00:00Z', last: null } as ConversationDto
const F = { ...P, id: 'F', kind: 'group', name: 'Film', creatorId: 'bob', people: [person('bob', 'Bob'), person('ann', 'Ann'), ME] } as ConversationDto
const ring = (over: Partial<RingDto> = {}): RingDto =>
  ({ ringId: 'r1', conversationId: 'P', caller: person('ann', 'Ann'), remainingMs: 30_000, sound: true, notify: true, leavesCall: false, ...over })
const fromBob = (over: Partial<RingDto> = {}): RingDto => ring({ ringId: 'r2', conversationId: 'F', caller: person('bob', 'Bob'), ...over })

/** To every open window of ours. */
const send = async (name: string, payload: unknown): Promise<void> => {
  for (const fn of h.on.get(name) ?? []) fn(payload)
  await tick()
}
const sounds = (): boolean => FakeAudioContext.made.some((a) => a.coming.length > 0)

let listed: ConversationDto[]
/** The answer to the next requests about a ring: a status, or a promise of one. */
let answer: number | Promise<number>
/** What happened, in order. */
let log: string[]
let pages: VueWrapper[]

interface Window { page: VueWrapper; router: Router; rows: () => string[]; press: (text: string, row?: number) => Promise<void>; buttons: (row?: number) => string[]; notice: () => string }

async function open(at = '/', rings?: RingDto[]): Promise<Window> {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().user = { id: 'me', username: 'me', status: 'Online' } as never
  useAuthStore().initialized = true
  const router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
  watchAccess(router)
  watchSession(router)
  router.afterEach((to) => void log.push(`page ${to.path}`))
  await router.push(at)
  log = []
  const page = mount(App, { global: { plugins: [pinia, router] }, attachTo: document.body })
  pages.push(page)
  await tick()
  await ready(rings)
  const rows = () => page.findAll('[data-ring]')
  return {
    page, router,
    rows: () => rows().map((r) => r.attributes('data-ring')!),
    buttons: (row = 0) => rows()[row]?.findAll('button').map((b) => b.text()) ?? [],
    press: async (text, row = 0) => {
      const b = rows()[row]?.findAll('button').find((x) => x.text() === text)
      if (!b) throw new Error(`no button "${text}" in row ${row}`)
      await b.trigger('click')
      await tick()
    },
    notice: () => useNoticesStore(pinia).text,
  }
}
const ready = (rings?: RingDto[]) => send('ready', {
  guilds: [{ id: 'g1', name: 'Crib', iconKey: null, ownerId: 'x' }],
  channels: [{ id: 'A', guildId: 'g1', type: 'voice', name: 'Lounge', position: 0, parentId: null }],
  presences: [], voiceStates: [], lockIns: [], rings,
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('MODE', 'production') // opens the gate of the sound, but there is only the fake to play on
  vi.stubGlobal('AudioContext', FakeAudioContext)
  FakeAudioContext.reset()
  localStorage.clear()
  h.on.clear()
  h.dropped = []
  listed = [P, F]
  answer = 200
  log = []
  pages = []
  h.voice = reactive({
    status: 'idle', channelId: null, participants: [], lastLeft: null, unanswered: null, inRoom: false, warnMsg: '', soundLocked: false,
    leave: () => void log.push('leave'),
    enableSound: () => void log.push('unlock sound'),
    join: (id: string, joinOnly: boolean) => {
      log.push(`join ${id} ${joinOnly}`)
      Object.assign(h.voice, { channelId: id, inRoom: true, status: 'connecting' })
    },
  })
  vi.stubGlobal('fetch', async (path: string, init: { method: string }) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) })
    if (path.includes('/ring/')) {
      log.push(`${path} ${sounds() ? 'while it sounds' : 'in silence'}`)
      const status = await answer
      return status === 200 ? reply(path.endsWith('decline') ? 204 : 200, { leavesCall: false }) : reply(status, { detail: 'x' })
    }
    if (path === '/api/conversations') return reply(200, listed)
    if (path.includes('/messages') || path.includes('/changes')) return reply(200, { rev: 0, more: false, reset: false, messages: [] })
    if (path.startsWith('/api/conversations/')) {
      log.push(`${init.method} ${path}`)
      const c = [P, F].find((x) => path.endsWith(x.id))
      return c ? reply(200, c) : reply(404, { detail: 'Not found.' })
    }
    if (path === '/api/friends') return reply(200, [{ ...person('ann', 'Ann'), presence: 'Online' }])
    if (path === '/api/pairing') return reply(200, { required: false, paired: true, deviceId: null, needsSetup: false, canRegister: true })
    return reply(200, [])
  })
})
afterEach(() => {
  for (const p of pages) p.unmount()
  document.body.innerHTML = ''
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('W1: the window', () => {
  it.each(['/', '/guild/g1', '/messages/F'])('shows on %s who calls, and lets you answer or decline', async (at) => {
    const w = await open(at)
    expect(w.rows()).toEqual([])
    await send('call.ringing', ring())
    await send('call.ringing', fromBob())
    expect(w.rows()).toEqual(['r1', 'r2'])
    const [ann, bob] = w.page.findAll('[data-ring]')
    expect(ann!.text()).toContain('Ann is calling')
    expect(ann!.text()).not.toContain('Film')
    expect(bob!.text()).toContain('Bob is calling')
    expect(bob!.text()).toContain('Film')
    expect([w.buttons(0), w.buttons(1)]).toEqual([['Decline', 'Answer'], ['Decline', 'Answer']])
  })

  it('shows a ring that began before this window was open', async () => {
    expect((await open('/', [ring()])).rows()).toEqual(['r1'])
  })

  it('is above every dialog, and below the notice', async () => {
    const w = await open()
    await send('call.ringing', ring())
    const top = (html: string): number => Math.max(0, ...[...html.matchAll(/\bz-\[?(\d+)\]?/g)].map((m) => Number(m[1])))
    const mine = top(w.page.find('[data-rings]').exists() ? w.page.get('[data-rings]').classes().join(' ') : '')
    const others = readdirSync(`${process.cwd()}/src`, { recursive: true }).map(String)
      .filter((f) => f.endsWith('.vue') && !/RingWindow|NoticeToast/.test(f))
      .map((f) => top(readFileSync(`${process.cwd()}/src/${f}`, 'utf8')))
    expect(Math.max(...others)).toBeGreaterThanOrEqual(50)
    expect(mine).toBeGreaterThan(Math.max(...others))
    expect(top(readFileSync(`${process.cwd()}/src/components/moderation/NoticeToast.vue`, 'utf8'))).toBeGreaterThan(mine)
  })

  it('says when answering leaves the call in this window, also if the server does not know of that call yet', async () => {
    const w = await open()
    await send('call.ringing', ring({ leavesCall: false }))
    Object.assign(h.voice, { channelId: 'A', inRoom: true, status: 'connected' })
    await tick()
    expect(w.buttons()).toEqual(['Decline', 'Leave call and answer'])
    expect(w.page.text()).not.toContain('another device')
  })

  it('says that a call on another device goes on, and only then', async () => {
    const w = await open()
    await send('call.ringing', ring())
    expect(w.page.text()).not.toContain('another device')
    await send('call.ringing', ring({ leavesCall: true, sound: false }))
    expect(w.page.get('[data-rings]').text()).toContain("You are also in a call on another device. It doesn't end by itself.")
    expect(w.buttons()).toEqual(['Decline', 'Answer'])
  })
})

describe('W2: the keyboard', () => {
  const key = (name: string, on: Element = document.activeElement ?? document.body) => {
    const e = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })
    on.dispatchEvent(e)
    return e
  }

  it('never takes the focus from someone typing', async () => {
    const w = await open('/messages/P')
    const box = w.page.get('textarea').element as HTMLTextAreaElement
    box.focus()
    await send('call.ringing', fromBob())
    expect(w.rows()).toEqual(['r2'])
    expect(document.activeElement).toBe(box)
    for (const k of ['a', ' ', 'Enter', 'Escape']) key(k)
    await send('call.ringing', fromBob({ sound: false }))
    await send('call.ring.ended', { ringId: 'r2', conversationId: 'F' })
    expect(document.activeElement).toBe(box)
    expect(log.filter((l) => l.includes('/ring/'))).toEqual([])
  })

  it('comes first in the Tab order, also with a dialog open', async () => {
    const w = await open()
    await w.page.get('button[title="User settings"]').trigger('click')
    await send('call.ringing', ring())
    const stops = [...document.body.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')].filter((e) => e.tabIndex >= 0)
    expect(stops.length).toBeGreaterThan(10)
    expect(stops.slice(0, 2).map((e) => e.textContent?.trim())).toEqual(['Decline', 'Answer'])
    expect(stops.some((e) => e.tabIndex > 0)).toBe(false)
  })

  it('F8 moves to it, without choosing a button, and the focus goes back when it is over', async () => {
    const w = await open('/messages/P')
    const box = w.page.get('textarea').element as HTMLTextAreaElement
    box.focus()
    expect(key('F8').defaultPrevented).toBe(false)
    await send('call.ringing', fromBob())
    expect(w.page.get('[data-rings]').text()).toContain('F8')
    expect(key('F8').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(w.page.get('[data-rings]').element)
    for (const k of ['Enter', ' ']) key(k)
    await tick()
    expect(log.filter((l) => l.includes('/ring/'))).toEqual([])
    await send('call.ring.ended', { ringId: 'r2', conversationId: 'F' })
    expect(document.activeElement).toBe(box)
  })

  it('keeps the focus while another ring is left', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await send('call.ringing', fromBob())
    w.page.findAll<HTMLButtonElement>('[data-ring] button')[0]!.element.focus()
    await w.press('Decline')
    expect(w.rows()).toEqual(['r2'])
    expect(document.activeElement).toBe(w.page.get('[data-rings]').element)
  })

  it('is announced, in a region that was there before', async () => {
    const w = await open()
    const news = w.page.get('[aria-live="assertive"]').element
    expect(news.textContent).toBe('')
    await send('call.ringing', fromBob())
    expect(w.page.get('[aria-live="assertive"]').element).toBe(news)
    expect(news.textContent).toMatch(/Bob is calling.*Film.*F8/)
  })
})

describe('W3: the server decides', () => {
  it.each([[true, true], [true, false], [false, true], [false, false]])('sound: %s, notify: %s', async (sound, notify) => {
    const notification = vi.fn<() => void>()
    vi.stubGlobal('Notification', notification)
    const w = await open()
    await send('call.ringing', ring({ sound, notify }))
    expect(w.rows()).toEqual(['r1']) // inside Mist it always shows
    expect(sounds()).toBe(sound)
    expect(notification).not.toHaveBeenCalled()
  })

  it('follows a change during the ring, both ways', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await send('call.ringing', ring({ sound: false, notify: false, remainingMs: 20_000 }))
    expect([w.rows(), sounds()]).toEqual([['r1'], false])
    await send('call.ringing', ring({ sound: true, remainingMs: 10_000 }))
    expect(sounds()).toBe(true)
    expect(FakeAudioContext.made[0]!.lasts).toBeLessThanOrEqual(10)
  })

  it('sounds with sound: true although this page says Do Not Disturb, or that you are in a call', async () => {
    await open()
    await send('user.status.updated', { status: 'DoNotDisturb' })
    Object.assign(h.voice, { channelId: 'A', inRoom: true, status: 'connected' })
    await send('call.ringing', ring())
    expect(sounds()).toBe(true)
  })

  it('rings with "Interface sounds" off, at the Interface volume, and not at 0', async () => {
    await open()
    useAudioStore().setConnectionSounds(false)
    useAudioStore().setSoundsVolume(0.5)
    await send('call.ringing', ring())
    const level = FakeAudioContext.made[0]!.coming[0]!.level
    useAudioStore().setSoundsVolume(1)
    expect(FakeAudioContext.made[0]!.coming[0]!.level).toBeCloseTo(level * 2)
    useAudioStore().setSoundsVolume(0)
    expect(sounds()).toBe(false)
  })
})

describe('W4: it stops everywhere', () => {
  it.each(['Answer', 'Decline'])('%s in one window stops it in all of them', async (button) => {
    const [one, two] = [await open('/'), await open('/guild/g1')]
    await send('call.ringing', ring())
    expect([one.rows(), two.rows()]).toEqual([['r1'], ['r1']])
    await one.press(button)
    expect(one.rows()).toEqual([])
    await send('call.ring.ended', { ringId: 'r1', conversationId: 'P' }) // the server tells every window
    expect([two.rows(), sounds()]).toEqual([[], false])
    expect(log.filter((l) => l.includes('/ring/'))).toHaveLength(1)
  })

  it('stops when the caller leaves', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await send('call.ring.ended', { ringId: 'r1', conversationId: 'P' })
    expect([w.rows(), sounds(), w.notice()]).toEqual([[], false, ''])
  })

  it('stops by itself after remainingMs', async () => {
    const w = await open()
    await send('call.ringing', ring({ remainingMs: 12_000 }))
    await tick(11_900)
    expect(w.rows()).toEqual(['r1'])
    await tick(200)
    expect([w.rows(), sounds()]).toEqual([[], false])
  })
})

describe('W5: the connection', () => {
  const drop = () => h.dropped.forEach((fn) => fn())

  it('clears the rings at the drop, and takes what still rings from `ready`', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await send('call.ringing', fromBob())
    await send('call.ring.ended', { ringId: 'r2', conversationId: 'F' })
    drop()
    await tick()
    expect([w.rows(), sounds()]).toEqual([[], false])
    await ready([fromBob(), ring({ remainingMs: 9000 })])
    expect([w.rows(), sounds()]).toEqual([['r1'], true])
  })

  it('clears them at a second drop too, before `ready` came, and keeps a ring that came just before `ready`', async () => {
    const w = await open()
    drop()
    await send('call.ringing', ring({ sound: false }))
    drop()
    await tick()
    expect(w.rows()).toEqual([])
    await send('call.ringing', ring({ sound: false }))
    await ready([ring({ sound: true })])
    expect([w.rows(), sounds()]).toEqual([['r1'], false])
  })

  it('keeps a ring that arrives while the page still asks whether this device was removed', async () => {
    const w = await open()
    await send('call.ringing', ring())
    let reply!: () => void
    const before = globalThis.fetch
    vi.stubGlobal('fetch', async (path: string, init: { method: string }) => {
      if (path === '/api/pairing') await new Promise<void>((r) => (reply = r))
      return before(path, init as never)
    })
    drop()
    await tick()
    expect(w.rows()).toEqual([])
    await send('call.ringing', fromBob())
    reply()
    await tick()
    expect([w.rows(), sounds()]).toEqual([['r2'], true])
  })

  it('works with a server that sends no rings', async () => {
    expect((await open('/', undefined)).rows()).toEqual([])
  })

  it('forgets everything when signing out', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await useAuthStore().forget()
    await tick()
    expect([w.rows(), sounds()]).toEqual([[], false])
  })
})

describe('W6: answer and decline', () => {
  it('answers in the right order: silence, the server, the conversation, the call, its page', async () => {
    listed = [F]
    const w = await open()
    await send('call.ringing', ring())
    expect(sounds()).toBe(true)
    await w.press('Answer')
    expect(log).toEqual([
      'unlock sound', '/api/conversations/P/ring/answer in silence', 'GET /api/conversations/P', 'join P true', 'page /messages/P',
    ])
    expect([w.rows(), w.notice()]).toEqual([[], ''])
  })

  it('does not ask for a conversation it knows', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await w.press('Answer')
    expect(log).toEqual(['unlock sound', '/api/conversations/P/ring/answer in silence', 'join P true', 'page /messages/P'])
  })

  it('opens the conversation also from within the settings', async () => {
    const w = await open('/messages/P')
    for (const [id, r] of [['F', fromBob()], ['P', ring()], ['P', ring({ ringId: 'r3' })]] as const) {
      Object.assign(h.voice, { channelId: null, inRoom: false })
      await w.page.get('button[title="User settings"]').trigger('click')
      expect(w.page.find('[aria-label="User settings"][role=dialog]').exists()).toBe(true)
      await send('call.ringing', r)
      await w.press('Answer')
      expect(w.router.currentRoute.value.path).toBe(`/messages/${id}`)
      expect(w.page.find('[aria-label="User settings"][role=dialog]').exists()).toBe(false)
    }
  })

  it('declines in silence, and stays where you are', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await w.press('Decline')
    expect(log).toEqual(['/api/conversations/P/ring/decline in silence'])
    expect([w.rows(), w.notice(), w.router.currentRoute.value.path]).toEqual([[], '', '/'])
  })

  it.each([['Answer', 404], ['Answer', 409], ['Decline', 404], ['Decline', 409]] as const)('%s: after %s the call has ended', async (button, status) => {
    const w = await open()
    await send('call.ringing', ring())
    answer = status
    await w.press(button)
    expect([w.rows(), sounds(), w.notice()]).toEqual([[], false, 'That call has ended.'])
    await send('call.ringing', ring())
    expect(w.rows()).toEqual([])
    expect(log.some((l) => l.startsWith('join') || l.startsWith('page'))).toBe(false)
  })

  it.each(['Answer', 'Decline'])('%s: after another error it rings on, for the time that is left, and works the next time', async (button) => {
    const w = await open()
    await send('call.ringing', ring())
    await tick(10_000)
    answer = 500
    await w.press(button)
    expect([w.rows(), sounds()]).toEqual([['r1'], true])
    expect(FakeAudioContext.made[0]!.lasts).toBeLessThanOrEqual(20)
    expect(w.notice()).toContain('try again')
    expect(log.some((l) => l.startsWith('join'))).toBe(false)
    answer = 200
    await w.press(button)
    expect(w.rows()).toEqual([])
    expect(log.some((l) => l.startsWith('join'))).toBe(button === 'Answer')
  })

  it.each(['Answer', 'Decline'])('%s: one click is one request, however often it is clicked', async (button) => {
    let go!: (status: number) => void
    answer = new Promise<number>((r) => (go = r))
    const w = await open()
    await send('call.ringing', ring())
    for (let i = 0; i < 3; i++) await w.press(button)
    await w.press(button === 'Answer' ? 'Decline' : 'Answer')
    expect(log.filter((l) => l.includes('/ring/'))).toHaveLength(1)
    expect([w.rows(), sounds()]).toEqual([['r1'], false])
    await send('call.ringing', ring()) // a change meanwhile doesn't let it sound again
    expect(sounds()).toBe(false)
    go(200)
    await tick()
    expect(w.rows()).toEqual([])
    expect(log.filter((l) => l.startsWith('join'))).toHaveLength(button === 'Answer' ? 1 : 0)
  })

  it('offers to try again when it failed after the ring was over', async () => {
    const w = await open()
    let go!: (status: number) => void
    answer = new Promise<number>((r) => (go = r))
    await send('call.ringing', ring())
    await w.press('Answer')
    await send('call.ring.ended', { ringId: 'r1', conversationId: 'P' })
    go(500)
    await tick()
    answer = 200
    await w.page.findAll('button').find((b) => b.text() === 'Try again')!.trigger('click')
    await tick()
    expect(log.slice(-2)).toEqual(['join P true', 'page /messages/P'])
  })

  it('does nothing more when you were signed out meanwhile', async () => {
    const w = await open()
    let go!: (status: number) => void
    answer = new Promise<number>((r) => (go = r))
    await send('call.ringing', ring())
    await w.press('Answer')
    await useAuthStore().forget()
    log = []
    go(200)
    await tick()
    expect(log).toEqual([])
    expect(w.notice()).toBe('')
  })
})

describe('W8: several rings', () => {
  it('shows all, oldest first, with one sound, and answering one leaves the other usable', async () => {
    const w = await open()
    await send('call.ringing', ring())
    await tick(5000)
    await send('call.ringing', fromBob())
    expect(w.rows()).toEqual(['r1', 'r2'])
    await send('call.ringing', ring({ leavesCall: true, remainingMs: 25_000 }))
    expect(w.rows()).toEqual(['r1', 'r2'])
    const starts = FakeAudioContext.made.flatMap((a) => a.coming.map((n) => n.from))
    expect(FakeAudioContext.made).toHaveLength(1)
    expect(new Set(starts).size).toBe(starts.length)
    await w.press('Answer', 0)
    expect([w.rows(), sounds()]).toEqual([['r2'], true])
    expect(w.buttons()).toEqual(['Decline', 'Leave call and answer'])
    await w.press('Leave call and answer')
    expect(log.slice(-2)).toEqual(['join F true', 'page /messages/F'])
    expect([w.rows(), sounds()]).toEqual([[], false])
  })

  it('leaves the buttons where they are when a ring above ends', async () => {
    const w = await open()
    const place = (id: string) => [...w.page.get(`[data-ring=${id}]`).element.parentElement!.children].findIndex((e) => e.getAttribute('data-ring') === id)
    const heights = () => w.page.findAll('[data-ring-place]').map((e) => e.classes().filter((c) => c.startsWith('h-')).join())
    await send('call.ringing', ring())
    await send('call.ringing', fromBob())
    const before = [place('r2'), heights()]
    await send('call.ring.ended', { ringId: 'r1', conversationId: 'P' })
    expect([place('r2'), heights()]).toEqual(before)
    expect(heights()[0]).not.toBe('') // all places are equally high, whatever they say
    await send('call.ringing', ring({ ringId: 'r3' }))
    expect(w.rows()).toEqual(['r2', 'r3'])
    expect(place('r2')).toBe(before[0])
    await send('call.ring.ended', { ringId: 'r2', conversationId: 'F' })
    await send('call.ring.ended', { ringId: 'r3', conversationId: 'P' })
    expect(w.page.find('[data-rings]').exists()).toBe(false)
  })
})

describe('W9: a browser that blocks sound', () => {
  const HINT = 'Click anywhere in Mist to hear it ring.'

  it.each([['click', () => new MouseEvent('click', { bubbles: true })], ['key', () => new KeyboardEvent('keydown', { key: 'a', bubbles: true })]])(
    'shows the ring and says so; the first %s starts it for the time that is left', async (_, event) => {
      FakeAudioContext.allowed = false
      const w = await open('/messages/P')
      await send('call.ringing', fromBob())
      await tick(10_000)
      expect(w.rows()).toEqual(['r2'])
      expect(w.page.get('[data-rings]').text()).toContain(HINT)
      FakeAudioContext.allowed = true // only during the event, as in a browser
      const box = w.page.get('textarea').element
      box.addEventListener(event().type, (e) => e.stopPropagation())
      box.dispatchEvent(event())
      FakeAudioContext.allowed = false
      await tick()
      expect(w.page.text()).not.toContain(HINT)
      expect(FakeAudioContext.made[0]!.lasts).toBeGreaterThan(16)
      expect(FakeAudioContext.made[0]!.lasts).toBeLessThanOrEqual(20)
      expect(log.filter((l) => l.includes('/ring/'))).toEqual([])
    })

  it('does not ask for a click when nothing should sound', async () => {
    FakeAudioContext.allowed = false
    const w = await open()
    await send('call.ringing', ring({ sound: false }))
    await tick(2000)
    expect(w.rows()).toEqual(['r1'])
    expect(w.page.text()).not.toContain(HINT)
  })

  it('answering with the first click is silent, and lets the other ring be heard', async () => {
    FakeAudioContext.allowed = false
    const w = await open()
    await send('call.ringing', ring())
    const pressing = async (type: string) => {
      FakeAudioContext.allowed = true
      w.page.findAll('[data-ring] button')[1]!.element.dispatchEvent(new MouseEvent(type, { bubbles: true }))
      FakeAudioContext.allowed = false
      await tick()
    }
    await pressing('pointerdown')
    expect(sounds()).toBe(false)
    await send('call.ringing', fromBob())
    await pressing('click')
    expect([w.rows(), sounds()]).toEqual([['r2'], true])
  })
})

it('keeps the Interface volume usable while "Interface sounds" is off, because calls use it', async () => {
  const w = await open()
  useAudioStore().setConnectionSounds(false)
  await w.page.get('button[title="User settings"]').trigger('click')
  await tick()
  const volume = w.page.findAll('label').find((l) => l.text().startsWith('Interface volume'))!
  expect(volume.get('input').attributes('disabled')).toBeUndefined()
  expect(w.page.get('[aria-label="User settings"]').text()).toContain('Calls ring')
  expect(useConversationsStore().list).toHaveLength(2)
})
