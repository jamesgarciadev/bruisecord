// Connecting a device with a code, losing access, making codes and the Owner's page.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import ConnectCodePane from '@/components/settings/ConnectCodePane.vue'
import PeoplePane from '@/components/settings/PeoplePane.vue'
import SettingsOverlay from '@/components/settings/SettingsOverlay.vue'
import { watchAccess } from '@/lib/access'
import { api, setAccessToken, type InstanceOverview, type PairingStatus } from '@/lib/api'
import router from '@/router'
import { useAuthStore } from '@/stores/auth'
import { useDeviceStore } from '@/stores/device'
import { useNoticesStore } from '@/stores/notices'
import ConnectView from '@/views/ConnectView.vue'
import HomeView from '@/views/HomeView.vue'
import RegisterView from '@/views/RegisterView.vue'

const h = vi.hoisted(() => ({ dropped: (() => {}) as () => void }))
vi.mock('@/lib/gateway', () => ({
  connectGateway: async () => undefined,
  disconnectGateway: async () => undefined,
  onGatewayDropped: (fn: () => void) => (h.dropped = fn),
  onGatewayEvent: () => () => {},
  gateway: {},
}))
vi.mock('@/stores/voice', () => ({ useVoiceStore: () => ({ participants: [], leave: () => {} }) }))

const status = (over: Partial<PairingStatus> = {}): PairingStatus => ({
  required: true, paired: true, deviceId: 'd1', needsSetup: false, canRegister: true, ...over,
})
const me = (instanceRole: string) => ({ id: 'me', username: 'me', displayName: 'Me', email: 'me@x.y', status: 'Online', instanceRole })

type Reply = { status?: number; body?: unknown }
let replies: Record<string, (body: unknown) => Reply | Promise<Reply>>
let sent: Array<{ what: string; body: unknown }>
const asked = (what: string) => sent.filter((s) => s.what === what)
const last = (what: string) => asked(what).slice(-1)[0]?.body

beforeEach(async () => {
  setActivePinia(createPinia())
  setAccessToken(null)
  sent = []
  replies = {
    'GET /api/pairing': () => ({ body: status() }),
    'POST /api/auth/refresh': () => ({ status: 401, body: { detail: 'no' } }),
  }
  vi.stubGlobal('fetch', async (path: string, init: { method: string; body?: string }) => {
    const what = `${init.method} ${path}`
    const body = init.body ? JSON.parse(init.body) : undefined
    sent.push({ what, body })
    const res = (await replies[what]?.(body)) ?? { status: 404, body: { detail: 'not found' } }
    const code = res.status ?? 200
    return { ok: code < 400, status: code, statusText: '', text: async () => JSON.stringify(res.body ?? null) }
  })
  vi.stubGlobal('confirm', vi.fn(() => true))
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})
/** A page load at this address. */
async function open(path: string): Promise<void> {
  await router.replace(path)
  await flushPromises()
}
const at = () => router.currentRoute.value
const signIn = (role = 'Member') => {
  setAccessToken('t')
  useAuthStore().user = me(role) as never
  useAuthStore().initialized = true
}

