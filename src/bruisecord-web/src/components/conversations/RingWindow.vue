<script setup lang="ts">
// Who is calling, with Answer and Decline, on every page (docs/messages-design.md, section 3). The server decides whether it may be heard.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'

import { api, ApiError } from '@/lib/api'
import { CALL_ENDED, personName, titleOf } from '@/lib/conversations'
import { createRingSound } from '@/lib/ringSound'
import { useAudioStore } from '@/stores/audio'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useNoticesStore } from '@/stores/notices'
import { useRingsStore, type Ringing } from '@/stores/rings'
import { useVoiceStore } from '@/stores/voice'

const router = useRouter()
const audio = useAudioStore()
const auth = useAuthStore()
const conversations = useConversationsStore()
const notices = useNoticesStore()
const rings = useRingsStore()
const voice = useVoiceStore()

// ---- what it shows ----

/** One place per ring. Null: that ring is over, and its place stays empty so that the buttons below don't move under the mouse. */
const places = ref<Array<{ id: string; ring: Ringing | null }>>([])
watch(
  () => [...rings.list],
  (now) => {
    const next = places.value.map(({ id }) => ({ id, ring: now.find((r) => r.ringId === id) ?? null }))
    now.forEach((ring, i) => {
      if (next.some((p) => p.id === ring.ringId)) return
      const before = now[i - 1]?.ringId
      next.splice(next.findIndex((p) => p.id === before) + 1, 0, { id: ring.ringId, ring })
    })
    places.value = now.length ? next : []
  },
  { immediate: true },
)

const where = (r: Ringing): string => {
  const c = conversations.find(r.conversationId)
  return c?.kind === 'group' ? titleOf(c, auth.user?.id) : ''
}
/** Judged by the call in this window, which the server may not know of yet. */
const leavesThis = (r: Ringing): boolean => voice.inRoom && voice.channelId !== r.conversationId
const elsewhere = computed(() => !voice.inRoom && rings.list.some((r) => r.leavesCall))

// ---- the sound ----

const blocked = ref(false)
const sound = createRingSound((b) => (blocked.value = b))
// At once: answering has to be silent before anything else happens.
watch(() => audio.soundsVolume, (v) => sound.setVolume(v), { immediate: true, flush: 'sync' })
watch(() => (audio.soundsVolume > 0 ? rings.soundUntil : null), (until) => sound.ringUntil(until), { immediate: true, flush: 'sync' })

/** The browser allows sound only from inside a click or a key. Our own buttons see to it themselves, once their ring is silent. */
function unlock(e: Event): void {
  if (!(e.target instanceof Element && e.target.closest('[data-ring] button'))) sound.unlock()
}
const GESTURES = ['pointerdown', 'pointerup', 'click', 'keydown'] as const

// ---- the keyboard ----

// It never takes the focus by itself: someone typing could answer by accident, and open their microphone.
const box = ref<HTMLElement | null>(null)
let cameFrom: HTMLElement | null = null
function onKey(e: KeyboardEvent): void {
  if (e.key !== 'F8' || !box.value) return
  e.preventDefault()
  const at = document.activeElement
  if (at instanceof HTMLElement && !box.value.contains(at)) cameFrom = at
  box.value.focus()
}
// The focused button went away with its ring.
watch(places, async () => {
  if (!box.value?.contains(document.activeElement)) return
  await nextTick()
  if (!box.value) cameFrom?.focus()
  else if (!box.value.contains(document.activeElement)) box.value.focus()
})

onMounted(() => {
  window.addEventListener('keydown', onKey)
  for (const type of GESTURES) window.addEventListener(type, unlock, true)
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  for (const type of GESTURES) window.removeEventListener(type, unlock, true)
  sound.close()
})

// ---- answer and decline ----

/** Silences the ring and asks the server, once per click. True if that worked and we are still signed in. */
async function settle(r: Ringing, request: () => Promise<unknown>, again?: () => void): Promise<boolean> {
  if (!rings.begin(r.ringId)) return false
  sound.unlock() // for the other rings
  const me = auth.user?.id
  const gone = (): boolean => auth.user?.id !== me
  try {
    await request()
    if (gone()) return false
    rings.end(r.ringId)
    return true
  } catch (e) {
    if (gone()) return false
    if (e instanceof ApiError && (e.status === 404 || e.status === 409)) {
      rings.end(r.ringId)
      notices.show(CALL_ENDED)
      return false
    }
    rings.failed(r.ringId)
    if (rings.list.some((x) => x.ringId === r.ringId)) notices.show("That didn't work. Please try again.")
    else if (again) notices.show("Couldn't join the call.", { label: 'Try again', run: again })
    return false
  }
}

