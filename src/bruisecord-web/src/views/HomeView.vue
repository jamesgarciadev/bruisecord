<script setup lang="ts">
// The home page (docs/messages-design.md, section 1): your friends, and who is in a voice channel now.
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { Menu, MessageSquare, Phone, Users, Volume2 } from 'lucide-vue-next'

import ConversationList from '@/components/conversations/ConversationList.vue'
import ConversationPage from '@/components/conversations/ConversationPage.vue'
import PeopleList from '@/components/conversations/PeopleList.vue'
import PickFriendsDialog from '@/components/conversations/PickFriendsDialog.vue'
import AddServerDialog from '@/components/AddServerDialog.vue'
import AppShell from '@/components/layout/AppShell.vue'
import ServerRail from '@/components/ServerRail.vue'
import StatusLine from '@/components/StatusLine.vue'
import UserPanel from '@/components/UserPanel.vue'
import SettingsOverlay from '@/components/settings/SettingsOverlay.vue'
import CallBars from '@/components/voice/CallBars.vue'
import CallPanel from '@/components/voice/CallPanel.vue'
import { callOrJoin, othersInCall } from '@/lib/calls'
import { presenceClass, speakingRing } from '@/lib/labels'
import { initials } from '@/lib/participants'
import { useAuthStore } from '@/stores/auth'
import type { ConversationDto } from '@/lib/api'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore, type Friend } from '@/stores/friends'
import { useGuildsStore } from '@/stores/guilds'
import { useNoticesStore } from '@/stores/notices'
import { useVoiceStore } from '@/stores/voice'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const friends = useFriendsStore()
const conversations = useConversationsStore()
const guilds = useGuildsStore()
const notices = useNoticesStore()
const voice = useVoiceStore()

// On a phone the columns at the sides are drawers.
const navOpen = ref(false)
const activeOpen = ref(false)
const adding = ref(false)
/** The settings, open at this page; null when closed. */
const settings = ref<string | null>(null)
const mayMakeCodes = computed(() => auth.user?.instanceRole === 'Owner' || auth.user?.instanceRole === 'Admin')

/** The conversation that is open instead of the friends. */
const openId = computed(() => (route.name === 'conversation' ? String(route.params.conversationId) : null))
const openNow = computed(() => (openId.value ? conversations.find(openId.value) : null))
/** Choosing friends: for a new group, or from this conversation. */
const picking = ref<{ from: ConversationDto | null } | null>(null)
/** Nothing may cover a conversation that was just opened, or the one whose ring was just answered. */
function uncover(): void {
  picking.value = null
  settings.value = null
  adding.value = navOpen.value = activeOpen.value = false
}
watch(openId, uncover)
watch(() => openId.value !== null && voice.channelId === openId.value, (here) => here && uncover())

/** The press on a friend's card that is being carried out. One at a time, and going anywhere else gives it up. */
let opening: object | null = null
onUnmounted(router.beforeEach(() => void (opening = null)))

async function openTalk(friend: Friend, then?: (conversationId: string) => void): Promise<void> {
  if (opening) return
  const mine = (opening = {})
  const me = auth.user?.id
  const wanted = (): boolean => opening === mine && auth.user?.id === me
  try {
    const id = await conversations.openPrivate(friend.id)
    if (!wanted()) return
    then?.(id)
    await router.push({ name: 'conversation', params: { conversationId: id } })
  } catch (e) {
    if (wanted()) notices.show(e instanceof Error ? e.message : "That didn't work. Please try again.")
  } finally {
    if (opening === mine) opening = null
  }
}

/** The friends who are in the call of your private conversation with them. */
const calling = computed(() => new Set(conversations.list.filter((c) => c.kind === 'private').flatMap((c) => othersInCall(c)).map((p) => p.id)))
const callLabel = (f: Friend): string => `${calling.value.has(f.id) ? 'Join call with' : 'Call'} ${f.name}`

/** Never leaves another call: one wrong tap on an icon would end it. The button in the conversation says that it does. */
function callFriend(friend: Friend): void {
  void voice.enableSound() // inside the click
  const joinOnly = calling.value.has(friend.id) // what the button says now
  void openTalk(friend, (id) => {
    if (voice.inRoom && voice.channelId !== id) notices.show("You're in another call. Use the button above to switch.")
    else callOrJoin(id, joinOnly)
  })
}
function toFriends(): void {
  navOpen.value = false
  void router.push({ name: 'home' })
}

