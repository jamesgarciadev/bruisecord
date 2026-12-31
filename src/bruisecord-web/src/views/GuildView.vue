<script setup lang="ts">
// Guild workspace (bible §7.1): guild rail + channel sidebar + member list,
// hydrated from the gateway `ready` payload and kept live by §8.2 events.
// AppShell stays presentational; all data flows through the guilds store.

import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  Bell,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronRight,
  CirclePlus,
  EyeOff,
  FolderPlus,
  HeadphoneOff,
  Headphones,
  Hexagon,
  Info,
  Menu,
  Mic,
  MicOff,
  MoreVertical,
  Pencil,
  PhoneOff,
  Plus,
  Puzzle,
  ScrollText,
  Settings,
  Shield,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-vue-next'

import AppShell from '@/components/layout/AppShell.vue'
import StatusLine from '@/components/StatusLine.vue'
import SettingsOverlay from '@/components/settings/SettingsOverlay.vue'
import KickDialog from '@/components/moderation/KickDialog.vue'
import MemberMenu from '@/components/moderation/MemberMenu.vue'
import ModLog from '@/components/moderation/ModLog.vue'
import ServerSettings from '@/components/moderation/ServerSettings.vue'
import LockInBadge from '@/components/voice/LockInBadge.vue'
import LockInBars from '@/components/voice/LockInBars.vue'
import LockInInvite from '@/components/voice/LockInInvite.vue'
import VoiceDeviceMenu from '@/components/voice/VoiceDeviceMenu.vue'
import VoiceRoster from '@/components/voice/VoiceRoster.vue'
import { useAuthStore } from '@/stores/auth'
import { useGuildsStore } from '@/stores/guilds'
import { useLockInStore } from '@/stores/lockIn'
import { useLockInGroupStore } from '@/stores/lockInGroup'
import { useNoticesStore } from '@/stores/notices'
import { useVoiceStore } from '@/stores/voice'
import { api, type ChannelDto, type MemberDto } from '@/lib/api'
import { initials } from '@/lib/participants'
import { canActOn, isAtLeast } from '@/lib/permissions'

const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const guilds = useGuildsStore()
const voice = useVoiceStore()
const lockIn = useLockInStore()
const shared = useLockInGroupStore()
const notices = useNoticesStore()

// Mobile drawer state (bible §7.4): below 768px the rail + sidebar slide out from the
// left; below 1024px the member list slides in from the right. Owned here, passed to
// AppShell via v-model; the top bar below toggles them.
const navOpen = ref(false)
const membersOpen = ref(false)

const guildId = computed(() => route.params.guildId as string)

// Locally selected channel (per-channel routes arrive in Phase 2); falls back
// to the first text channel so the sidebar always shows an active highlight.
const selectedChannelId = ref<string | null>(null)
// The mod-log is a view of the audit log, not a stored channel, so it has no id of its own.
const MOD_LOG = 'mod-log'
const canSeeModLog = computed(() => isAtLeast(myMember.value, 'Moderator'))
const showModLog = computed(() => canSeeModLog.value && selectedChannelId.value === MOD_LOG)
function openModLog(): void {
  selectedChannelId.value = MOD_LOG
  navOpen.value = false
}
const activeChannel = computed(() => {
  if (!guilds.workspace || showModLog.value) return null
  const chosen = guilds.workspace.channels.find((c) => c.id === selectedChannelId.value)
  if (chosen) return chosen
  const text = guilds.workspace.channels.filter((c) => c.type === 'text')
  return text[0] ?? null
})

const presenceClass = (presence: string): string => {
  switch (presence.toLowerCase()) { // the API sends 'Online', 'DoNotDisturb', ...
    case 'online': return 'bg-status-online'
    case 'idle': return 'bg-status-idle'
    case 'donotdisturb': return 'bg-status-dnd'
    default: return 'bg-status-offline'
  }
}

/** Our own line: what is true now, not the saved status. */
const myStatus = computed(() =>
  guilds.lost || voice.status === 'reconnecting' ? 'Reconnecting…' : (auth.user?.status ?? 'Offline'))

function openGuild(id: string): void {
  if (id !== guildId.value) void router.push({ name: 'guild', params: { guildId: id } })
}

// ---- permissions (roles arrive with the lazy member list) -------------------

const myMember = computed<MemberDto | null>(
  () => guilds.workspace?.members.find((m) => m.userId === auth.user?.id) ?? null,
)
const isOwner = computed(() => myMember.value?.role === 'Owner')
const canManageChannels = computed(() =>
  myMember.value?.role === 'Owner' || myMember.value?.role === 'Admin',
)
const categories = computed(() =>
  guilds.workspace?.channels.filter((c) => c.type === 'category') ?? [],
)

const errText = (err: unknown, fallback: string): string =>
  (err as { message?: string })?.message ?? fallback

// ---- create channel / create category — two distinct flows (Admin+, bible §10.2)
// Hierarchy: category -> channels. The "+" on a category header opens the
// channel flow scoped to that category; "Create Category" in the server menu
// opens the category flow. They never share a form.

const channelModal = ref(false)
const guildMenuOpen = ref(false)
const newChannel = ref<{ name: string; type: 'text' | 'voice'; parentId: string }>({
  name: '',
  type: 'text',
  parentId: '',
})
const channelError = ref<string | null>(null)

const channelTypes = [
  { value: 'text', icon: '#', label: 'Text' },
  { value: 'voice', icon: '🔊', label: 'Voice' },
] as const

function openCreateChannel(parentId = ''): void {
  guildMenuOpen.value = false
  newChannel.value = { name: '', type: 'text', parentId }
  channelError.value = null
  channelModal.value = true
}

// Category flow — own modal, own state; channels live inside categories.
const categoryModal = ref(false)
const newCategoryName = ref('')
const categoryError = ref<string | null>(null)

function openCreateCategory(): void {
  guildMenuOpen.value = false
  newCategoryName.value = ''
  categoryError.value = null
  categoryModal.value = true
}

async function createChannel(): Promise<void> {
  if (!guilds.workspace) return
  const name = newChannel.value.name.trim()
  if (!name) return
  channelError.value = null
  try {
    await guilds.createChannel(guilds.workspace.guild.id, {
      name,
      type: newChannel.value.type,
      parentId: newChannel.value.parentId || null,
    })
    channelModal.value = false
  } catch (err) {
    channelError.value = errText(err, 'Could not create the channel.')
  }
}