describe('getting in', () => {
  it('asks a new device for a code first, and remembers where it was going', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    await open('/invite/abc')
    expect(at().name).toBe('connect')
    expect(at().query.redirect).toBe('/invite/abc')
    expect(asked('POST /api/auth/refresh')).toHaveLength(0)
    await open('/register')
    expect(at().name).toBe('connect')
  })

  it.each([
    ['codes are not required', { body: status({ required: false, paired: false }) }],
    ['the server is older', { status: 404 }],
  ])('goes to the login page as before when %s', async (_, reply) => {
    replies['GET /api/pairing'] = () => reply
    await open('/connect')
    await open('/login')
    expect(at().name).toBe('login')
    await open('/register')
    expect(asked('GET /api/pairing')).toHaveLength(1)
  })

  it('asks again on the next page if the server could not be reached', async () => {
    replies['GET /api/pairing'] = () => ({ status: 502 })
    await open('/connect')
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    await open('/login')
    expect(at().name).toBe('connect')
  })

  it('sends the code and offers to log in or register', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    await open('/invite/abc')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    const button = w.get('button[type=submit]')
    await w.get('input[name=code]').setValue('12345')
    expect(button.attributes('disabled')).toBeDefined()
    await w.get('input[name=code]').setValue('123 456')
    await w.get('input[name=device]').setValue('Laptop')
    replies['POST /api/pairing'] = () => ({ status: 403, body: { detail: 'That code is wrong.' } })
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[role=alert]').text()).toBe('That code is wrong.')

    replies['POST /api/pairing'] = () => ({ status: 204 })
    replies['GET /api/pairing'] = () => ({ body: status() })
    await w.get('input[name=code]').setValue('123456')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(last('POST /api/pairing')).toEqual({ code: '123456', name: 'Laptop', type: 'browser' })
    expect(w.findAll('a').map((a) => a.attributes('href'))).toEqual(['/register?redirect=/invite/abc', '/login?redirect=/invite/abc'])
  })

  it.each([false, true])('asks for the setup code while nobody owns the server, and ends an older login (codes required: %s)', async (required) => {
    replies['GET /api/pairing'] = () => ({ body: status({ required, paired: false, needsSetup: true }) })
    replies['POST /api/auth/refresh'] = () => ({ body: { user: me('Member'), accessToken: 't' } })
    replies['POST /api/pairing'] = () => ({ status: 204 })
    replies['POST /api/auth/logout'] = () => ({ status: 204 })
    await open(`/connect?n=${required}`) // the router ignores going where it already is
    const w = mount(ConnectView, { global: { plugins: [router] } })
    await w.get('input[name=code]').setValue('abcd-efgh-jklm-npqr')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(asked('POST /api/pairing')[0]!.body).toMatchObject({ code: 'abcdefghjklmnpqr' })
    expect(asked('POST /api/auth/logout')).toHaveLength(1)
    expect(w.text()).toContain('becomes the owner')
  })

  it('says so when a setup code is typed where a 6-digit code belongs', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    await open('/connect?n=mixed')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    await w.get('input[name=code]').setValue('123456')
    expect(w.text()).not.toContain('That\'s a setup code')
    await w.get('input[name=code]').setValue('abcd-efgh')
    expect(w.get('[role=status]').text()).toBe("That's a setup code. You need a 6-digit code, made in the Mist app under Connect a friend.")
    expect(w.get('button[type=submit]').attributes('disabled')).toBeDefined()
  })

  it('warns before a setup code takes the place of the owner\'s devices', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    await open('/connect?n=lost')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    const swap = () => w.findAll('button').find((b) => b.attributes('type') === 'button')!
    expect(swap().text()).toBe('Lost access to the Owner account?')
    await swap().trigger('click')
    expect(w.get('h1').text()).toBe('Get back into the Owner account')
    expect(w.text()).toContain("disconnects all the Owner's other devices")
    await swap().trigger('click')
    expect(w.get('h1').text()).toBe('Connect to Mist')
  })

  it('does not warn while the server has no owner', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false, needsSetup: true }) })
    await open('/connect?n=first')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    expect(w.get('h1').text()).toBe('Set up Mist')
    expect(w.text()).not.toContain('disconnects')
  })

  it('does not lead the owner of an older server to a new account', async () => {
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false, needsSetup: true }) })
    replies['POST /api/pairing'] = () => ({ status: 204 })
    await open('/connect?n=setup')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    await flushPromises()
    replies['GET /api/pairing'] = () => ({ body: status({ paired: true, needsSetup: true, canRegister: true }) })
    await w.get('input[name=code]').setValue('ABCDEFGHJKMNPQRS')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.text()).toContain('used Mist on this server before, log in with that account')
    const links = w.findAll('a')
    expect(links.map((l) => l.text())).toEqual(['I already have an account', 'Create an account'])
    expect(links[0]!.classes()).toContain('bg-brand')
    expect(links[1]!.classes()).not.toContain('bg-brand')
  })

  it('says that it is the Windows app when it runs in it', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Windows NT 10.0) Chrome/159 Safari/537.36 Edg/159 MistWindows/1')
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    replies['POST /api/pairing'] = () => ({ status: 204 })
    await open('/connect?n=app')
    const w = mount(ConnectView, { global: { plugins: [router] } })
    await w.get('input[name=code]').setValue('123456')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(last('POST /api/pairing')).toEqual({ code: '123456', name: 'Mist on Windows', type: 'windows' })
    vi.restoreAllMocks()
  })

  it('tells on the sign-up page what the owner sees, and that a new account needs a new code', async () => {
    await open('/login')
    const device = useDeviceStore()
    const w = mount(RegisterView, { global: { plugins: [router] } })
    expect(w.text()).toContain('addresses you connect from')
    expect(w.text()).not.toContain('Invite code')
    expect(w.text()).not.toContain('needs its own code')
    device.status = status({ canRegister: false })
    await flushPromises()
    expect(w.text()).toContain('needs its own code')
    device.status = status({ required: false })
    await flushPromises()
    expect(w.text()).toContain('Invite code')
  })
})

