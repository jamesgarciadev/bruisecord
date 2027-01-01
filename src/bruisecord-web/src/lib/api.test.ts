// Renewing the login: for the live connection, across tabs, and what happens when it fails.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { api, freshAccessToken, onAccessLost, setAccessToken } from '@/lib/api'

const MINUTE = 60_000
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
let asked: Array<{ path: string; signal: unknown }>
/** The answer to the next requests for a new pass. */
let answer: () => Promise<{ status: number; body: unknown }>
const lost = vi.fn<(what: string) => void>()

beforeEach(() => {
  vi.useFakeTimers()
  asked = []
  lost.mockClear()
  onAccessLost(lost)
  answer = async () => ({ status: 200, body: { accessToken: 'new' } })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    asked.push({ path, signal: init.signal })
    const { status, body } = path === '/api/auth/refresh' ? await answer() : { status: 401, body: { detail: 'no' } }
    return { ok: status < 400, status, statusText: '', text: async () => JSON.stringify(body) }
  })
  setAccessToken('old')
})
afterEach(async () => {
  await pass(0)
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('takes the pass it has while that is younger than 10 minutes, and then asks for a new one first', async () => {
  await pass(9 * MINUTE)
  expect(await freshAccessToken()).toBe('old')
  expect(asked).toEqual([])
  await pass(2 * MINUTE)
  expect(await freshAccessToken()).toBe('new')
  await pass(9 * MINUTE)
  expect(await freshAccessToken()).toBe('new')
  expect(asked).toHaveLength(1)
})

it('never cancels or repeats a request for a new pass that is under way, however often it is needed', async () => {
  let done!: () => void
  answer = () => new Promise((r) => (done = () => r({ status: 200, body: { accessToken: 'new' } })))
  await pass(16 * MINUTE)
  const waiting = [freshAccessToken(), freshAccessToken(), api.listGuilds().catch(() => undefined)]
  await pass(MINUTE)
  void freshAccessToken()
  await pass(0)
  expect(asked.filter((a) => a.path === '/api/auth/refresh')).toEqual([{ path: '/api/auth/refresh', signal: undefined }])
  done()
  await pass(0)
  expect((await Promise.all(waiting)).slice(0, 2)).toEqual(['new', 'new'])
})

it.each([401, 403])('leaves the app when the login is refused (%s)', async (status) => {
  answer = async () => ({ status, body: { detail: 'no' } })
  await pass(11 * MINUTE)
  expect(await freshAccessToken()).toBeNull()
  expect(lost.mock.calls).toEqual([['session']])
})

it.each([503, 429, 0])('keeps the login when the server is broken or out of reach (%s), and still notices a refusal later', async (status) => {
  answer = async () => {
    if (!status) throw new TypeError('Failed to fetch')
    return { status, body: { detail: 'x' } }
  }
  await pass(20 * MINUTE)
  expect(await freshAccessToken()).toBe('old')
  await pass(0)
  await expect(api.listGuilds()).rejects.toThrow('no')
  expect(lost).not.toHaveBeenCalled()
  await pass(0)
  answer = async () => ({ status: 401, body: { detail: 'no' } })
  expect(await freshAccessToken()).toBeNull()
  expect(lost).toHaveBeenCalledTimes(1)
})

it.each([200, 401])('does not touch the next login when the answer for the last one comes late (%s)', async (status) => {
  let done!: () => void
  answer = () => new Promise((r) => (done = () => r({ status, body: { accessToken: 'new' } })))
  await pass(20 * MINUTE)
  const waiting = freshAccessToken()
  await pass(0)
  setAccessToken(null)
  setAccessToken('someone else')
  done()
  expect(await waiting).toBe('someone else')
  expect(lost).not.toHaveBeenCalled()
})

it('lets one tab after the other ask, because the server takes a second use of the same cookie for theft', async () => {
  let others!: () => void
  const queue = new Promise<void>((r) => (others = r))
  const request = vi.fn<(name: string, work: () => Promise<unknown>) => Promise<unknown>>(async (_, work) => {
    await queue // another tab is at it
    return work()
  })
  vi.stubGlobal('navigator', { locks: { request } })
  await pass(20 * MINUTE)
  const waiting = freshAccessToken()
  await pass(3000)
  expect(asked).toEqual([])
  others()
  expect(await waiting).toBe('new')
  expect(asked).toHaveLength(1)
  expect(request).toHaveBeenCalledTimes(1)
})

it('goes on with the old one after 1.5 s while that is still good, but not when it has expired', async () => {
  let done!: () => void
  answer = () => new Promise((r) => (done = () => r({ status: 200, body: { accessToken: 'new' } })))
  const got = vi.fn<(token: string | null) => void>()
  await pass(11 * MINUTE)
  void freshAccessToken().then(got)
  await pass(1400)
  expect(got).not.toHaveBeenCalled()
  await pass(200)
  expect(got).toHaveBeenCalledWith('old')
  got.mockClear()
  await pass(4 * MINUTE)
  void freshAccessToken().then(got)
  await pass(5000)
  expect(got).not.toHaveBeenCalled()
  done()
  await pass(0)
  expect(got).toHaveBeenCalledWith('new')
})