async function createCategory(): Promise<void> {
  if (!guilds.workspace) return
  const name = newCategoryName.value.trim()
  if (!name) return
  categoryError.value = null
  try {
    await guilds.createChannel(guilds.workspace.guild.id, { name, type: 'category', parentId: null })
    categoryModal.value = false
  } catch (err) {
    categoryError.value = errText(err, 'Could not create the category.')
  }
}

/** Sidebar rows for a voice channel: the connected channel uses the live LiveKit board
 *  (sid keys + speaking ring); other channels use §5.8 gateway voice states (speaking is only
 *  known for our own room — §5.8: derived client-side from ActiveSpeakers, never stored). */
function sidebarVoiceRows(c: ChannelDto): Array<{ key: string; userId: string; name: string; micMuted: boolean; speaking: boolean }> {
  if (voice.channelId === c.id) {
    return voice.participants.map((p) => ({ key: p.sid, userId: p.identity, name: p.name, micMuted: p.micMuted, speaking: p.speaking }))
  }
  return guilds.voiceStatesForChannel(c.id).map((v) => ({
    key: v.userId,
    userId: v.userId,
    name: guilds.voiceStateName(v.userId, c.guildId),
    micMuted: v.selfMute || v.serverMute || v.roomMute,
    speaking: false,
  }))
}

// ---- moderation (docs/moderation-design.md, slice B) --------------------------

const memberMenu = ref<{ userId: string; channelId: string | null; x: number; y: number } | null>(null)
const kickTarget = ref<MemberDto | null>(null)
const serverSettingsOpen = ref(false)
const memberById = (id: string): MemberDto | undefined =>
  guilds.workspace?.members.find((m) => m.userId === id)
const menuMember = computed(() => (memberMenu.value ? memberById(memberMenu.value.userId) : undefined))

function canModerate(userId: string): boolean {
  const m = memberById(userId)
  return m !== undefined && canActOn(myMember.value, m, 'Moderator')
}

/** `channelId`: the voice channel they were clicked in. They can be in several. */
function openMemberMenu(userId: string, e: MouseEvent, channelId = voiceChannelOf(userId)): void {
  if (!canModerate(userId)) return // nothing to offer: leave the browser's own menu alone
  e.preventDefault()
  // The keyboard's menu key and a tap on "more" have no useful pointer position.
  const box = (e.currentTarget as HTMLElement).getBoundingClientRect()
  memberMenu.value = { userId, channelId, x: e.clientX || box.left, y: e.clientY || box.bottom }
}

const voiceChannels = computed(() => guilds.workspace?.channels.filter((c) => c.type === 'voice') ?? [])

/** Their voice channel in this server, if any. */
function voiceChannelOf(userId: string): string | null {
  const id = voice.participants.some((p) => p.identity === userId)
    ? voice.channelId
    : guilds.voiceStates[userId]?.channelId
  return voiceChannels.value.find((c) => c.id === id)?.id ?? null
}

/** Their report covers one channel. If they are in two, the other shows as not muted; muting there still works. */
function isRoomMuted(userId: string, channelId: string | null): boolean {
  const state = guilds.voiceStates[userId]
  return state !== undefined && state.channelId === channelId && state.roomMute
}

const micLabel = computed(() =>
  voice.micLock || (voice.micMuted ? 'Unmute' : voice.micStarting ? 'Microphone is starting. Click to mute' : 'Mute'),
)
const deafenLabel = computed(() =>
  voice.serverDeafened ? 'Deafened by a moderator' : voice.deafened ? 'Undeafen' : 'Deafen',
)

async function removeChannel(c: ChannelDto): Promise<void> {
  if (!guilds.workspace) return
  if (!window.confirm(`Delete ${c.type === 'voice' ? '🔊' : '#'} ${c.name}? This cannot be undone.`)) return
  try {
    await api.deleteChannel(c.id)
  } catch (err) {
    window.alert(errText(err, 'Could not delete the channel.'))
  }
}

// ---- invites (any member can create; bible §6.4) -----------------------------

const showInvite = ref(false)
const inviteLink = ref<string | null>(null)
const inviteError = ref<string | null>(null)
const copied = ref(false)

async function createInviteLink(): Promise<void> {
  if (!guilds.workspace) return
  guildMenuOpen.value = false
  inviteLink.value = null
  inviteError.value = null
  showInvite.value = true
  try {
    const inv = await api.createInvite(guilds.workspace.guild.id)
    inviteLink.value = `${window.location.origin}/invite/${inv.code}`
  } catch (err) {
    inviteError.value = errText(err, 'Could not create the invite.')
  }
}

async function copyInvite(): Promise<void> {
  if (!inviteLink.value) return
  try {
    await navigator.clipboard.writeText(inviteLink.value)
    copied.value = true
    setTimeout(() => (copied.value = false), 1500)
  } catch {
    /* clipboard blocked — the link is selectable in the input */
  }
}

// ---- delete server (Owner only, bible §10.2) ---------------------------------

const showDeleteServer = ref(false)
const confirmDeleteName = ref('')
const deleteError = ref<string | null>(null)

async function deleteServer(): Promise<void> {
  if (!guilds.workspace || !isOwner.value) return
  if (confirmDeleteName.value.trim() !== guilds.workspace.guild.name) {
    deleteError.value = 'Type the server name exactly to confirm.'
    return
  }
  deleteError.value = null
  try {
    await api.deleteGuild(guilds.workspace.guild.id)
    showDeleteServer.value = false
    confirmDeleteName.value = ''
    await router.push('/')
  } catch (err) {
    deleteError.value = errText(err, 'Could not delete the server.')
  }
}

// ---- server dropdown extras (Discord server-menu sample) --------------------

const HIDE_MUTED_KEY = 'bruisecord.hide-muted-channels'
const hideMuted = ref(localStorage.getItem(HIDE_MUTED_KEY) === '1')

function toggleHideMuted(): void {
  hideMuted.value = !hideMuted.value
  localStorage.setItem(HIDE_MUTED_KEY, hideMuted.value ? '1' : '0')
}

