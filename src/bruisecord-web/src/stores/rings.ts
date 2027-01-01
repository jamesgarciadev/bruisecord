import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

import type { RingDto } from '@/lib/api'

/** `endsAt`: on the clock of performance.now(), which nobody can set. */
export interface Ringing extends RingDto { endsAt: number }

/**
 * Who is calling us now. Notices can come late, twice, or around a lost connection; the rules are in docs/messages-design.md,
 * section 3. Knows nothing of calls or servers, because stores/guilds.ts feeds it.
 */
export const useRingsStore = defineStore('rings', () => {
  /** Oldest first. */
  const list = ref<Ringing[]>([])
  /** Being answered or declined: a request is on its way. Outlives a lost connection, so that there is never a second one. */
  const busy = ref<string[]>([])
  const ended = new Set<string>()
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  /** When the sound has to stop; null while nothing should be heard. */
  const soundUntil = computed(() => {
    const heard = list.value.filter((r) => r.sound && !busy.value.includes(r.ringId))
    return heard.length ? Math.max(...heard.map((r) => r.endsAt)) : null
  })

  /** Always newer than what we have. */
  function ringing(ring: RingDto): void {
    const id = ring.ringId
    if (ended.has(id)) return
    clearTimeout(timers.get(id))
    timers.set(id, setTimeout(() => end(id), ring.remainingMs))
    const now = { ...ring, endsAt: performance.now() + ring.remainingMs }
    const at = list.value.findIndex((r) => r.ringId === id)
    if (at >= 0) {
      list.value[at] = now
      return
    }
    // The server makes the IDs in the order of time. What is left of their time isn't exact enough to sort by.
    const later = list.value.findIndex((r) => r.ringId > id)
    list.value.splice(later < 0 ? list.value.length : later, 0, now)
  }

  /** The rings in `ready`. They can be older than a notice that came before it. */
  function add(rings: RingDto[]): void {
    for (const ring of rings) if (!list.value.some((r) => r.ringId === ring.ringId)) ringing(ring)
  }

  /** Also for one we never saw: its `call.ringing` or `ready` may still be on the way. */
  function end(id: string): void {
    ended.add(id)
    clearTimeout(timers.get(id))
    timers.delete(id)
    list.value = list.value.filter((r) => r.ringId !== id)
  }

  /** The connection dropped: we don't hear what ends now, and the next `ready` says what still rings. */
  function clear(): void {
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    list.value = []
  }

  /** Signed out. */
  function forget(): void {
    clear()
    ended.clear()
    busy.value = []
  }

  /** Before answering or declining; it is silent from here on. False if that is under way already, or the ring is over. */
  function begin(id: string): boolean {
    if (busy.value.includes(id) || !list.value.some((r) => r.ringId === id)) return false
    busy.value.push(id)
    return true
  }

  /** It didn't work: the ring goes on, if it isn't over. */
  function failed(id: string): void {
    busy.value = busy.value.filter((b) => b !== id)
  }

  return { list, busy, soundUntil, ringing, add, end, clear, forget, begin, failed }
})
