<script setup lang="ts">
// The messages of one conversation, and the box to write in. Give it a :key, one per conversation.
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ArrowDown, Pencil, SendHorizontal, Trash2 } from 'lucide-vue-next'

import MessageText from '@/components/messages/MessageText.vue'
import type { MessageDto, PersonDto } from '@/lib/api'
import { eventText, personName } from '@/lib/conversations'
import { parse } from '@/lib/messageText'
import { initials } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import { useMessagesStore } from '@/stores/messages'

const props = defineProps<{
  conversationId: string
  title: string
  /** Why you can't write here; empty if you can. */
  closed?: string
  /** May delete what others wrote. */
  moderator?: boolean
  /** What to call someone, if this place has its own names. */
  nameOf?: (userId: string) => string | undefined
}>()

const MAX = 2000
const auth = useAuthStore()
const messages = useMessagesStore()
const talk = computed(() => messages.talk(props.conversationId))

interface Line extends MessageDto { name: string; head: boolean; line: string | null }
const nameOf = (p: PersonDto): string => props.nameOf?.(p.id) ?? personName(p)
const lines = computed<Line[]>(() => {
  let last: MessageDto | undefined
  return [...talk.value.rows.values()].sort((a, b) => a.seq - b.seq).map((m) => {
    // One heading for several in a row.
    const head = !last || last.event !== null || last.author.id !== m.author.id || Date.parse(m.createdAt) - Date.parse(last.createdAt) > 5 * 60_000
    last = m
    return { ...m, head, name: nameOf(m.author), line: eventText(m, nameOf) }
  })
})
const more = computed(() => talk.value.low !== null && talk.value.low > 0)

const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })

// ---- scrolling ----

const list = ref<HTMLElement | null>(null)
const atEnd = ref(true)
const unseen = ref(false)

function toEnd(): void {
  if (list.value) list.value.scrollTop = list.value.scrollHeight
  atEnd.value = true
  unseen.value = false
}
function onScroll(): void {
  const el = list.value!
  atEnd.value = el.scrollHeight - el.scrollTop - el.clientHeight < 60
  if (atEnd.value) unseen.value = false
  if (el.scrollTop < 200 && more.value && !talk.value.failed) void showOlder()
}
async function showOlder(): Promise<void> {
  const el = list.value
  if (!el || talk.value.loadingOlder) return
  const below = el.scrollHeight - el.scrollTop
  await messages.older(props.conversationId)
  await nextTick()
  el.scrollTop = el.scrollHeight - below // what you were reading stays where it is
}
watch(
  () => lines.value[lines.value.length - 1]?.seq,
  async (now, before) => {
    if (atEnd.value) {
      await nextTick()
      toEnd()
    } else if (now && before && now > before) unseen.value = true
  },
)

// ---- writing ----

const tooLong = computed(() => talk.value.draft.trim().length > MAX)

async function send(): Promise<void> {
  const text = talk.value.draft.trim()
  if (!text || tooLong.value || props.closed) return
  talk.value.draft = ''
  void messages.send(props.conversationId, text)
  await nextTick()
  toEnd()
}
/** Enter sends, Shift+Enter starts a new line. Not while an input method is composing a word. */
function onEnter(e: KeyboardEvent, then: () => unknown): void {
  if (e.shiftKey || e.isComposing) return
  e.preventDefault()
  void then()
}

const editing = ref<{ id: string; text: string } | null>(null)
const error = ref('')
const errorOf = (e: unknown): string => (e instanceof Error ? e.message : "That didn't work. Please try again.")

async function startEdit(m: MessageDto): Promise<void> {
  editing.value = { id: m.id, text: m.content }
  error.value = ''
  await nextTick()
  list.value?.querySelector<HTMLTextAreaElement>('[data-edit]')?.focus()
}
async function saveEdit(): Promise<void> {
  const now = editing.value
  if (!now?.text.trim() || now.text.trim().length > MAX) return
  try {
    await messages.edit(props.conversationId, now.id, now.text.trim())
    if (editing.value === now) editing.value = null
    error.value = ''
  } catch (e) {
    error.value = errorOf(e)
  }
}
async function remove(m: Line): Promise<void> {
  if (!window.confirm(`Delete this message${m.author.id === auth.user?.id ? '' : ` by ${m.name}`}? This cannot be undone.`)) return
  try {
    await messages.remove(props.conversationId, m.id)
    error.value = ''
  } catch (e) {
    error.value = errorOf(e)
  }
}

onMounted(() => {
  messages.open(props.conversationId)
  toEnd()
})
onUnmounted(() => messages.close(props.conversationId))

const box = 'discord-scroll max-h-48 w-full resize-none bg-transparent text-body placeholder:text-muted focus:outline-none [field-sizing:content]'
const tool = 'rounded p-1.5 text-muted hover:bg-hover hover:text-body'
</script>