describe('losing access', () => {
  const inside = async (role?: string) => {
    signIn(role)
    watchAccess(router)
    await open('/guild/g1?x=1')
    expect(at().name).toBe('guild')
  }

  it('a removed device goes to the code page on its next request', async () => {
    await inside()
    replies['GET /api/guilds'] = () => ({ status: 403, body: { detail: 'x', code: 'device_required' } })
    await expect(api.listGuilds()).rejects.toThrow('x')
    await flushPromises()
    expect(at().name).toBe('connect')
    expect(at().query.redirect).toBe('/guild/g1?x=1')
    expect(useAuthStore().isAuthenticated).toBe(false)
    expect(useNoticesStore().text).toContain('This device was removed')
  })

  it('a removed device that finds out while renewing its login goes there too', async () => {
    await inside()
    replies['GET /api/guilds'] = () => ({ status: 401, body: { detail: 'expired' } })
    replies['POST /api/auth/refresh'] = () => ({ status: 403, body: { code: 'device_required' } })
    await expect(api.listGuilds()).rejects.toThrow('expired')
    await flushPromises()
    expect(at().name).toBe('connect')
    expect(useNoticesStore().text).toContain('This device was removed')
  })

  it('a removed device goes there by itself when the connection is cut', async () => {
    await inside()
    replies['GET /api/pairing'] = () => ({ body: status({ paired: false }) })
    h.dropped()
    await flushPromises()
    expect(at().name).toBe('connect')
  })

  it.each([['a hiccup', { body: status() }], ['the server is restarting', { status: 502 }]])('stays when it is only %s', async (_, reply) => {
    await inside()
    replies['GET /api/pairing'] = () => reply
    h.dropped()
    await flushPromises()
    expect(at().name).toBe('guild')
    expect(useAuthStore().isAuthenticated).toBe(true)
  })

  it('a disabled account goes to the login page', async () => {
    await inside()
    replies['GET /api/guilds'] = () => ({ status: 401, body: { detail: 'expired' } })
    replies['POST /api/auth/refresh'] = () => ({ status: 403, body: { detail: 'This account has been disabled.' } })
    await expect(api.listGuilds()).rejects.toThrow('expired')
    await flushPromises()
    expect(at().name).toBe('login')
    expect(useNoticesStore().text).toBe('You were signed out.')
  })

  it('stays signed in when renewing the login fails for another reason', async () => {
    await inside()
    replies['GET /api/guilds'] = () => ({ status: 401, body: { detail: 'expired' } })
    replies['POST /api/auth/refresh'] = () => ({ status: 502 })
    await expect(api.listGuilds()).rejects.toThrow('expired')
    await flushPromises()
    expect(at().name).toBe('guild')
  })

  it('an ordinary refusal changes nothing', async () => {
    await inside()
    replies['GET /api/guilds'] = () => ({ status: 403, body: { detail: 'Not yours.' } })
    await expect(api.listGuilds()).rejects.toThrow('Not yours.')
    await flushPromises()
    expect(at().name).toBe('guild')
  })
})

