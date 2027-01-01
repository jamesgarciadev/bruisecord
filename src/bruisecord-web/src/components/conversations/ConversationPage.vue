<script setup lang="ts">
// One private conversation or group on the home page. Give it a :key, one per conversation.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { LogOut, Menu, Pencil, Phone, UserPlus, Users } from 'lucide-vue-next'

import ConversationCall from '@/components/conversations/ConversationCall.vue'
import ConversationView from '@/components/messages/ConversationView.vue'
import { othersIn, titleOf } from '@/lib/conversations'
import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore } from '@/stores/friends'
import { useGuildsStore } from '@/stores/guilds'
import { useNoticesStore } from '@/stores/notices'
import { useVoiceStore } from '@/stores/voice'

const props = defineProps<{ conversationId: string }>()
const emit = defineEmits<{ menu: []; people: []; add: [] }>()
const router = useRouter()
const auth = useAuthStore()
const conversations = useConversationsStore()
const friends = useFriendsStore()
const guilds = useGuildsStore()
const notices = useNoticesStore()
const voice = useVoiceStore()

const conversation = computed(() => conversations.find(props.conversationId))
const title = computed(() => (conversation.value ? titleOf(conversation.value, auth.user?.id) : ''))
const isGroup = computed(() => conversation.value?.kind === 'group')

/** The server decides; this only says it before you type. */
const closed = computed(() => {
  const c = conversation.value
  if (!c || c.kind === 'group' || !friends.loaded) return ''
  const other = othersIn(c, auth.user?.id)[0]
  return other && friends.friends.some((f) => f.id === other.id) ? '' : "You can't write to each other now. You no longer share a server, or the account is disabled."
})

// ---- the call ----

const others = computed(() => (conversation.value ? othersIn(conversation.value, auth.user?.id) : []))
const inCall = computed(() => others.value.filter((p) => guilds.voiceStates[p.id]?.channelId === props.conversationId))
/** The server decides here too. */
const canCall = computed(() => others.value.length > 0 && !closed.value && voice.channelId !== props.conversationId)
const callLabel = computed(() => {
  if (voice.inRoom) return inCall.value.length ? 'Leave call and join this one' : 'Leave call and start one here'
  return inCall.value.length ? 'Join call' : 'Call'
})
/** Nothing before the join: the browser allows sound only inside the click. Joining can't start a new call if this one just ended. */
const call = (): void => void voice.join(props.conversationId, inCall.value.length > 0)

const home = (): void => void router.replace({ name: 'home' })

// Opened by its address, or one without messages, which isn't in the list.
onMounted(async () => {
  if (conversation.value) return
  try {
    await conversations.fetch(props.conversationId)
  } catch {
    if (conversation.value || !auth.user) return
    notices.show('This conversation is not available.')
    home()
  }
})

let leaving = false
watch(conversation, (now, before) => {
  if (now || !before || !auth.user) return
  if (!leaving) notices.show(`${titleOf(before, auth.user.id)} is no longer available to you.`)
  home()
})

const error = ref('')
const errorOf = (e: unknown): string => (e instanceof Error ? e.message : "That didn't work. Please try again.")

async function leave(): Promise<void> {
  if (!window.confirm(`Leave ${title.value}? If someone adds you again, you only see messages from then on.`)) return
  leaving = true
  try {
    await conversations.remove(props.conversationId, auth.user!.id)
  } catch (e) {
    leaving = false
    error.value = errorOf(e)
  }
}

const name = ref<string | null>(null)
const nameBox = ref<HTMLInputElement | null>(null)
async function startRename(): Promise<void> {
  name.value = conversation.value?.name ?? ''
  error.value = ''
  await nextTick()
  nameBox.value?.focus()
}
async function rename(): Promise<void> {
  if (name.value === null) return
  try {
    await conversations.rename(props.conversationId, name.value)
    name.value = null
    error.value = ''
  } catch (e) {
    error.value = errorOf(e)
  }
}

const tool = 'rounded p-2 text-muted transition-colors hover:bg-hover hover:text-body'
</script>

<template>
  <header class="flex min-h-12 shrink-0 items-center gap-1 border-b border-black/20 px-2 py-1.5 md:px-4">
    <button type="button" :class="[tool, 'md:hidden']" aria-label="Open navigation menu" @click="emit('menu')"><Menu :size="20" /></button>
    <form v-if="name !== null" class="flex min-w-0 flex-1 gap-2" @submit.prevent="rename()">
      <input
        ref="nameBox"
        v-model="name"
        name="group-name"
        maxlength="100"
        placeholder="Name of the group"
        aria-label="Name of the group"
        autocomplete="off"
        class="min-w-0 flex-1 rounded bg-composer px-3 py-1.5 text-sm text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
        @keydown.esc.stop="name = null"
      />
      <button type="submit" class="rounded bg-brand px-3 py-1.5 text-sm font-medium text-white hover:opacity-90">Save</button>
      <button type="button" class="px-2 text-sm text-muted hover:text-body" @click="name = null">Cancel</button>
    </form>
    <template v-else>
      <h1 class="min-w-0 truncate font-semibold text-header">{{ title }}</h1>
      <button v-if="isGroup" type="button" :class="tool" title="Rename group" aria-label="Rename group" @click="startRename()"><Pencil :size="16" /></button>
      <span class="flex-1" />
      <template v-if="conversation">
        <!-- The long texts take two lines on a phone. -->
        <button
          v-if="canCall"
          type="button"
          data-call-button
          class="flex shrink-0 items-center gap-1.5 rounded bg-brand px-2.5 py-1 text-left text-sm font-medium leading-tight text-white hover:opacity-90 max-sm:max-w-32 max-sm:text-xs"
          @click="call()"
        >
          <Phone :size="16" class="shrink-0" /> {{ callLabel }}
        </button>
        <button type="button" :class="tool" title="Add friends" aria-label="Add friends" @click="emit('add')"><UserPlus :size="20" /></button>
        <button v-if="isGroup" type="button" :class="[tool, 'hover:text-danger']" title="Leave group" aria-label="Leave group" @click="leave()"><LogOut :size="20" /></button>
      </template>
      <button type="button" :class="[tool, 'lg:hidden']" title="People" aria-label="Show who is in this conversation" @click="emit('people')"><Users :size="20" /></button>
    </template>
  </header>
  <p v-if="error" class="px-4 pt-2 text-xs text-danger" role="alert">{{ error }}</p>
  <template v-if="conversation">
    <p data-who-can-read class="shrink-0 border-b border-black/20 px-4 py-1.5 text-xs text-muted">
      Only the people in this conversation can read it in Mist. Whoever runs this server can also read it in the server's database and backups.
    </p>
    <ConversationCall :conversation-id="conversationId" :people="inCall" />
    <ConversationView :conversation-id="conversationId" :title="title" :closed="closed" />
  </template>
  <p v-else class="flex-1 p-8 text-center text-sm text-muted">Loading…</p>
</template>