<template>
  <section class="flex min-h-0 flex-1 flex-col" :aria-label="title">
    <div class="relative min-h-0 flex-1">
      <div ref="list" class="discord-scroll h-full overflow-y-auto py-4 [overflow-anchor:none]" @scroll.passive="onScroll">
        <div v-if="more" class="pb-3 text-center">
          <button type="button" class="text-sm text-muted underline hover:text-body disabled:no-underline" :disabled="talk.loadingOlder" @click="showOlder()">
            {{ talk.loadingOlder ? 'Loading…' : 'Show older messages' }}
          </button>
        </div>
        <p v-if="talk.low === null && !talk.failed" class="px-4 text-sm text-muted">Loading messages…</p>
        <p v-else-if="talk.low === 0 && !lines.length && !talk.unsent.length" class="px-4 text-sm text-muted">
          This is the beginning of {{ title }}. No messages yet.
        </p>
        <ol aria-live="polite" aria-relevant="additions">
          <li
            v-for="m in lines"
            :key="m.id"
            :data-message="m.seq"
            class="group relative flex gap-3 px-4 py-0.5 hover:bg-hover"
            :class="m.head ? 'mt-3' : ''"
          >
            <p v-if="m.line" class="mt-1 pl-12 text-xs text-muted [overflow-wrap:anywhere]">
              {{ m.line }} <time class="ml-1" :datetime="m.createdAt">{{ when(m.createdAt) }}</time>
            </p>
            <template v-else>
            <span v-if="m.head" class="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-composer text-xs font-bold" aria-hidden="true">
              {{ initials(m.name) }}
            </span>
            <span v-else class="w-9 shrink-0" />
            <div class="min-w-0 flex-1">
              <p v-if="m.head" class="flex flex-wrap items-baseline gap-x-2">
                <span class="max-w-full truncate text-sm font-medium text-header">{{ m.name }}</span>
                <time class="text-xs text-muted" :datetime="m.createdAt">{{ when(m.createdAt) }}</time>
              </p>
              <p v-if="m.isDeleted" class="text-sm italic text-muted">Message deleted</p>
              <div v-else-if="editing?.id === m.id">
                <div class="rounded-lg bg-composer px-3 py-2">
                  <textarea
                    v-model="editing.text"
                    data-edit
                    rows="1"
                    :class="[box, 'text-sm']"
                    aria-label="Edit message"
                    @keydown.enter="onEnter($event, saveEdit)"
                    @keydown.esc.stop="editing = null"
                  />
                </div>
                <p class="mt-1 flex gap-3 text-xs">
                  <button type="button" class="text-link hover:underline" @click="saveEdit()">Save</button>
                  <button type="button" class="text-muted hover:underline" @click="editing = null">Cancel</button>
                </p>
              </div>
              <div v-else class="whitespace-pre-wrap text-sm text-body [overflow-wrap:anywhere]"><MessageText :parts="parse(m.content)" /><span v-if="m.editedAt" class="ml-1 text-[10px] text-muted" :title="when(m.editedAt)">(edited)</span></div>
            </div>
            <!-- Shown on hover and with the keyboard; always where there is no mouse. -->
            <div
              v-if="!m.isDeleted && editing?.id !== m.id && (m.author.id === auth.user?.id || moderator)"
              class="absolute -top-3 right-4 rounded border border-black/20 bg-main opacity-0 shadow focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:self-start [@media(hover:none)]:opacity-100"
            >
              <button v-if="m.author.id === auth.user?.id" type="button" :class="tool" title="Edit message" aria-label="Edit message" @click="startEdit(m)">
                <Pencil :size="15" />
              </button>
              <button type="button" :class="[tool, 'hover:text-danger']" title="Delete message" aria-label="Delete message" @click="remove(m)">
                <Trash2 :size="15" />
              </button>
            </div>
            </template>
          </li>
          <li v-for="u in talk.unsent" :key="u.nonce" data-unsent class="mt-1 pl-16 pr-4 text-sm">
            <span class="whitespace-pre-wrap text-muted [overflow-wrap:anywhere]">{{ u.text }}</span>
            <span v-if="u.failed" class="block text-xs text-danger" role="alert">
              Not sent. {{ u.failed }}
              <button type="button" class="ml-1 underline" @click="messages.deliver(conversationId, u.nonce)">Try again</button>
              <button type="button" class="ml-2 underline" @click="messages.forget(conversationId, u.nonce)">Remove</button>
            </span>
          </li>
        </ol>
      </div>
      <button
        v-if="unseen"
        type="button"
        class="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-brand px-3 py-1 text-xs font-medium text-white shadow"
        @click="toEnd()"
      >
        <ArrowDown :size="13" /> New messages
      </button>
    </div>
    <div class="shrink-0 px-4 pb-4">
      <p v-if="talk.failed" class="pb-1 text-xs text-danger" role="status">Couldn't load the latest messages. Trying again…</p>
      <p v-if="error" class="pb-1 text-xs text-danger" role="alert">{{ error }}</p>
      <p v-if="closed" class="rounded-lg bg-composer px-4 py-3 text-sm text-muted">{{ closed }}</p>
      <form v-else class="flex items-end gap-2 rounded-lg bg-composer px-4 py-2.5" @submit.prevent="send()">
        <textarea
          v-model="talk.draft"
          rows="1"
          name="message"
          :class="[box, 'text-sm leading-6']"
          :placeholder="`Message ${title}`"
          :aria-label="`Message ${title}`"
          @keydown.enter="onEnter($event, send)"
        />
        <span v-if="talk.draft.length > MAX - 200" class="shrink-0 text-xs leading-6" :class="tooLong ? 'text-danger' : 'text-muted'">
          {{ MAX - talk.draft.trim().length }}
        </span>
        <button type="submit" class="shrink-0 rounded p-0.5 text-muted hover:text-body disabled:opacity-40" title="Send" aria-label="Send" :disabled="!talk.draft.trim() || tooLong">
          <SendHorizontal :size="20" />
        </button>
      </form>
    </div>
  </section>
</template>