describe('making a code', () => {
  const code = (value: string, seconds: number) => ({ body: { code: value, expiresAt: new Date(Date.now() + seconds * 1000).toISOString() } })

  it('shows the live code again, counts down, and replaces it on request', async () => {
    vi.useFakeTimers()
    replies['GET /api/instance/pairing-code'] = () => code('012345', 100)
    replies['POST /api/instance/pairing-code'] = () => code('777777', 180)
    const w = mount(ConnectCodePane)
    await flushPromises()
    expect(w.get('[data-code]').text()).toBe('012345')
    expect(w.text()).toContain('1:40')
    expect(w.text()).toContain('The current code stops working')
    await vi.advanceTimersByTimeAsync(1000)
    expect(w.text()).toContain('1:39')
    await w.get('button').trigger('click')
    await flushPromises()
    expect(w.get('[data-code]').text()).toBe('777777')
    expect(w.text()).toContain('3:00')
    w.unmount()
  })

  it.each([['used', 1, 'device is connected'], ['run out', 200, 'has run out']])('says so when it was %s', async (_, seconds, text) => {
    vi.useFakeTimers()
    const first = code('012345', 180)
    replies['GET /api/instance/pairing-code'] = () => first
    const w = mount(ConnectCodePane)
    await flushPromises()
    if (seconds === 1) replies['GET /api/instance/pairing-code'] = () => ({ status: 204 })
    await vi.advanceTimersByTimeAsync(seconds === 1 ? 4000 : 181_000)
    expect(w.find('[data-code]').exists()).toBe(false)
    expect(w.text()).toContain(text)
    w.unmount()
  })

  it('stops asking when the page is closed', async () => {
    vi.useFakeTimers()
    replies['GET /api/instance/pairing-code'] = () => code('012345', 180)
    const w = mount(ConnectCodePane)
    await flushPromises()
    w.unmount()
    const before = sent.length
    await vi.advanceTimersByTimeAsync(20_000)
    expect(sent.length).toBe(before)
  })
})

