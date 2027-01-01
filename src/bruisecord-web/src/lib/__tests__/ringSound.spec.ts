// The sound of a ring, on a fake audio clock. Nothing here can be heard.
import { readdirSync, readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createRingSound } from '@/lib/ringSound'
import { FakeAudioContext } from './fakeAudio'

const blocked = vi.fn<(b: boolean) => void>()
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const audio = (): FakeAudioContext => FakeAudioContext.made[0]!
const webdriver = (on: boolean | undefined) => Object.defineProperty(navigator, 'webdriver', { configurable: true, value: on })

let sound: ReturnType<typeof createRingSound>
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubEnv('MODE', 'production') // opens the gate, but there is only the fake to play on
  vi.stubGlobal('AudioContext', FakeAudioContext)
  FakeAudioContext.reset()
  webdriver(false)
  blocked.mockReset()
  sound = createRingSound(blocked)
})
afterEach(() => {
  sound.close()
  webdriver(undefined)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

async function ring(ms = 30_000): Promise<void> {
  sound.ringUntil(performance.now() + ms)
  await tick()
}

describe('W11: never in a test or an automated browser', () => {
  it('makes no sound in the test mode', async () => {
    vi.stubEnv('MODE', 'test')
    await ring()
    expect(FakeAudioContext.made).toEqual([])
  })

  it('makes no sound in a browser that is driven by a script', async () => {
    webdriver(true)
    await ring()
    await tick(5000)
    expect(FakeAudioContext.made).toEqual([])
    expect(blocked).not.toHaveBeenCalledWith(true)
  })

  it('makes one otherwise, so the two above mean something', async () => {
    await ring()
    expect(audio()?.coming.length).toBeGreaterThan(0)
  })

  it('mutes the browser in every script of voice-harness', () => {
    const folder = `${process.cwd()}/../../tests/voice-harness/`
    const browsers = readdirSync(folder).filter((f) => f.endsWith('.mjs')).flatMap((file) => {
      const code = readFileSync(folder + file, 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
      // Every browser they start has a profile folder of its own; the list of its arguments is around that.
      const parts = code.split('--user-data-dir=${')
      return parts.slice(1).map((after, i) => {
        const before = parts[i]!
        const args = before.slice(before.lastIndexOf('spawn(')) + after.slice(0, after.indexOf(']'))
        return { file, muted: args.includes("'--mute-audio'") }
      })
    })
    expect(browsers.length).toBeGreaterThanOrEqual(7)
    expect(browsers.filter((b) => !b.muted)).toEqual([])
  })
})

describe('W10: made by the page, at the Interface volume', () => {
  it('comes from no file', () => {
    const files = readdirSync(`${process.cwd()}/src`, { recursive: true }).map(String).concat(readdirSync(process.cwd()))
    expect(files.length).toBeGreaterThan(50)
    expect(files.filter((f) => /\.(mp3|ogg|wav|m4a|aac|flac|opus|webm)$/i.test(f))).toEqual([])
  })

  it('is two soft notes that repeat', async () => {
    await ring()
    const coming = audio()?.coming ?? []
    expect(new Set(coming.map((n) => n.freq)).size).toBe(2)
    expect(coming.length).toBeGreaterThanOrEqual(16)
    expect(Math.max(...coming.map((n) => n.level))).toBeLessThanOrEqual(0.25)
  })

  it('has the volume set before, and follows it while it rings', async () => {
    sound.setVolume(1)
    await ring()
    const full = audio()?.coming[0]!.level
    sound.setVolume(0.5)
    expect(audio().coming[0]!.level).toBeCloseTo(full / 2)
    sound.close()
    sound = createRingSound(blocked)
    sound.setVolume(0.25) // nothing has played yet, and there was no call
    await ring()
    expect(FakeAudioContext.made[1]!.coming[0]!.level).toBeCloseTo(full / 4)
  })

  it('is silent at 0', async () => {
    sound.setVolume(0)
    await ring()
    expect(FakeAudioContext.made.flatMap((a) => a.coming)).toEqual([])
  })

  it('cuts what was planned and what is sounding when it stops', async () => {
    await ring()
    await tick(200)
    expect(audio()?.coming[0]!.from).toBeLessThan(0)
    sound.ringUntil(null)
    expect(audio().coming).toEqual([])
  })

  it('can ring again after that', async () => {
    await ring()
    sound.ringUntil(null)
    await tick(5000)
    await ring()
    expect(FakeAudioContext.made).toHaveLength(1)
    expect(audio().coming[0]!.from).toBeLessThan(0.5)
    expect(audio().lasts).toBeGreaterThan(26)
  })
})

describe('W9: planned on the audio clock', () => {
  it('has the whole ring planned at the start, and nothing after its end', async () => {
    await ring()
    expect(audio()?.lasts).toBeGreaterThan(26)
    expect(audio().lasts).toBeLessThanOrEqual(30)
    expect(vi.getTimerCount()).toBe(0) // a hidden tab slows timers down to one a minute
  })

  it('says when the browser blocks it, and then rings only for the time that is left', async () => {
    FakeAudioContext.allowed = false
    await ring()
    await tick(1000)
    expect(blocked).toHaveBeenLastCalledWith(true)
    expect(audio().coming).toEqual([])
    await tick(9000)
    FakeAudioContext.allowed = true
    sound.unlock()
    await tick()
    expect(blocked).toHaveBeenLastCalledWith(false)
    expect(audio().coming[0]!.from).toBeLessThan(0.5)
    expect(audio().lasts).toBeGreaterThan(16)
    expect(audio().lasts).toBeLessThanOrEqual(20)
  })

  it('does not speak of a block while the browser is only starting', async () => {
    await ring()
    await tick(5000)
    expect(audio()?.coming.length).toBeGreaterThan(0)
    expect(blocked).not.toHaveBeenCalledWith(true)
  })

  it('takes the message back when the ring ends first, and a later click starts nothing', async () => {
    FakeAudioContext.allowed = false
    await ring()
    await tick(1000)
    expect(blocked).toHaveBeenLastCalledWith(true)
    sound.ringUntil(null)
    expect(blocked).toHaveBeenLastCalledWith(false)
    FakeAudioContext.allowed = true
    sound.unlock()
    await tick(1000)
    expect(audio().coming).toEqual([])
    expect(blocked).toHaveBeenLastCalledWith(false)
  })

  it('does not ring on past its end when the sound was paused meanwhile, as by a phone call', async () => {
    await ring()
    await tick(5000)
    FakeAudioContext.allowed = false
    audio()?.become('suspended')
    await tick(15_000)
    FakeAudioContext.allowed = true
    audio().become('running')
    await tick()
    expect(audio().lasts).toBeGreaterThan(6)
    expect(audio().lasts).toBeLessThanOrEqual(10)
  })
})

describe('W8: one sound', () => {
  it('goes on evenly when its end changes, and is never there twice', async () => {
    await ring(20_000)
    const first = audio().coming.filter((n) => n.until > 7).map((n) => n.from) // one of them is sounding then
    await tick(7000)
    sound.ringUntil(performance.now() + 30_000) // a second call
    const now = audio().coming.map((n) => n.from)
    expect(now.slice(0, 4).map((f) => f + 7)).toEqual(first.slice(0, 4).map((f) => expect.closeTo(f, 3)))
    expect(new Set(now).size).toBe(now.length)
    expect(audio().lasts).toBeGreaterThan(26)
    sound.ringUntil(performance.now() + 10_000) // that one was answered
    expect(audio().lasts).toBeGreaterThan(6)
    expect(audio().lasts).toBeLessThanOrEqual(10)
  })
})
