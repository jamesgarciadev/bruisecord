import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import { api, ApiError, type LockInGroupDto, type LockInResult } from '@/lib/api'
import { playInviteTone } from '@/lib/sounds'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useNoticesStore } from '@/stores/notices'

/** In one group, with the person who started it. The API enforces it. */
export const MAX_LOCK_IN_PEOPLE = 10

const stateIn = (g: LockInGroupDto, userId: string) => g.people.find((p) => p.userId === userId)?.state

/**
 * Shared Lock In (docs/shared-lock-in-design.md): follows the server's groups for the channel this tab is in, and
 * tells stores/lockIn.ts, which makes the sound, whom to hear. Volumes and mutes stay in this browser.
 */
export const useLockInGroupStore = defineStore('lockInGroup', () => {
  const audio = useAudioStore()
  const auth = useAuthStore()
  const guilds = useGuildsStore()
  const lockIn = useLockInStore()
  const notices = useNoticesStore()

  /** The voice channel this tab is connected to. Another tab in another channel has its own. */
  const channelId = ref<string | null>(null)
  /** Groups we left, until the server's list agrees; true if the request failed. */
  const leaving = ref(new Map<string, { channelId: string; failed: boolean }>())
  /** Lock In was ended while the server was still creating the group. */
  const startCancelled = ref(false)
  const busy = ref(false)
  let start_: { cancelled: boolean } | null = null
  let joining: string | null = null

  const me = computed(() => auth.user?.id ?? '')
  const groups = computed(() => (channelId.value ? (guilds.lockIns[channelId.value] ?? []) : []))
  const listed = computed(() => groups.value.filter((g) => stateIn(g, me.value) && !leaving.value.has(g.id)))
  /** The group we have joined, in this channel. */
  const mine = computed(() =>
    startCancelled.value ? null : (listed.value.find((g) => stateIn(g, me.value) === 'joined') ?? null),
  )
  const waiting = (state: 'invited' | 'declined') =>
    mine.value ? [] : listed.value.filter((g) => stateIn(g, me.value) === state)
  const invitations = computed(() =>
    waiting('invited').map((group) => {
      const e = guilds.lockInInvited
      return { group, from: e?.groupId === group.id ? e.fromUserId : group.starterId } // unknown after a reload
    }),
  )
  const declined = computed(() => waiting('declined'))

  function nameOf(userId: string): string {
    const guildId = guilds.channels.find((c) => c.id === channelId.value)?.guildId
    return guildId ? guilds.voiceStateName(userId, guildId) : 'Someone'
  }

  // ---- what the server says ----

  // Sync: nobody outside the group may be heard first, e.g. when returning to it after a reload.
  watch(
    mine,
    (now, before) => {
      if (now) {
        const others = now.people.map((p) => p.userId).filter((id) => id !== me.value)
        // Our own start is already playing, and the bars may have been moved since. Anything else begins fresh.
        if (lockIn.on && joining !== now.id) lockIn.follow(others)
        else lockIn.start(others)
        joining = null
        if (before?.id !== now.id) return
        const moved = before.people.filter((p) => !others.includes(p.userId) && p.userId !== me.value && inAnother(p.userId))
        if (moved.length) notices.show(moved.map((p) => `${nameOf(p.userId)} joined another Lock In.`).join(' '))
      } else if (before && channelId.value && !leaving.value.has(before.id)) {
        lockIn.stop()
        const removed = groups.value.some((g) => g.id === before.id)
        notices.show(`${removed ? 'You were removed from the Lock In.' : 'Your Lock In has ended.'} You can hear everyone again.`)
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => Object.values(guilds.lockIns).flat(),
    (all) => {
      for (const [id, { channelId: channel, failed }] of leaving.value) {
        const group = all.find((g) => g.id === id)
        if (!group || !stateIn(group, me.value)) leaving.value.delete(id)
        else if (failed) leave(channel, id)
      }
    },
    { flush: 'sync' },
  )

  watch(
    () => guilds.lockInInvited,
    (e) => {
      if (e && e.channelId === channelId.value && audio.connectionSounds) playInviteTone()
    },
    { flush: 'sync' },
  )

  // ---- requests: one at a time, so ending and starting again can't overtake each other ----

  let last: Promise<unknown> = Promise.resolve()
  function inTurn(request: () => Promise<void>): Promise<void> {
    const run = last.then(request)
    last = run.catch(() => undefined)
    return run
  }

  function leave(channel: string, groupId: string): void {
    leaving.value.set(groupId, { channelId: channel, failed: false })
    void inTurn(async () => {
      try {
        await api.leaveLockIn(channel, groupId)
      } catch {
        if (leaving.value.has(groupId)) leaving.value.set(groupId, { channelId: channel, failed: true })
      }
    })
  }

  function explain(skipped: LockInResult['skipped']): void {
    const text = skipped.map(({ userId, reason }) => {
      if (reason === 'in_another') return `${nameOf(userId)} is in another Lock In.`
      return reason === 'not_here' ? `${nameOf(userId)} is no longer here.` : ''
    })
    if (text.some(Boolean)) notices.show(text.filter(Boolean).join(' '))
  }

  // ---- what the user does ----

  /** Works for this user at once, whatever the server says. */
  function start(userIds: string[]): void {
    const channel = channelId.value
    lockIn.start(userIds)
    if (!channel || !lockIn.on) return
    const attempt = { cancelled: false }
    start_ = attempt
    void inTurn(async () => {
      try {
        if (attempt.cancelled) return
        const { group, skipped } = await api.startLockIn(channel, userIds)
        if (attempt.cancelled) {
          if (group) leave(channel, group.id)
        } else explain(skipped)
      } catch (e) {
        if (attempt.cancelled) return
        if (e instanceof ApiError && e.status === 409) {
          lockIn.stop()
          offerToLeave(channel, e.message, () => start(userIds))
        } else notices.show("Couldn't invite the others. Your own Lock In still works.")
      } finally {
        if (start_ === attempt) start_ = null
        startCancelled.value = false
      }
    })
  }

  function cancelStart(): void {
    if (!start_) return
    start_.cancelled = true
    start_ = null
    startCancelled.value = true
  }

  /** "End Lock In": leaves the group too, if it is shared. */
  function end(): void {
    cancelStart()
    if (mine.value && channelId.value) leave(channelId.value, mine.value.id)
    lockIn.stop()
  }

  /** The server has us in another group: a crashed page it hasn't noticed yet, or another tab. */
  function offerToLeave(channel: string, message: string, goOn: () => void): void {
    for (const [other, list] of Object.entries(guilds.lockIns)) {
      const group = list.find((g) => stateIn(g, me.value) === 'joined')
      if (!group) continue
      const run = (): void => {
        if (channelId.value !== channel) return
        leave(other, group.id)
        goOn()
      }
      return notices.show("You're still in another Lock In.", { label: 'Leave it and continue', run })
    }
    notices.show(message)
  }

  async function answer(request: () => Promise<unknown>, on409?: (message: string) => void): Promise<void> {
    busy.value = true
    try {
      await inTurn(async () => void (await request()))
    } catch (e) {
      joining = null
      const message = e instanceof Error ? e.message : 'That did not work. Please try again.'
      if (on409 && e instanceof ApiError && e.status === 409) on409(message)
      else notices.show(message)
    } finally {
      busy.value = false
    }
  }

  async function join(groupId: string): Promise<void> {
    const channel = channelId.value
    if (!channel) return
    joining = groupId
    await answer(
      () => api.joinLockIn(channel, groupId),
      (message) => offerToLeave(channel, message, () => void join(groupId)),
    )
  }

  async function decline(groupId: string): Promise<void> {
    const channel = channelId.value
    if (channel) await answer(() => api.declineLockIn(channel, groupId))
  }

  /** Add someone to our Lock In, or take them out. In a shared one the list changes when the server says so. */
  async function toggle(userId: string): Promise<void> {
    const [channel, group] = [channelId.value, mine.value]
    if (!channel || !group) return lockIn.togglePick(userId)
    await answer(async () => {
      if (stateIn(group, userId)) await api.removeFromLockIn(channel, group.id, userId)
      else explain((await api.inviteToLockIn(channel, group.id, [userId])).skipped)
    })
  }

  // ---- for the screens ----

  /** Joined a group that isn't ours, in any channel. A place that is only being held doesn't count. */
  function inAnother(userId: string): boolean {
    return Object.values(guilds.lockIns).some((list) =>
      list.some((g) => g.id !== mine.value?.id && g.people.some((p) => p.userId === userId && p.state === 'joined' && !p.away)),
    )
  }

  /** Why toggle() can't be used on this person; '' if it can. */
  function pickProblem(userId: string): string {
    const LAST = 'The last one: end the Lock In instead'
    const group = mine.value
    if (group && stateIn(group, userId)) {
      if (group.starterId !== me.value) return 'Only the person who started it can remove someone'
      return group.people.length === 2 ? LAST : ''
    }
    if (!group && lockIn.on && lockIn.groupOf(userId) === 'chosen') return lockIn.picks.length === 1 ? LAST : ''
    if (inAnother(userId)) return 'In another Lock In'
    return group && group.people.length >= MAX_LOCK_IN_PEOPLE ? `A Lock In can have at most ${MAX_LOCK_IN_PEOPLE} people` : ''
  }

  /** Their group's number in that channel, 1 and up; 0 if they haven't joined one there. */
  function numberOf(channel: string, userId: string): number {
    return (guilds.lockIns[channel] ?? []).findIndex((g) => stateIn(g, userId) === 'joined') + 1
  }

  // ---- called by the voice store ----

  /** Connected. If the server kept our place in a group, this returns to it. */
  function enter(channel: string): void {
    channelId.value = channel
  }

  /**
   * No longer in the channel. `onPurpose`: the user left or switched, or a moderator took them out. Otherwise the
   * connection was lost, and the server keeps their place for a minute.
   */
  function exit(onPurpose: boolean): void {
    const channel = channelId.value
    if (onPurpose) {
      cancelStart()
      if (channel) for (const g of listed.value) leave(channel, g.id)
    }
    joining = null
    channelId.value = null
    lockIn.stop()
  }

  return {
    channelId, busy, mine, invitations, declined, groups,
    start, end, join, decline, toggle, enter, exit,
    nameOf, inAnother, pickProblem, numberOf,
  }
})