describe("the Owner's page", () => {
  const at0 = '2026-12-28T10:00:00Z'
  const account = (id: string, role: string, disabled = false) => ({ id, username: id, displayName: null, role, disabled, createdAt: at0, lastSeenAt: at0 })
  const device = (id: string, accountIds: string[]) => ({ id, name: `Device ${id}`, type: 'windows', pairedById: 'olga', pairedAt: at0, lastUsedAt: at0, accountIds })
  let page: InstanceOverview
  beforeEach(() => {
    page = {
      accounts: [account('fred', 'Member'), account('olga', 'Owner')],
      devices: [device('d1', ['olga']), device('d2', ['fred', 'olga']), device('d3', [])],
      addresses: [
        { address: '203.0.113.3', userId: 'fred', deviceId: 'd2', lastAt: at0 }, { address: '203.0.113.3', userId: 'fred', deviceId: 'd1', lastAt: at0 },
        { address: '203.0.113.9', userId: null, deviceId: 'd3', lastAt: at0 },
      ],
    } as InstanceOverview
    replies['GET /api/instance/accounts'] = () => ({ body: page })
    useDeviceStore().status = status()
  })
  const show = async () => {
    const w = mount(PeoplePane)
    await flushPromises()
    return w
  }

  it('lists people with their devices and addresses, and devices nobody uses yet', async () => {
    const w = await show()
    const fred = w.get('[data-account=fred]')
    expect(fred.findAll('[data-device]').map((d) => d.attributes('data-device'))).toEqual(['d2'])
    expect(fred.text().match(/203\.0\.113\.3/g)).toHaveLength(1)
    const olga = w.get('[data-account=olga]')
    expect(olga.get('[data-device=d1]').text()).toContain('this device')
    expect(olga.get('[data-device=d2]').text()).not.toContain('this device')
    expect(olga.find('select').exists()).toBe(false) // nothing to change about the Owner
    expect(w.get('[data-unused]').text()).toContain('203.0.113.9')
  })

  it('changes a role, and shows the old one if that fails', async () => {
    const w = await show()
    const select = () => w.get<HTMLSelectElement>('[data-account=fred] select')
    replies['PATCH /api/instance/accounts/fred'] = () => ({ status: 409, body: { detail: 'No.' } })
    await select().setValue('Admin')
    await flushPromises()
    expect(select().element.value).toBe('Member')
    expect(w.get('[role=alert]').text()).toBe('No.')

    replies['PATCH /api/instance/accounts/fred'] = () => {
      page = { ...page, accounts: [account('fred', 'Admin') as never, page.accounts[1]!] }
      return { status: 204 }
    }
    await select().setValue('Admin')
    await flushPromises()
    expect(last('PATCH /api/instance/accounts/fred')).toEqual({ role: 'Admin' })
    expect(select().element.value).toBe('Admin')
    expect(w.find('[role=alert]').exists()).toBe(false)
  })

  it('disables, enables and removes only after a yes', async () => {
    replies['PATCH /api/instance/accounts/fred'] = () => ({ status: 204 })
    replies['DELETE /api/instance/devices/d2'] = () => ({ status: 204 })
    const w = await show()
    const press = async (box: string, text: string) => {
      await w.get(box).findAll('button').find((b) => b.text() === text)!.trigger('click')
      await flushPromises()
    }
    vi.mocked(window.confirm).mockReturnValue(false)
    await press('[data-account=fred]', 'Disable')
    await press('[data-account=fred] [data-device=d2]', 'Remove')
    expect(sent.every((s) => s.what.startsWith('GET'))).toBe(true)
    vi.mocked(window.confirm).mockReturnValue(true)
    await press('[data-account=fred]', 'Disable')
    expect(asked('PATCH /api/instance/accounts/fred')[0]!.body).toEqual({ disabled: true })
    await press('[data-account=fred] [data-device=d2]', 'Remove')
    expect(vi.mocked(window.confirm).mock.lastCall![0]).toContain('fred, olga') // everyone it affects
    expect(asked('DELETE /api/instance/devices/d2')).toHaveLength(1)
    page = { ...page, accounts: [account('fred', 'Member', true) as never, page.accounts[1]!] }
    await press('[data-account=olga] [data-device=d2]', 'Remove') // reloads
    await press('[data-account=fred]', 'Enable')
    expect(last('PATCH /api/instance/accounts/fred')).toEqual({ disabled: false })
  })

  it('is within reach before there is any server', async () => {
    signIn('Owner')
    replies['GET /api/guilds'] = () => ({ body: [] })
    const w = mount(HomeView, { global: { plugins: [router], stubs: { VoiceSettingsPane: true } } })
    await flushPromises()
    await w.get('button[title="User settings"]').trigger('click')
    expect(w.text()).toContain('Connect a friend')
    await w.get('button[title^="Close settings"]').trigger('click')
    expect(w.text()).not.toContain('Connect a friend')
    w.unmount()
  })

  it.each([['Owner', true, true], ['Admin', true, false], ['Member', false, false]])('%s finds the right pages in the settings', (role, codes, people) => {
    signIn(role)
    const w = mount(SettingsOverlay, { global: { plugins: [router], stubs: { VoiceSettingsPane: true } } })
    expect(w.text().includes('Connect a friend')).toBe(codes)
    expect(w.text().includes('People & devices')).toBe(people)
    w.unmount()
  })
})