const infoCopied = ref(false)
let infoCopiedTimer: ReturnType<typeof setTimeout> | undefined
async function copyServerInfo(): Promise<void> {
  if (!guilds.workspace) return
  const g = guilds.workspace.guild
  try {
    await navigator.clipboard.writeText(`${g.name} — ID: ${g.id}`)
    infoCopied.value = true
    clearTimeout(infoCopiedTimer)
    infoCopiedTimer = setTimeout(() => (infoCopied.value = false), 1500)
  } catch {
    /* clipboard blocked — the info simply isn't copied */
  }
}

// Shared row classes for the server/user dropdowns.
const menuRow = 'flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left text-sm transition-colors'
const menuRowActive = `${menuRow} text-body hover:bg-hover`
const menuRowDisabled = `${menuRow} cursor-not-allowed text-muted`
const menuRowDanger = `${menuRow} text-danger hover:bg-hover`

// Mute / deafen live in the voice store: one saved setting, whether in a call or not.

// ---- voice wiring (plan: docs/voice-wiring-plan.md, PR-1) --------------------

// Channel click (PR-1 step 2): text channels only select; voice channels also join.
// join() is called synchronously in the click handler so the gesture still counts for
// the autoplay unlock — don't await anything before it.
function selectChannel(c: ChannelDto): void {
  selectedChannelId.value = c.id
  navOpen.value = false // mobile: picking a channel dismisses the nav drawer
  if (c.type !== 'voice') return
  if (voice.channelId !== c.id) void voice.join(c.id)
}

// Main-pane "Join Voice" button (PR-1 step 5).
function joinActiveVoice(): void {
  const c = activeChannel.value
  if (!c || c.type !== 'voice') return
  void voice.join(c.id)
}

// Connection-panel data (PR-1 step 4). The guild name comes from the connected
// channel's guild — not the route — so it stays right when browsing another guild.
const voiceChannel = computed(() =>
  voice.channelId ? (guilds.channels.find((c) => c.id === voice.channelId) ?? null) : null,
)
const voiceGuildName = computed(() => {
  const gid = voiceChannel.value?.guildId
  return gid ? (guilds.guilds.find((g) => g.id === gid)?.name ?? '') : ''
})
const voiceStatusText = computed(() => {
  switch (voice.status) {
    case 'connecting': return 'Connecting…'
    case 'reconnecting': return 'Reconnecting…'
    case 'connected': return 'Voice Connected'
    case 'error': return 'Voice error'
    default: return ''
  }
})

const settingsOpen = ref(false)

// Quick device menus (Discord-style popovers off the user-panel chevrons) —
// one open at a time; the gear button still opens the full settings overlay.
const quickMenu = ref<'input' | 'output' | null>(null)
function toggleQuickMenu(kind: 'input' | 'output'): void {
  quickMenu.value = quickMenu.value === kind ? null : kind
}
function openVoiceSettings(): void {
  settingsOpen.value = true
  quickMenu.value = null
}

watch(guildId, (id) => { if (id) void guilds.selectGuild(id) }, { immediate: true })

const started = ref(false)
onMounted(async () => {
  await guilds.start()
  started.value = true
})

// PR-1 step 7: if the connected channel disappears from the live channel list
// (deleted, guild deleted, or user removed), leave — don't keep a room the user can
// no longer see or control. Server-side LiveKit enforcement lands in Phase 3.
watch(
  [() => voice.channelId, () => guilds.channels],
  ([id, list]) => {
    if (id && !list.some((c) => c.id === id)) voice.leave()
  },
)

// Not on the address of a server we aren't in.
watch(
  () => [guildId.value, guilds.guilds.some((g) => g.id === guildId.value), started.value && guilds.loaded] as const,
  ([id, present, known], [oldId, wasPresent]) => {
    if (!id || present) return
    if (id === oldId && wasPresent) {
      // Removed from it, or it was deleted, while it was open.
      const next = guilds.guilds[0]
      void router.replace(next ? { name: 'guild', params: { guildId: next.id } } : '/')
    } else if (known) {
      notices.show("That server no longer exists, or you're not in it.") // an old link
      void router.replace('/')
    }
  },
)

// Brief "left X" confirmation after a disconnect (the voice store sets lastLeft in
// its Disconnected handler); hides itself after a few seconds.
const disconnectFlash = ref(false)
let flashTimer: number | null = null
watch(
  () => voice.lastLeft,
  (info) => {
    if (!info) return
    disconnectFlash.value = true
    if (flashTimer !== null) window.clearTimeout(flashTimer)
    flashTimer = window.setTimeout(() => {
      disconnectFlash.value = false
    }, 2800)
  },
)

onUnmounted(() => {
  if (flashTimer !== null) window.clearTimeout(flashTimer)
  guilds.stop()
  // DECISION-NEEDED: leaving voice when the guild view unmounts is the minimal choice —
  // HomeView has no voice panel, so voice would otherwise keep running with no visible
  // controls. Discord keeps voice across views; revisit when a global panel exists.
  voice.leave()
})
</script>

