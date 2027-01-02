// The cards on the friends page, in the real App.vue with the real stores, also the one for calls. Fake: the connection, the server's
// answers, the voice server and the microphone. Nothing here can be heard. There is no layout either: see "B7".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'

import App from '@/App.vue'
import { ApiError, type ConversationDto } from '@/lib/api'
import { CALL_ENDED } from '@/lib/conversations'
import { watchSession } from '@/lib/session'
import appRouter from '@/router'
import { useAuthStore } from '@/stores/auth'
import { useNoticesStore } from '@/stores/notices'
import { useVoiceStore } from '@/stores/voice'

const h = vi.hoisted(() => ({
  on: new Map<string, (p: unknown) => void>(),
  join: vi.fn<(id: string, opts: { joinOnly?: boolean }) => Promise<unknown>>(),
}))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => h,
  disconnectGateway: async () => undefined,
  onGatewayDropped: () => undefined,
  onGatewayEvent: (name: string, fn: (p: unknown) => void) => {
    h.on.set(name, fn)
    return () => h.on.delete(name)
  },
  gateway: { voiceStateUpdate: async () => undefined },
}))
vi.mock('@/lib/livekit', () => ({ joinVoiceChannel: h.join }))
vi.mock('@/lib/mic', () => ({ startMic: async () => null }))
vi.mock('@/lib/sounds', () => {
  const quiet = (): void => undefined
  return {
    playDeafenTone: quiet, playInviteTone: quiet, playJoinTone: quiet, playLeaveTone: quiet, playMuteTone: quiet,
    playUndeafenTone: quiet, playUnmuteTone: quiet, setToneContext: quiet, setToneVolume: quiet,
  }
})

const person = (id: string, displayName: string) => ({ id, username: id, displayName, avatarKey: null })
const ANN = person('ann', 'Ann')
const BOB = person('bob', 'Bob')
const ME = person('me', 'Me')
const P: ConversationDto = { id: 'P', rev: 1, kind: 'private', name: null, creatorId: null, people: [ANN, ME], createdAt: '2027-01-01T00:00:00Z', last: null }
const B: ConversationDto = { ...P, id: 'B', people: [BOB, ME] }
const F: ConversationDto = { ...P, id: 'F', kind: 'group', name: 'Film', creatorId: 'bob', people: [ANN, BOB, ME] }
const inCall = (userId: string, id: string | null) => ({ userId, guildId: null, channelId: id, conversationId: id ?? 'P' })
const BUSY = "You're in another call. Use the button above to switch."

/** What happened, in order. */
let log: string[]
let listed: ConversationDto[]
let presence: Record<string, string>
/** The answer to the next requests for a private conversation: a status, or a promise of one. */
let answer: number | Promise<number>
let page: VueWrapper
let router: Router
let disconnect: ReturnType<typeof vi.fn<() => Promise<void>>>

async function open(voiceStates: unknown[] = []): Promise<void> {
  const pinia = createPinia()
  setActivePinia(pinia)
  useAuthStore().user = { id: 'me', username: 'me', status: 'Online' } as never
  useAuthStore().initialized = true
  router = createRouter({ history: createMemoryHistory(), routes: appRouter.options.routes })
  watchSession(router)
  await router.push('/')
  router.afterEach((to) => void log.push(`page ${to.path}`))
  page = mount(App, { global: { plugins: [pinia, router] }, attachTo: document.body })
  await flushPromises()
  h.on.get('ready')!({
    guilds: [{ id: 'g1', name: 'Crib', iconKey: null, ownerId: 'x' }],
    channels: [{ id: 'A', guildId: 'g1', type: 'voice', name: 'Lounge', position: 0, parentId: null }],
    presences: [], lockIns: [], rings: [], voiceStates,
  })
  await flushPromises()
  await page.findAll('[role=tab]').find((t) => t.text() === 'All')!.trigger('click')
}
const tell = async (name: string, payload: unknown): Promise<void> => {
  h.on.get(name)!(payload)
  await flushPromises()
}
const card = (id = 'ann') => page.get(`[data-friend=${id}]`)
/** The card itself, and its call icon. */
const buttons = (id = 'ann') => card(id).findAll('button')
const press = async (b: DOMWrapper<Element> | undefined): Promise<void> => {
  await b!.trigger('click')
  await flushPromises()
}
/** Holds back the server's answer. */
function slowly(): (status?: number) => Promise<void> {
  let go!: (status: number) => void
  answer = new Promise((r) => (go = r))
  return async (status = 200) => {
    go(status)
    await flushPromises()
  }
}
const at = (): string => router.currentRoute.value.path
const asked = (): string[] => log.filter((l) => l.startsWith('POST'))
const joined = (): string[] => log.filter((l) => l.startsWith('join'))
const notice = (): string => useNoticesStore().text