const tabs = ['Online', 'All'] as const
const tab = ref<(typeof tabs)[number]>('Online')
const search = ref('')
const inTab = computed(() => friends.friends.filter((f) => tab.value === 'All' || f.presence !== 'Offline'))
const shown = computed(() => {
  const q = search.value.trim().toLowerCase()
  return inTab.value.filter((f) => `${f.name}\n${f.username}`.toLowerCase().includes(q))
})

onMounted(() => {
  void friends.load()
  void guilds.start()
})
// Several changes can come at once, and the friends are asked for once.
let timer: ReturnType<typeof setTimeout> | undefined
watch(
  () => guilds.peopleVersion,
  () => {
    clearTimeout(timer)
    timer = setTimeout(() => void friends.load(), 300)
  },
)
onUnmounted(() => clearTimeout(timer))

const drawerButton = 'rounded p-2 text-muted transition-colors hover:bg-hover hover:text-body'
const button = 'rounded bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90'
</script>

<template>
  <AppShell v-model:nav-open="navOpen" v-model:members-open="activeOpen" :aside-label="openNow ? 'People' : 'Active Now'">
    <template #rail>
      <ServerRail />
    </template>
    <template #sidebar-header>Mist</template>
    <template #channels>
      <button
        type="button"
        class="flex w-full items-center gap-2.5 rounded px-2 py-2 text-left text-sm font-medium"
        :class="openId ? 'text-muted hover:bg-hover hover:text-body' : 'bg-active text-body'"
        :aria-current="openId ? undefined : 'page'"
        @click="toFriends()"
      >
        <Users :size="18" /> Friends
      </button>
      <ConversationList @opened="navOpen = false" @create="picking = { from: null }" />
    </template>
    <template #voice-panel>
      <CallPanel />
    </template>
    <template #user-panel>
      <UserPanel @settings="settings = 'voice'" />
    </template>

    <ConversationPage
      v-if="openId"
      :key="openId"
      :conversation-id="openId"
      @menu="navOpen = !navOpen"
      @people="activeOpen = !activeOpen"
      @add="picking = { from: openNow }"
    />
    <template v-else>
    <header class="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b border-black/20 px-2 py-1.5 md:px-4">
      <button type="button" :class="[drawerButton, 'md:hidden']" aria-label="Open navigation menu" :aria-expanded="navOpen" @click="navOpen = !navOpen">
        <Menu :size="20" />
      </button>
      <h1 class="mr-2 font-semibold text-header">Friends</h1>
      <div class="flex gap-1" role="tablist" aria-label="Which friends">
        <button
          v-for="t in tabs"
          :key="t"
          type="button"
          role="tab"
          class="rounded px-2.5 py-1 text-sm font-medium"
          :class="t === tab ? 'bg-active text-header' : 'text-muted hover:bg-hover hover:text-body'"
          :aria-selected="t === tab"
          @click="tab = t"
        >
          {{ t }}
        </button>
      </div>
      <button type="button" :class="[drawerButton, 'ml-auto lg:hidden']" aria-label="Show who is active now" :aria-expanded="activeOpen" @click="activeOpen = !activeOpen">
        <Volume2 :size="20" />
      </button>
    </header>

    <div class="discord-scroll min-h-0 flex-1 overflow-y-auto p-4">
      <template v-if="friends.friends.length">
        <input
          v-model="search"
          type="search"
          class="w-full rounded bg-rail px-3 py-2 text-sm text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
          placeholder="Search"
          aria-label="Search your friends"
        />
        <h2 class="mt-4 text-xs font-semibold uppercase tracking-wide text-muted">{{ tab }} — {{ shown.length }}</h2>
        <ul class="mt-2">
          <li v-for="f in shown" :key="f.id" :data-friend="f.id" class="group relative flex items-center gap-2 rounded border-t border-black/20 px-2 py-1.5 hover:bg-hover">
            <!-- Its ::after covers the whole card, so the gaps press it too. `relative` here would shrink that to the button. -->
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center gap-3 text-left after:absolute after:inset-0"
              :title="`Message ${f.name}`"
              :aria-label="`Message ${f.name}`"
              :aria-describedby="`friend-status-${f.id}`"
              @click="openTalk(f)"
            >
              <span class="relative shrink-0">
                <span class="flex h-9 w-9 items-center justify-center rounded-full bg-composer text-xs font-bold" :class="speakingRing(voice, f.id)">
                  {{ initials(f.name) }}
                </span>
                <span class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-main" :class="presenceClass(f.presence)" />
              </span>
              <span class="min-w-0 flex-1 leading-tight">
                <span class="block truncate text-sm font-medium text-body">
                  {{ f.name }} <span v-if="f.name !== f.username" class="font-normal text-muted">{{ f.username }}</span>
                </span>
                <StatusLine :id="`friend-status-${f.id}`" :status="f.presence" :in-voice="f.inVoice" />
              </span>
              <span class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-rail text-muted group-hover:text-body">
                <MessageSquare :size="18" aria-hidden="true" />
              </span>
            </button>
            <!-- `relative`, and after the card's button: that puts it above the ::after. -->
            <button
              type="button"
              data-call-friend
              class="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full"
              :class="calling.has(f.id) ? 'bg-green-700 text-white hover:opacity-90' : 'bg-rail text-muted hover:text-body'"
              :title="callLabel(f)"
              :aria-label="callLabel(f)"
              @click="callFriend(f)"
            >
              <Phone :size="18" aria-hidden="true" />
            </button>
          </li>
        </ul>
        <p v-if="!shown.length" class="py-8 text-center text-sm text-muted">
          {{ search.trim() ? 'Nobody found.' : 'Nobody is online right now.' }}
        </p>
      </template>
      <div v-else-if="friends.failed" class="py-12 text-center text-sm text-muted">
        <p>Couldn't load your friends.</p>
        <button type="button" class="mt-4" :class="button" @click="friends.load()">Try again</button>
      </div>
      <div v-else-if="friends.loaded" class="mx-auto max-w-md py-12 text-center text-sm text-muted">
        <h2 class="text-lg font-semibold text-body">No friends yet</h2>
        <p class="mt-1">Everyone who shares a server with you shows up here. Create a server and invite people, or join one.</p>
        <div class="mt-5 flex flex-wrap justify-center gap-2">
          <button type="button" :class="button" @click="adding = true">Create or join a server</button>
          <button v-if="mayMakeCodes" type="button" class="rounded bg-composer px-4 py-2 text-sm font-medium text-body hover:bg-hover" @click="settings = 'connect-code'">
            Connect a friend
          </button>
        </div>
      </div>
      <p v-else class="py-12 text-center text-sm text-muted">Loading your friends…</p>
    </div>
    </template>
    <CallBars />

    <template #members>
      <PeopleList v-if="openNow" :conversation="openNow" />
      <div v-else data-active-now>
        <h2 class="mb-3 font-semibold text-header">Active Now</h2>
        <button
          v-for="room in friends.activeNow"
          :key="room.channelId"
          type="button"
          class="mb-2 block w-full rounded-lg bg-floating p-3 text-left hover:bg-hover"
          :title="`Open ${room.guildName}`"
          @click="router.push({ name: 'guild', params: { guildId: room.guildId } })"
        >
          <span class="flex items-center gap-1.5 text-sm font-medium text-body">
            <Volume2 :size="15" class="shrink-0 text-status-online" /> <span class="truncate">{{ room.channelName }}</span>
          </span>
          <span class="block truncate text-xs text-muted">{{ room.guildName }}</span>
          <span v-for="p in room.people" :key="p.id" class="mt-2 flex items-center gap-2 text-sm text-body">
            <span class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-composer text-[10px] font-bold" :class="speakingRing(voice, p.id)">
              {{ initials(p.name) }}
            </span>
            <span class="truncate">{{ p.name }}</span>
          </span>
        </button>
        <p v-if="!friends.activeNow.length" class="text-sm">Nobody is in a voice channel right now.</p>
      </div>
    </template>
    <PickFriendsDialog v-if="picking" :from="picking.from" @close="picking = null" />
    <AddServerDialog v-if="adding" @close="adding = false" />
    <SettingsOverlay v-if="settings" :page="settings" @close="settings = null" />
  </AppShell>
</template>