async function answer(r: Ringing): Promise<void> {
  void voice.enableSound() // inside the click
  const id = r.conversationId
  const me = auth.user?.id
  const ask = async (): Promise<void> => {
    await api.answerRing(id)
    // A call in a conversation that the page doesn't know is ended at once (lib/session.ts).
    if (auth.user?.id === me && !conversations.find(id)) await conversations.fetch(id)
  }
  if (!(await settle(r, ask, () => void answerLate(id, ask)))) return
  enter(id)
}

/** The ring is over, but the call may still be on. */
async function answerLate(id: string, ask: () => Promise<void>): Promise<void> {
  const me = auth.user?.id
  if (!me) return
  void voice.enableSound()
  try {
    await ask()
    if (auth.user?.id === me) enter(id)
  } catch (e) {
    const over = e instanceof ApiError && (e.status === 404 || e.status === 409)
    if (auth.user?.id === me) notices.show(over ? CALL_ENDED : "Couldn't join the call.")
  }
}

/** Joins only if the call is still on, so that we never call back someone who just hung up. */
function enter(id: string): void {
  void voice.join(id, true)
  void router.push({ name: 'conversation', params: { conversationId: id } })
}

const decline = (r: Ringing): Promise<boolean> => settle(r, () => api.declineRing(r.conversationId))

// As wide and high as each other whatever they say, so that they never move.
const button = 'h-11 min-w-0 flex-1 rounded px-2 text-sm font-medium leading-tight text-white hover:opacity-90'
</script>

<template>
  <!-- Always there: screen readers only announce changes inside an existing region. -->
  <div class="sr-only" aria-live="assertive">
    <p v-for="r in rings.list" :key="r.ringId">{{ personName(r.caller) }} is calling{{ where(r) && `, ${where(r)}` }}. Press F8 to answer or decline.</p>
  </div>
  <section
    v-if="places.length"
    ref="box"
    data-rings
    tabindex="-1"
    aria-label="Incoming calls"
    class="pointer-events-none fixed inset-x-0 top-20 z-[70] mx-auto flex max-h-[calc(100dvh-6rem)] w-96 max-w-[calc(100vw-2rem)] flex-col gap-2 overflow-y-auto rounded-lg p-0.5 focus:outline-none focus:ring-2 focus:ring-brand"
  >
    <div v-for="{ id, ring } in places" :key="id" data-ring-place class="h-32 shrink-0">
      <div
        v-if="ring"
        :data-ring="id"
        role="group"
        :aria-label="`${personName(ring.caller)} is calling`"
        class="pointer-events-auto flex h-full flex-col rounded-lg border border-white/10 bg-floating p-3 shadow-xl"
      >
        <p class="truncate font-semibold text-header">{{ personName(ring.caller) }} is calling</p>
        <p class="h-5 truncate text-sm text-muted">{{ where(ring) }}</p>
        <!-- Not `disabled` while it is being answered: that would take the focus away. settle() refuses a second click. -->
        <div class="mt-auto flex gap-2" :class="{ 'opacity-50': rings.busy.includes(id) }">
          <button type="button" :class="[button, 'bg-danger']" @click="decline(ring)">Decline</button>
          <button type="button" :class="[button, 'bg-green-700']" @click="answer(ring)">{{ leavesThis(ring) ? 'Leave call and answer' : 'Answer' }}</button>
        </div>
      </div>
    </div>
    <!-- Below all rings, so that a line that comes or goes moves no button. -->
    <div class="pointer-events-auto shrink-0 space-y-1 rounded-lg border border-white/10 bg-floating px-3 py-2 text-xs text-muted shadow-xl">
      <p v-if="blocked" class="text-sm text-body">Click anywhere in Mist to hear it ring.</p>
      <p v-if="elsewhere" class="text-sm text-body">You are also in a call on another device. It doesn't end by itself.</p>
      <p>Press F8 to get here with the keyboard.</p>
    </div>
  </section>
</template>