beforeEach(() => {
  localStorage.clear()
  log = []
  listed = [P, B, F]
  presence = {}
  answer = 200
  disconnect = vi.fn<() => Promise<void>>(async () => undefined)
  h.on.clear()
  h.join.mockReset().mockImplementation(async (id, { joinOnly }) => {
    log.push(`join ${id} ${joinOnly}`)
    return { on: () => undefined, disconnect, remoteParticipants: new Map(), localParticipant: { sid: 'me', identity: 'me', getTrackPublication: () => undefined, setMicrophoneEnabled: async () => undefined } }
  })
  vi.stubGlobal('AudioContext', class {
    resume = async (): Promise<void> => void log.push('unlock sound')
  })
  vi.stubGlobal('fetch', async (path: string, init: { method: string }) => {
    const reply = (status: number, body: unknown) => ({ ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) })
    if (path.startsWith('/api/conversations/private/')) {
      log.push(`${init.method} ${path}`)
      const status = await answer
      if (status === 0) throw new TypeError('Failed to fetch')
      return status === 200 ? reply(200, path.endsWith('bob') ? B : P) : reply(status, { detail: 'You no longer share a server.' })
    }
    if (path === '/api/conversations') return reply(200, listed)
    if (path.includes('/messages') || path.includes('/changes')) return reply(200, { rev: 0, more: false, reset: false, messages: [] })
    if (path === '/api/friends') return reply(200, [ANN, BOB].map((p) => ({ ...p, presence: presence[p.id] ?? 'Online' })))
    return reply(200, [])
  })
})
afterEach(() => {
  useVoiceStore().leave()
  page.unmount()
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

describe('B1: the card', () => {
  it('opens the conversation wherever you press it, apart from the call icon', async () => {
    await open()
    const places = [...card().element.querySelectorAll('*')].filter((e) => !e.closest('[data-call-friend]'))
    expect(places.length).toBeGreaterThan(6) // the button, the circle, the dot, the name, the line below it, the picture, …
    for (const [i] of places.entries()) {
      log = []
      const place = [...card().element.querySelectorAll('*')].filter((e) => !e.closest('[data-call-friend]'))[i]!
      place.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      await flushPromises()
      expect(log).toEqual(['POST /api/conversations/private/ann', 'page /messages/P'])
      await router.push('/')
      await flushPromises()
    }
    // What is left are the gaps around the two buttons. The first one is stretched over them.
    expect(buttons()[0]!.classes()).toEqual(expect.arrayContaining(['after:absolute', 'after:inset-0']))
    expect(buttons()[0]!.classes()).not.toContain('relative')
    expect(card().classes()).toContain('relative')
    expect(useVoiceStore().channelId).toBeNull()
  })

  it('is one button; the message icon is only a picture on it', async () => {
    await open()
    expect(buttons().map((b) => b.attributes('aria-label'))).toEqual(['Message Ann', 'Call Ann'])
    const picture = buttons()[0]!.get('svg.lucide-message-square')
    expect(picture.element.closest('button')).toBe(buttons()[0]!.element)
    expect(card().findAll('a, input, [tabindex], [role=button]')).toHaveLength(0)
  })
})

describe('B2: the call icon', () => {
  it('unlocks the sound inside the click, gets the conversation, calls and opens it', async () => {
    await open()
    const go = slowly()
    buttons()[1]!.element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(log[0]).toBe('unlock sound') // before anything is waited for
    await go()
    expect(log.filter((l) => l !== 'unlock sound')).toEqual(['POST /api/conversations/private/ann', 'join P false', 'page /messages/P'])
    expect(useVoiceStore().status).toBe('connected')
    expect(page.get('[data-call-state]').text()).toBe('Waiting for an answer…')
  })

  it('is green and joins if a call is on, and only then', async () => {
    await open([inCall('ann', 'F'), inCall('bob', 'B')]) // Ann is in the call of a group
    const shown = () => ['ann', 'bob'].map((id) => [buttons(id)[1]!.attributes('aria-label'), buttons(id)[1]!.classes().includes('bg-green-700')])
    expect(shown()).toEqual([['Call Ann', false], ['Join call with Bob', true]])
    await tell('voice.state.updated', inCall('bob', null))
    await tell('voice.state.updated', inCall('ann', 'P'))
    expect(shown()).toEqual([['Join call with Ann', true], ['Call Bob', false]])
    await press(buttons()[1])
    expect(joined()).toEqual(['join P true'])
    expect(at()).toBe('/messages/P')
  })

  it('does not start a new call if the one it said has just ended', async () => {
    await open([inCall('ann', 'P')])
    const go = slowly()
    await press(buttons()[1])
    await tell('voice.state.updated', inCall('ann', null))
    h.join.mockImplementationOnce(async (id, { joinOnly }) => {
      log.push(`join ${id} ${joinOnly}`)
      throw new ApiError(409, 'over')
    })
    await go()
    expect(joined()).toEqual(['join P true'])
    expect([at(), notice(), useVoiceStore().channelId]).toEqual(['/messages/P', CALL_ENDED, null])
  })

  it('joins if they called you in the meantime', async () => {
    await open()
    const go = slowly()
    await press(buttons()[1])
    await tell('voice.state.updated', inCall('ann', 'P'))
    await go()
    expect(joined()).toEqual(['join P true'])
  })
})

describe('B3: pressing twice, and going elsewhere', () => {
  it.each([[0, 0], [0, 1], [1, 0], [1, 1]])('asks once: button %s and then %s', async (first, second) => {
    await open()
    const go = slowly()
    const both = buttons()
    await press(both[first])
    await press(both[second])
    await press(buttons('bob')[second])
    await go()
    expect(asked()).toEqual(['POST /api/conversations/private/ann'])
    expect(joined()).toHaveLength(first)
    expect(at()).toBe('/messages/P')
  })

  it.each([0, 1])('does nothing more once you went to another page, or are still on the way there: button %s', async (which) => {
    for (const to of ['/messages/F', '/guild/g1']) {
      for (const arrived of [true, false]) {
        await open()
        log = []
        const go = slowly()
        await press(buttons()[which])
        let arrive: (() => void) | undefined
        if (!arrived) router.beforeResolve(() => new Promise<void>((r) => (arrive = r))) // its page is still loading
        void router.push(to)
        await vi.waitFor(() => expect(arrived ? at() === to : arrive !== undefined).toBe(true))
        await go()
        arrive?.()
        await vi.waitFor(() => expect(at()).toBe(to))
        expect([joined(), useVoiceStore().channelId, notice()]).toEqual([[], null, ''])
        expect(log).not.toContain('page /messages/P')
        page.unmount()
        answer = 200
      }
    }
    await open()
  })

  it('does not call if you left and came back; you can press again', async () => {
    await open()
    const go = slowly()
    await press(buttons()[1])
    await router.push('/messages/F')
    await router.push('/')
    await flushPromises()
    const goAgain = slowly()
    await press(buttons('bob')[0])
    await go()
    expect([joined(), at()]).toEqual([[], '/'])
    await goAgain()
    expect([joined(), at()]).toEqual([[], '/messages/B'])
  })

  it('does not call, and says nothing, once you are signed out', async () => {
    await open()
    const go = slowly()
    await press(buttons()[1])
    useAuthStore().user = null
    await go()
    expect([joined(), at(), notice()]).toEqual([[], '/', ''])
  })
})

describe('B4: while you are in a call', () => {
  it.each(['A', 'F'])('another one, %s: it goes on, and a notice says how to switch', async (id) => {
    await open([inCall('ann', 'P')])
    const voice = useVoiceStore()
    await voice.join(id)
    await press(buttons()[1])
    expect([voice.channelId, voice.status, joined(), disconnect.mock.calls.length]).toEqual([id, 'connected', [`join ${id} false`], 0])
    expect([at(), notice()]).toEqual(['/messages/P', BUSY])
    expect(page.get('[data-call-button]').text()).toBe('Leave call and join this one')
  })

  it('another one that is still connecting: the same', async () => {
    await open()
    const voice = useVoiceStore()
    h.join.mockImplementationOnce(() => new Promise(() => {}))
    void voice.join('F')
    await press(buttons()[1])
    expect([voice.channelId, voice.status, at(), notice()]).toEqual(['F', 'connecting', '/messages/P', BUSY])
  })

  it.each([0, 1])('the same one: button %s only opens the conversation', async (which) => {
    await open()
    const voice = useVoiceStore()
    await voice.join('P')
    await press(buttons()[which])
    expect([voice.channelId, voice.status, joined(), disconnect.mock.calls.length]).toEqual(['P', 'connected', ['join P false'], 0])
    expect([at(), notice()]).toEqual(['/messages/P', ''])
  })
})

describe('B5: trouble', () => {
  it.each([[0, 403, 'You no longer share a server.'], [1, 403, 'You no longer share a server.'], [0, 0, 'Failed to fetch'], [1, 0, 'Failed to fetch']])(
    'button %s, answer %s: a notice and no call, and it can be pressed again', async (which, status, text) => {
      await open()
      answer = status
      await press(buttons()[which])
      expect([notice(), at(), joined(), useVoiceStore().channelId]).toEqual([text, '/', [], null])
      answer = 200
      await press(buttons()[which])
      expect([at(), joined().length]).toEqual(['/messages/P', which])
    })
})

describe('B6: the keyboard', () => {
  /** As a browser does it: a button that isn't disabled is pressed by Enter and Space, if nobody prevents it. */
  async function type(key: string): Promise<void> {
    const on = document.activeElement!
    const go = on.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    const up = on.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }))
    if (go && up && on instanceof HTMLButtonElement && !on.disabled) on.click()
    await flushPromises()
  }
  const stops = () => [...document.body.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]')].filter((e) => e.tabIndex >= 0)

  it.each([['Enter', 0], [' ', 0], ['Enter', 1], [' ', 1]])('%j on stop %s of the card', async (key, which) => {
    await open()
    const first = stops().findIndex((e) => e.getAttribute('aria-label') === 'Message Ann')
    expect(stops().slice(first, first + 4).map((e) => e.getAttribute('aria-label'))).toEqual(['Message Ann', 'Call Ann', 'Message Bob', 'Call Bob'])
    expect(stops().some((e) => e.tabIndex > 0)).toBe(false)
    stops()[first + which]!.focus()
    await type(key)
    expect([at(), joined().length]).toEqual(['/messages/P', which])
  })

  it('a screen reader still hears how they are, although the card has a name of its own', async () => {
    presence = { ann: 'DoNotDisturb' }
    await open()
    expect(document.getElementById(buttons()[0]!.attributes('aria-describedby')!)!.textContent).toBe('Do Not Disturb')
    expect(buttons().every((b) => b.find('svg').attributes('aria-hidden') === 'true')).toBe(true)
  })
})

it('B7: the classes that make it fit on a phone (only a real browser shows the result)', async () => {
  await open()
  const [message, call] = buttons()
  expect(call!.classes()).toEqual(expect.arrayContaining(['h-11', 'w-11', 'shrink-0'])) // 11 × 4 px
  expect(message!.classes()).toEqual(expect.arrayContaining(['min-w-0', 'flex-1']))
  const name = message!.findAll('span').find((s) => s.classes().includes('truncate'))!
  expect(name.text()).toContain('Ann')
  expect(name.element.parentElement!.className).toContain('min-w-0')
})

it.each(['Offline', 'DoNotDisturb'])('B8: someone who is %s can be called like anyone, and nothing says why nobody comes', async (how) => {
  presence = { ann: how }
  await open()
  const like = (id: string) => buttons(id)[1]!.html().replace(/Ann|Bob/g, '')
  expect(like('ann')).toBe(like('bob'))
  await press(buttons()[1])
  expect([joined(), notice(), page.get('[data-call-state]').text()]).toEqual([['join P false'], '', 'Waiting for an answer…'])
  expect(page.get('[data-call]').text()).not.toMatch(/offline|disturb|busy/i)
})