<template>
  <AppShell v-model:nav-open="navOpen" v-model:members-open="membersOpen">
    <!-- Guild rail -->
    <template #rail>
      <RouterLink
        to="/"
        class="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-brand text-header transition-all duration-200 hover:rounded-2xl"
        title="Home"
      >
        B
      </RouterLink>
      <div class="h-px w-8 shrink-0 bg-black/30" />
      <button
        v-for="g in guilds.guilds"
        :key="g.id"
        class="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-composer font-semibold text-body transition-all duration-200 hover:rounded-2xl hover:bg-brand"
        :class="{ 'rounded-2xl bg-brand text-header': g.id === guildId }"
        :title="g.name"
        @click="openGuild(g.id)"
      >
        {{ initials(g.name) }}
      </button>
    </template>

    <!-- Channel sidebar -->
    <template #sidebar-header>
      <div class="relative flex min-w-0 flex-1 items-center gap-1">
        <!-- Guild name is the dropdown trigger, Discord-style: name + chevron.
             (The sample's icon before the name is just the server badge — not a control.) -->
        <button
          class="flex min-w-0 flex-1 items-center gap-1 rounded px-1.5 py-1 text-left font-semibold text-header transition-colors hover:bg-hover"
          :title="guilds.workspace?.guild.name"
          aria-haspopup="menu"
          :aria-expanded="guildMenuOpen"
          @click="guildMenuOpen = !guildMenuOpen"
        >
          <span class="min-w-0 flex-1 truncate">{{ guilds.workspace?.guild.name ?? 'Select a server' }}</span>
          <ChevronDown
            :size="16"
            class="shrink-0 text-muted transition-transform duration-150"
            :class="guildMenuOpen ? 'rotate-180' : ''"
          />
        </button>
        <!-- Invite shortcut, person+ at the right end like the sample header -->
        <button
          class="shrink-0 rounded p-1 text-muted transition-colors hover:bg-hover hover:text-body"
          title="Invite to Server"
          @click="createInviteLink()"
        >
          <UserPlus :size="17" />
        </button>
        <!-- Server menu (Discord-style dropdown, anchored under the name) -->
        <div
          v-if="guildMenuOpen"
          class="absolute left-0 top-full z-40 mt-1 max-h-[calc(100vh-5rem)] w-64 overflow-y-auto rounded-lg bg-floating p-1.5 shadow-xl"
          role="menu"
        >
          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <Hexagon :size="16" class="shrink-0" /> Server Boost
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <div class="my-1 h-px bg-black/20" />

          <button :class="menuRowActive" @click="createInviteLink()">
            <UserPlus :size="16" class="shrink-0" /> Invite to Server
          </button>
          <button
            v-if="isAtLeast(myMember, 'Admin')"
            :class="menuRowActive"
            @click="guildMenuOpen = false; serverSettingsOpen = true"
          >
            <Settings :size="16" class="shrink-0" /> Server Settings
          </button>
          <button v-else disabled :class="menuRowDisabled" title="Requires Admin or higher">
            <Settings :size="16" class="shrink-0" /> Server Settings
          </button>
          <button
            v-if="canManageChannels"
            :class="menuRowActive"
            @click="openCreateChannel()"
          >
            <CirclePlus :size="16" class="shrink-0" /> Create Channel
          </button>
          <button v-else disabled :class="menuRowDisabled" title="Requires Admin or Owner">
            <CirclePlus :size="16" class="shrink-0" /> Create Channel
          </button>
          <button
            v-if="canManageChannels"
            :class="menuRowActive"
            @click="openCreateCategory()"
          >
            <FolderPlus :size="16" class="shrink-0" /> Create Category
          </button>
          <button v-else disabled :class="menuRowDisabled" title="Requires Admin or Owner">
            <FolderPlus :size="16" class="shrink-0" /> Create Category
          </button>
          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <CalendarPlus :size="16" class="shrink-0" /> Create Event
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <Puzzle :size="16" class="shrink-0" /> App Directory
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <div class="my-1 h-px bg-black/20" />

          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <Bell :size="16" class="shrink-0" /> Notification Settings
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <Shield :size="16" class="shrink-0" /> Privacy Settings
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <div class="my-1 h-px bg-black/20" />

          <button disabled :class="menuRowDisabled" title="Coming in a later phase">
            <Pencil :size="16" class="shrink-0" /> Edit Per-server Profile
            <span class="ml-auto rounded bg-black/25 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-muted">Soon</span>
          </button>
          <button :class="menuRowActive" @click="toggleHideMuted()">
            <EyeOff :size="16" class="shrink-0" /> Hide Muted Channels
            <span
              class="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-sm border"
              :class="hideMuted ? 'border-brand bg-brand' : 'border-muted'"
            >
              <Check v-if="hideMuted" :size="11" class="text-white" />
            </span>
          </button>
          <div class="my-1 h-px bg-black/20" />

          <button :class="menuRowActive" @click="copyServerInfo()">
            <Info :size="16" class="shrink-0" /> Copy Server Info
            <Check v-if="infoCopied" :size="14" class="ml-auto shrink-0 text-status-online" />
            <ChevronRight v-else :size="14" class="ml-auto shrink-0 text-muted" />
          </button>

          <template v-if="isOwner">
            <div class="my-1 h-px bg-black/20" />
            <button :class="menuRowDanger" @click="guildMenuOpen = false; showDeleteServer = true">
              <Trash2 :size="16" class="shrink-0" /> Delete Server
            </button>
          </template>
        </div>
      </div>
      <!-- click-away backdrop for the server menu -->
      <div v-if="guildMenuOpen" class="fixed inset-0 z-30" @click="guildMenuOpen = false" />
    </template>
    <template #channels>
      <p v-if="!guilds.guilds.length" class="px-2 text-sm">
        No servers yet — create one from the home screen.
      </p>
      <template v-else-if="guilds.workspace">
        <button
          v-if="canSeeModLog"
          type="button"
          class="mb-3 flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-sm hover:bg-hover hover:text-body"
          :class="showModLog ? 'bg-active text-body' : ''"
          title="Only Moderators and up can see this"
          @click="openModLog()"
        >
          <ScrollText :size="15" class="shrink-0" /> mod-log
        </button>
        <section v-for="group in guilds.channelTree(guilds.workspace.guild.id).groups" :key="group.category.id" class="mb-3">
          <h3 class="group flex items-center gap-1 px-1 pb-1 text-xs font-semibold uppercase tracking-wide">
            <span class="min-w-0 flex-1 truncate">{{ group.category.name }}</span>
            <button
              v-if="canManageChannels"
              class="rounded p-0.5 text-muted transition-colors hover:bg-hover hover:text-body"
              title="Create channel in this category"
              @click="openCreateChannel(group.category.id)"
            >
              <Plus :size="15" />
            </button>
            <button
              v-if="canManageChannels"
              class="hidden rounded p-0.5 text-muted hover:text-danger group-hover:block"
              title="Delete category"
              @click="removeChannel(group.category)"
            >
              <X :size="14" />
            </button>
          </h3>
          <template v-for="c in group.channels" :key="c.id">
            <div
              class="group flex items-center rounded text-sm hover:bg-hover hover:text-body"
              :class="c.id === activeChannel?.id ? 'bg-active text-body' : ''"
            >
              <button
                type="button"
                class="min-w-0 flex-1 truncate px-2 py-1 text-left"
                @click="selectChannel(c)"
              >
                <span v-if="c.type === 'voice'">🔊</span><span v-else>#</span>
                {{ c.name }}
              </button>
              <button
                v-if="canManageChannels"
                class="hidden pr-2 text-muted hover:text-danger group-hover:block"
                title="Delete channel"
                @click="removeChannel(c)"
              >
                <X :size="14" class="inline" />
              </button>
            </div>
            <!-- Voice channel participants (§5.8 voice states): the connected channel uses the
                 live LiveKit board (speaking ring); other channels render gateway voice-state rows. -->
            <div v-if="c.type === 'voice'" class="mb-1 ml-3 space-y-0.5">
              <div
                v-for="p in sidebarVoiceRows(c)"
                :key="p.key"
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs"
                @contextmenu="openMemberMenu(p.userId, $event, c.id)"
              >
                <span
                  class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-composer text-[9px] font-bold"
                  :class="p.speaking ? 'ring-2 ring-status-online' : ''"
                >
                  {{ initials(p.name) }}
                </span>
                <span
                  class="min-w-0 flex-1 truncate"
                  :class="p.speaking ? 'text-body' : 'text-muted'"
                >
                  {{ p.name }}
                </span>
                <LockInBadge :number="shared.numberOf(c.id, p.userId)" />
                <MicOff v-if="p.micMuted" :size="11" class="shrink-0 text-danger" title="Microphone muted" />
              </div>
            </div>
          </template>
        </section>
        <section v-if="guilds.channelTree(guilds.workspace.guild.id).orphaned.length">
          <template v-for="c in guilds.channelTree(guilds.workspace.guild.id).orphaned" :key="c.id">
            <div
              class="group flex items-center rounded text-sm hover:bg-hover hover:text-body"
              :class="c.id === activeChannel?.id ? 'bg-active text-body' : ''"
            >
              <button
                type="button"
                class="min-w-0 flex-1 truncate px-2 py-1 text-left"
                @click="selectChannel(c)"
              >
                {{ c.type === 'voice' ? '🔊' : '#' }} {{ c.name }}
              </button>
              <button
                v-if="canManageChannels"
                class="hidden pr-2 text-muted hover:text-danger group-hover:block"
                title="Delete channel"
                @click="removeChannel(c)"
              >
                <X :size="14" class="inline" />
              </button>
            </div>
            <!-- Voice channel participants (§5.8 voice states): live board for the connected
                 channel; gateway voice-state rows for the others. -->
            <div v-if="c.type === 'voice'" class="mb-1 ml-3 space-y-0.5">
              <div
                v-for="p in sidebarVoiceRows(c)"
                :key="p.key"
                class="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs"
                @contextmenu="openMemberMenu(p.userId, $event, c.id)"
              >
                <span
                  class="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-composer text-[9px] font-bold"
                  :class="p.speaking ? 'ring-2 ring-status-online' : ''"
                >
                  {{ initials(p.name) }}
                </span>
                <span
                  class="min-w-0 flex-1 truncate"
                  :class="p.speaking ? 'text-body' : 'text-muted'"
                >
                  {{ p.name }}
                </span>
                <LockInBadge :number="shared.numberOf(c.id, p.userId)" />
                <MicOff v-if="p.micMuted" :size="11" class="shrink-0 text-danger" title="Microphone muted" />
              </div>
            </div>
          </template>
        </section>
      </template>
    </template>

    <!-- User panel (sample: avatar+name+status, 🎤⌄ 🎧⌄ ⚙) -->
    <template #user-panel>
      <template v-if="auth.user">
        <span class="relative shrink-0">
          <span class="flex h-8 w-8 items-center justify-center rounded-full bg-composer text-xs font-bold">
            {{ initials(auth.user.displayName ?? auth.user.username) }}
          </span>
          <span
            data-dot
            class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-rail"
            :class="presenceClass(guilds.lost ? 'Offline' : auth.user.status)"
            :title="myStatus"
          />
        </span>
        <span class="min-w-0 flex-1 leading-tight">
          <span class="block truncate text-sm font-medium text-body">
            {{ auth.user.displayName ?? auth.user.username }}
          </span>
          <StatusLine :status="myStatus" :in-voice="!guilds.lost && voice.status === 'connected'" />
        </span>
        <!-- Mic + device chevron -->
        <button
          class="rounded p-1 transition-colors hover:bg-hover hover:text-body"
          :class="[voice.micMuted || voice.serverMuted ? 'text-danger' : 'text-muted', voice.serverMuted && 'cursor-not-allowed opacity-60']"
          :title="micLabel"
          :aria-disabled="voice.serverMuted"
          @click="voice.toggleMic()"
        >
          <MicOff v-if="voice.micMuted || voice.serverMuted" :size="17" />
          <Mic v-else :size="17" :class="voice.micStarting && 'animate-pulse opacity-40'" />
        </button>
        <!-- Input quick menu: device / profile / volume / level (Discord-style popover). -->
        <VoiceDeviceMenu
          kind="input"
          :open="quickMenu === 'input'"
          @toggle="toggleQuickMenu('input')"
          @close="quickMenu = null"
          @open-settings="openVoiceSettings()"
        />
        <!-- Headphones + device chevron. Deafen is live (PR-3, bible §6.4): it silences
             remote audio and auto-mutes the mic; undeafen leaves the mic muted. -->
        <button
          class="rounded p-1 transition-colors hover:bg-hover hover:text-body"
          :class="[voice.deafened || voice.serverDeafened ? 'text-danger' : 'text-muted', voice.serverDeafened && 'cursor-not-allowed opacity-60']"
          :title="deafenLabel"
          :aria-disabled="voice.serverDeafened"
          @click="voice.toggleDeafen()"
        >
          <HeadphoneOff v-if="voice.deafened || voice.serverDeafened" :size="17" />
          <Headphones v-else :size="17" />
        </button>
        <!-- Output quick menu: device / volume (Discord-style popover). -->
        <VoiceDeviceMenu
          kind="output"
          :open="quickMenu === 'output'"
          @toggle="toggleQuickMenu('output')"
          @close="quickMenu = null"
          @open-settings="openVoiceSettings()"
        />
        <!-- Settings gear (bottom, like the sample) — opens the full settings overlay -->
        <button
          class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-body"
          title="User settings"
          @click="settingsOpen = true"
        >
          <Settings :size="17" />
        </button>
      </template>
      <span v-else class="text-sm text-muted">Not signed in</span>
    </template>

    <!-- Voice connection panel (Bible §6.3 — above the user panel; PR-1 step 4) -->
    <template #voice-panel>
      <div
        v-if="voice.inRoom || voice.status === 'error'"
        class="border-t border-black/20 bg-rail px-2 py-1.5 text-xs"
      >
        <div class="flex items-center gap-1.5">
          <span
            class="h-2 w-2 shrink-0 rounded-full"
            :class="
              voice.status === 'connected'
                ? 'bg-status-online'
                : voice.status === 'error'
                  ? 'bg-danger'
                  : 'animate-pulse bg-status-idle'
            "
          />
          <span class="min-w-0 flex-1 leading-tight">
            <span class="block truncate font-semibold text-header">{{ voiceStatusText }}</span>
            <span v-if="voiceChannel" class="block truncate text-muted">
              {{ voiceChannel.name }} — {{ voiceGuildName }}
            </span>
          </span>
          <!-- Shows that Lock In is on; one click ends it. -->
          <button
            v-if="lockIn.on"
            type="button"
            class="inline-flex shrink-0 items-center gap-1 rounded bg-brand px-1.5 py-1 font-semibold text-white hover:opacity-90"
            title="End Lock In"
            @click="shared.end()"
          >
            Lock In <X :size="12" />
          </button>
          <button
            class="shrink-0 rounded p-1 text-muted transition-colors hover:bg-hover hover:text-danger"
            title="Disconnect from voice"
            @click="voice.leave()"
          >
            <PhoneOff :size="15" />
          </button>
        </div>
        <p v-if="voice.errorMsg" class="mt-1 break-words text-danger">{{ voice.errorMsg }}</p>
      </div>
      <div
        v-else-if="voice.lastLeft && disconnectFlash"
        class="flex items-center gap-2 border-t border-black/20 bg-rail px-2 py-1.5 text-xs text-muted"
      >
        <!-- Pairs with the leave chime (voice store); hides itself after a few seconds. -->
        <PhoneOff :size="13" class="shrink-0" />
        <span class="min-w-0 truncate">
          Left {{ voice.lastLeft.channelName }}<template v-if="voice.lastLeft.guildName"> — {{ voice.lastLeft.guildName }}</template>
        </span>
      </div>
    </template>

    <!-- Mobile top bar (bible §7.4): visible below 1024px — the member-list toggle is
         always here; the nav-drawer toggle only below 768px, where the sidebar itself
         collapses into a drawer. -->
    <div class="flex h-12 shrink-0 items-center gap-1 border-b border-black/20 bg-main px-2 lg:hidden">
      <button
        type="button"
        class="rounded p-2 text-muted transition-colors hover:bg-hover hover:text-body md:hidden"
        aria-label="Open navigation menu"
        :aria-expanded="navOpen"
        @click="navOpen = !navOpen"
      >
        <Menu :size="20" />
      </button>
      <span class="min-w-0 flex-1 truncate px-1 text-sm font-semibold text-body">
        {{ showModLog ? MOD_LOG : activeChannel?.name ?? guilds.workspace?.guild.name ?? 'Mist' }}
      </span>
      <button
        type="button"
        class="rounded p-2 text-muted transition-colors hover:bg-hover hover:text-body"
        aria-label="Toggle member list"
        :aria-expanded="membersOpen"
        @click="membersOpen = !membersOpen"
      >
        <Users :size="20" />
      </button>
    </div>

    <!-- Main content: voice board when a voice channel is active (PR-1 step 5, ported
         from the legacy in-room view minus camera/video/audio-settings), otherwise the
         Phase 2 message placeholder. -->
    <ModLog v-if="showModLog" :key="guildId" :guild-id="guildId" />
    <div
      v-else-if="activeChannel?.type === 'voice'"
      class="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto p-8 text-center"
    >
      <div class="w-full max-w-md">
        <h1 class="text-xl font-semibold text-body">🔊 {{ activeChannel.name }}</h1>
        <p class="mt-1 text-sm text-muted">{{ guilds.workspace?.guild.name }}</p>

        <template v-if="voice.channelId === activeChannel.id">
          <p v-if="voice.warnMsg" class="mt-3 text-sm text-status-idle">{{ voice.warnMsg }}</p>
          <div
            v-if="voice.soundLocked"
            class="mt-3 flex items-center justify-between gap-2 rounded-lg bg-floating px-3 py-2 text-sm"
          >
            <span>🔇 Your browser blocked Mist from playing sound.</span>
            <button
              class="shrink-0 rounded bg-brand px-2.5 py-1 text-xs font-medium text-white hover:opacity-90"
              @click="voice.enableSound()"
            >
              Tap to enable sound
            </button>
          </div>
          <p class="mt-2 text-xs text-muted">{{ voice.audioState }}</p>
          <VoiceRoster
            class="mt-4"
            :participants="voice.participants"
            @menu="(userId, e) => openMemberMenu(userId, e, activeChannel?.id)"
          />
        </template>
        <button
          v-else
          class="mt-4 inline-flex items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white hover:opacity-90"
          @click="joinActiveVoice()"
        >
          <Headphones :size="16" /> Join Voice
        </button>
      </div>
    </div>
    <div v-else class="flex min-h-0 flex-1 items-center justify-center p-8 text-center text-muted">
      <div v-if="guilds.workspace">
        <h1 class="text-xl font-semibold text-body">{{ guilds.workspace.guild.name }}</h1>
        <p class="mt-1 text-sm">Messages arrive in Phase 2 — pick a text channel to see the slot.</p>
        <p v-if="!guilds.connected" class="mt-2 text-xs text-danger">Gateway disconnected…</p>
      </div>
      <div v-else>
        <h1 class="text-xl font-semibold text-body">No server selected</h1>
        <p class="mt-1 text-sm">Pick a server from the rail, or create one on the home screen.</p>
      </div>
    </div>

    <LockInInvite />
    <LockInBars :participants="voice.participants" />

    <!-- Mobile voice bar (bible §7.4): the sidebar voice panel lives inside the nav
         drawer, so the live controls move to a bottom bar below 768px. Mirrors
         #voice-panel: status dot + channel, mic, deafen, disconnect. -->
    <div
      v-if="(voice.inRoom || voice.status === 'error') && auth.user"
      class="flex shrink-0 items-center gap-1 border-t border-black/20 bg-rail px-2 py-1.5 md:hidden"
    >
      <span
        class="h-2 w-2 shrink-0 rounded-full"
        :class="
          voice.status === 'connected'
            ? 'bg-status-online'
            : voice.status === 'error'
              ? 'bg-danger'
              : 'animate-pulse bg-status-idle'
        "
      />
      <span class="min-w-0 flex-1 truncate text-xs font-semibold text-header">
        {{ voiceStatusText }}
      </span>
      <!-- Shows that Lock In is on; one click ends it. -->
      <button
        v-if="lockIn.on"
        type="button"
        class="inline-flex shrink-0 items-center gap-1 rounded bg-brand px-2 py-1.5 text-xs font-semibold text-white"
        title="End Lock In"
        @click="shared.end()"
      >
        Lock In <X :size="12" />
      </button>
      <button
        type="button"
        class="rounded p-1.5 transition-colors hover:bg-hover hover:text-body"
        :class="[voice.micMuted || voice.serverMuted ? 'text-danger' : 'text-muted', voice.serverMuted && 'cursor-not-allowed opacity-60']"
        :title="micLabel"
          :aria-disabled="voice.serverMuted"
        :aria-label="micLabel"
        @click="voice.toggleMic()"
      >
        <MicOff v-if="voice.micMuted || voice.serverMuted" :size="17" />
        <Mic v-else :size="17" :class="voice.micStarting && 'animate-pulse opacity-40'" />
      </button>
      <button
        type="button"
        class="rounded p-1.5 transition-colors hover:bg-hover hover:text-body"
        :class="[voice.deafened || voice.serverDeafened ? 'text-danger' : 'text-muted', voice.serverDeafened && 'cursor-not-allowed opacity-60']"
        :title="deafenLabel"
          :aria-disabled="voice.serverDeafened"
        :aria-label="deafenLabel"
        @click="voice.toggleDeafen()"
      >
        <HeadphoneOff v-if="voice.deafened || voice.serverDeafened" :size="17" />
        <Headphones v-else :size="17" />
      </button>
      <button
        type="button"
        class="shrink-0 rounded p-1.5 text-muted transition-colors hover:bg-hover hover:text-danger"
        title="Disconnect from voice"
        aria-label="Disconnect from voice"
        @click="voice.leave()"
      >
        <PhoneOff :size="17" />
      </button>
    </div>

    <!-- Member list -->
    <template #members>
      <template v-if="guilds.workspace">
        <h3 class="mb-2 text-xs font-semibold uppercase tracking-wide">
          Members — {{ guilds.workspace.members.length }}
        </h3>
        <ul v-if="guilds.workspace.membersLoaded" class="space-y-1">
          <li
            v-for="m in guilds.workspace.members"
            :key="m.userId"
            :data-member="m.userId"
            class="group flex items-center gap-2 rounded px-2 py-1 hover:bg-hover"
            @contextmenu="openMemberMenu(m.userId, $event)"
          >
            <span class="relative shrink-0">
              <span class="flex h-8 w-8 items-center justify-center rounded-full bg-composer text-xs font-bold">
                {{ initials(guilds.displayName(m)) }}
              </span>
              <span
                class="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-sidebar"
                :class="presenceClass(m.presence)"
                :title="m.presence"
              />
            </span>
            <span class="min-w-0 flex-1 leading-tight">
              <span class="block truncate text-sm text-body">{{ guilds.displayName(m) }}</span>
              <StatusLine :status="m.presence" :in-voice="guilds.isInVoice(m.userId, m.guildId)" />
            </span>
            <span
              v-if="m.role !== 'Member'"
              class="rounded bg-floating px-1 text-[10px] font-semibold text-header"
            >
              {{ m.role }}
            </span>
            <!-- For touch and keyboard, which may have no right-click. -->
            <button
              v-if="canModerate(m.userId)"
              class="shrink-0 rounded p-0.5 text-muted hover:text-body lg:opacity-0 lg:focus:opacity-100 lg:group-hover:opacity-100"
              :aria-label="`Actions for ${guilds.displayName(m)}`"
              aria-haspopup="menu"
              @click="openMemberMenu(m.userId, $event)"
            >
              <MoreVertical :size="15" />
            </button>
          </li>
        </ul>
        <p v-else class="px-2 text-sm">Loading members…</p>
      </template>
    </template>

    <!-- Create channel modal (Admin+) — channels always live under a category -->
    <div
      v-if="channelModal"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      @click.self="channelModal = false"
    >
      <form class="w-full max-w-sm rounded-lg bg-floating p-5 shadow-xl" @submit.prevent="createChannel">
        <h2 class="text-lg font-semibold text-header">
          Create {{ newChannel.type === 'voice' ? 'Voice' : 'Text' }} Channel
        </h2>

        <p class="mt-4 text-xs font-bold uppercase tracking-wide text-muted">Channel type</p>
        <div class="mt-2 grid grid-cols-2 gap-2">
          <button
            v-for="t in channelTypes"
            :key="t.value"
            type="button"
            class="rounded-lg border p-3 text-center transition-colors"
            :class="
              newChannel.type === t.value
                ? 'border-brand bg-brand/10 text-body'
                : 'border-black/20 bg-composer text-muted hover:text-body'
            "
            @click="newChannel.type = t.value"
          >
            <span class="block text-lg leading-none">{{ t.icon }}</span>
            <span class="mt-1 block text-xs font-medium">{{ t.label }}</span>
          </button>
        </div>

        <p class="mt-4 text-xs font-bold uppercase tracking-wide text-muted">Category</p>
        <select
          v-model="newChannel.parentId"
          class="mt-1 w-full rounded bg-composer px-3 py-2 text-sm text-body focus:outline-none focus:ring-2 focus:ring-brand"
        >
          <option value="">No category</option>
          <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
        <p class="mt-1 text-xs text-muted">Channels are grouped under a category in the sidebar.</p>

        <p class="mt-4 text-xs font-bold uppercase tracking-wide text-muted">Channel name</p>
        <input
          v-model="newChannel.name"
          type="text"
          required
          maxlength="100"
          :placeholder="newChannel.type === 'text' ? 'new-channel' : 'New Channel'"
          class="mt-1 w-full rounded bg-composer px-3 py-2 text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
        />
        <p class="mt-1 text-xs text-muted">
          {{
            newChannel.type === 'text'
              ? 'Lowercase letters, numbers and hyphens only.'
              : '1–100 characters.'
          }}
        </p>
        <p v-if="channelError" class="mt-2 text-sm text-danger">{{ channelError }}</p>

        <div class="mt-5 flex justify-end gap-2">
          <button type="button" class="rounded px-3 py-1.5 text-sm text-muted hover:text-body" @click="channelModal = false">
            Cancel
          </button>
          <button type="submit" class="rounded bg-brand px-4 py-1.5 text-sm font-medium text-white hover:opacity-90">
            Create
          </button>
        </div>
      </form>
    </div>

    <!-- Create category modal (Admin+) — separate flow; categories group channels -->
    <div
      v-if="categoryModal"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      @click.self="categoryModal = false"
    >
      <form class="w-full max-w-sm rounded-lg bg-floating p-5 shadow-xl" @submit.prevent="createCategory">
        <h2 class="text-lg font-semibold text-header">Create Category</h2>
        <p class="mt-1 text-xs text-muted">Categories group channels — channels live inside them.</p>

        <p class="mt-4 text-xs font-bold uppercase tracking-wide text-muted">Category name</p>
        <input
          v-model="newCategoryName"
          type="text"
          required
          maxlength="100"
          placeholder="New Category"
          class="mt-1 w-full rounded bg-composer px-3 py-2 text-body placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-brand"
        />
        <p v-if="categoryError" class="mt-2 text-sm text-danger">{{ categoryError }}</p>

        <div class="mt-5 flex justify-end gap-2">
          <button type="button" class="rounded px-3 py-1.5 text-sm text-muted hover:text-body" @click="categoryModal = false">
            Cancel
          </button>
          <button type="submit" class="rounded bg-brand px-4 py-1.5 text-sm font-medium text-white hover:opacity-90">
            Create
          </button>
        </div>
      </form>
    </div>

    <!-- Invite modal -->
    <div
      v-if="showInvite"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      @click.self="showInvite = false"
    >
      <form class="w-full max-w-md rounded-lg bg-floating p-6 shadow-xl" @submit.prevent>
        <h2 class="text-lg font-semibold text-header">Invite people</h2>
        <p class="mt-1 text-sm text-muted">
          Share this link with anyone — they'll be able to join
          <span class="text-body">{{ guilds.workspace?.guild.name }}</span>.
        </p>
        <div v-if="inviteLink" class="mt-4 flex gap-2">
          <input
            :value="inviteLink"
            readonly
            class="min-w-0 flex-1 rounded bg-composer px-3 py-2 text-sm text-body focus:outline-none"
            @focus="($event.target as HTMLInputElement).select()"
          />
          <button type="button" class="rounded bg-brand px-3 py-2 text-sm font-medium text-white hover:opacity-90" @click="copyInvite()">
            {{ copied ? '✓ Copied' : 'Copy' }}
          </button>
        </div>
        <p v-else-if="inviteError" class="mt-4 text-sm text-danger">{{ inviteError }}</p>
        <p v-else class="mt-4 text-sm text-muted">Generating link…</p>
        <div class="mt-5 flex justify-end">
          <button type="button" class="rounded px-3 py-1.5 text-sm text-muted hover:text-body" @click="showInvite = false">
            Done
          </button>
        </div>
      </form>
    </div>

    <!-- Delete-server confirmation (Owner) -->
    <div
      v-if="showDeleteServer && guilds.workspace"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      @click.self="showDeleteServer = false"
    >
      <form class="w-full max-w-sm rounded-lg bg-floating p-6 shadow-xl" @submit.prevent="deleteServer()">
        <h2 class="text-lg font-semibold text-header">Delete {{ guilds.workspace.guild.name }}</h2>
        <p class="mt-2 text-sm text-muted">
          This deletes the server, its channels, and all membership. This cannot be undone.
        </p>
        <p class="mt-3 text-xs text-muted">
          Type <span class="font-mono text-body">{{ guilds.workspace.guild.name }}</span> to confirm:
        </p>
        <input
          v-model="confirmDeleteName"
          type="text"
          class="mt-1 w-full rounded bg-composer px-3 py-2 text-sm text-body focus:outline-none focus:ring-2 focus:ring-danger"
        />
        <p v-if="deleteError" class="mt-2 text-sm text-danger">{{ deleteError }}</p>
        <div class="mt-4 flex justify-end gap-2">
          <button type="button" class="rounded px-3 py-1.5 text-sm text-muted hover:text-body" @click="showDeleteServer = false">
            Cancel
          </button>
          <button type="submit" class="rounded bg-danger px-3 py-1.5 text-sm font-medium text-white hover:opacity-90">
            Delete server
          </button>
        </div>
      </form>
    </div>
    <MemberMenu
      v-if="memberMenu && menuMember && myMember"
      :me="myMember"
      :member="menuMember"
      :channel-id="memberMenu.channelId"
      :room-muted="isRoomMuted(menuMember.userId, memberMenu.channelId)"
      :voice-channels="voiceChannels"
      :x="memberMenu.x"
      :y="memberMenu.y"
      @kick="kickTarget = menuMember ?? null"
      @close="memberMenu = null"
    />
    <KickDialog v-if="kickTarget" :member="kickTarget" @close="kickTarget = null" />
    <ServerSettings
      v-if="serverSettingsOpen && guilds.workspace && myMember"
      :guild-id="guilds.workspace.guild.id"
      :guild-name="guilds.workspace.guild.name"
      :me="myMember"
      :members="guilds.workspace.members"
      @close="serverSettingsOpen = false"
    />
    <!-- User settings overlay (gear in the user panel) -->
    <SettingsOverlay v-if="settingsOpen" @close="settingsOpen = false" />
  </AppShell>
</template>
