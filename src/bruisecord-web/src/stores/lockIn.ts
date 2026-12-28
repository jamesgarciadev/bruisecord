import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

/**
 * Lock In: hear the people you picked, and turn everyone else down or off
 * (docs/room-mute-and-lock-in-design.md, part F). It only changes what this user hears, so nothing here
 * may reach the API or LiveKit. Who is in a shared group comes from stores/lockInGroup.ts. The volumes are applied through effectiveVolume() in stores/audio.ts.
 */
/** The two bars can make a quiet group louder than normal; nothing else can. */
export const MAX_GROUP_VOLUME = 1.5

export type LockInGroup = 'chosen' | 'others'

interface Bar {
  volume: number
  muted: boolean
}

const KEY = 'bruisecord.lockIn.v1'
const DEFAULTS = { chosen: 1, others: 0.3 }

function level(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(MAX_GROUP_VOLUME, Math.max(0, v)) : fallback
}

function load(): { picks: string[]; chosen: number; others: number } {
  let saved: Record<string, unknown> = {}
  try {
    saved = (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown> | null) ?? {}
  } catch {
    /* damaged: start fresh */
  }
  return {
    picks: Array.isArray(saved.picks) ? saved.picks.filter((id) => typeof id === 'string') : [],
    chosen: level(saved.chosen, DEFAULTS.chosen),
    others: level(saved.others, DEFAULTS.others),
  }
}

export const useLockInStore = defineStore('lockIn', () => {
  const saved = load()
  const on = ref(false)
  /** User ids, so someone who drops out and returns is still chosen. */
  const picks = ref<string[]>(saved.picks)
  const bars = ref<Record<LockInGroup, Bar>>({
    chosen: { volume: saved.chosen, muted: false },
    others: { volume: saved.others, muted: true },
  })

  // Picks and levels are remembered for next time; that it was on is not, so nobody is silently missing.
  watch(
    [picks, bars],
    () => {
      try {
        const { chosen, others } = bars.value
        localStorage.setItem(KEY, JSON.stringify({ picks: picks.value, chosen: chosen.volume, others: others.volume }))
      } catch {
        /* private mode: kept in memory */
      }
    },
    { deep: true },
  )

  /** Anyone not picked is in "others", including people who join later. */
  function groupOf(userId: string): LockInGroup {
    return picks.value.includes(userId) ? 'chosen' : 'others'
  }

  /** What Lock In multiplies this person's volume with. */
  function gainFor(userId: string): number {
    if (!on.value) return 1
    const bar = bars.value[groupOf(userId)]
    return bar.muted ? 0 : bar.volume
  }

  function start(userIds: string[]): void {
    if (userIds.length === 0) return
    picks.value = [...userIds]
    bars.value.chosen.muted = false
    bars.value.others.muted = true
    on.value = true
  }

  /** The shared group's people changed; the bars stay as they are. */
  function follow(userIds: string[]): void {
    picks.value = [...userIds]
  }

  function stop(): void {
    on.value = false
  }

  /** Move someone between the groups. The last pick stays: with none, Lock In would only be a deafen. */
  function togglePick(userId: string): void {
    if (groupOf(userId) === 'others') picks.value = [...picks.value, userId]
    else if (picks.value.length > 1) picks.value = picks.value.filter((id) => id !== userId)
  }

  function setVolume(group: LockInGroup, volume: number): void {
    bars.value[group] = { volume: level(volume, DEFAULTS[group]), muted: false }
  }

  function toggleMute(group: LockInGroup): void {
    bars.value[group].muted = !bars.value[group].muted
  }

  return { on, picks, bars, groupOf, gainFor, start, follow, stop, togglePick, setVolume, toggleMute }
})
