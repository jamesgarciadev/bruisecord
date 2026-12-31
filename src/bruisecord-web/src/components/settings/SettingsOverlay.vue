<script setup lang="ts">
// Full-screen User Settings overlay (sample: left nav + pane, opened by the
// gear in the user panel). Nav mirrors the sample's grouping; panes are honest
// about what the backend supports today — display/reveal works, editing and
// the rest carry "coming soon" affordances until their phase lands.

import { computed, nextTick, onMounted, onUnmounted, ref, watch, type Component } from 'vue'
import { useRouter } from 'vue-router'
import {
  Accessibility,
  Bell,
  CheckCircle2,
  ChevronRight,
  Headphones,
  Info,
  KeyRound,
  Languages,
  LogOut,
  MessageSquare,
  Monitor,
  Palette,
  Pencil,
  Search,
  ShieldCheck,
  User,
  Users,
  X,
} from 'lucide-vue-next'

import PasswordInput from '@/components/PasswordInput.vue'
import { useAuthStore } from '@/stores/auth'
import { useVoiceStore } from '@/stores/voice'
import { api } from '@/lib/api'
import ConnectCodePane from '@/components/settings/ConnectCodePane.vue'
import PeoplePane from '@/components/settings/PeoplePane.vue'
import VoiceSettingsPane from '@/components/settings/VoiceSettingsPane.vue'

const props = defineProps<{ page?: string }>()
const emit = defineEmits<{ close: [] }>()
const auth = useAuthStore()
const voice = useVoiceStore()
const router = useRouter()

// ---- nav model (mirrors the sample) ---------------------------------------
type Leaf = { id: string; label: string; icon?: Component }
type Entry = { id?: string; label: string; icon?: Component; badge?: string; children?: Leaf[] }

// Experience leads — voice/video is our main foundation and function.
const role = auth.user?.instanceRole
const mist: Leaf[] = [
  ...(role === 'Owner' || role === 'Admin' ? [{ id: 'connect-code', label: 'Connect a friend', icon: KeyRound }] : []),
  ...(role === 'Owner' ? [{ id: 'people', label: 'People & devices', icon: Users }] : []),
]
const sections: Entry[] = [
  ...(mist.length ? [{ id: 'mist', label: 'This Mist', icon: ShieldCheck, children: mist }] : []),
  {
    label: 'Experience', children: [
      { id: 'voice', label: 'Voice & Video', icon: Headphones },
      { id: 'appearance', label: 'Appearance', icon: Palette },
      { id: 'accessibility', label: 'Accessibility', icon: Accessibility },
      { id: 'system', label: 'System', icon: Monitor },
      { id: 'language', label: 'Language & Time', icon: Languages },
    ],
  },
  {
    id: 'account', label: 'Account', icon: User, children: [
      { id: 'account-info', label: 'Account Info' },
      { id: 'password', label: 'Password & Security' },
      { id: 'account-status', label: 'Account Status' },
    ],
  },
  { id: 'data-privacy', label: 'Data & Privacy', icon: ShieldCheck, badge: 'New' },
  { id: 'messaging', label: 'Messaging Permissions', icon: MessageSquare },
  { id: 'notifications', label: 'Notifications', icon: Bell },
]

const ACCOUNT_CHILDREN = ['account-info', 'password', 'account-status']
// Land on Voice & Video — the experience pane is the point of this app.
const active = ref(props.page ?? 'voice')
const isAccountPage = computed(() => active.value === 'account' || ACCOUNT_CHILDREN.includes(active.value))

const pageTitle = computed(() => {
  // Prefer the leaf's own label (e.g. "Voice & Video") over its group heading.
  for (const e of sections) {
    const leaf = e.children?.find((c) => c.id === active.value)
    if (leaf) return leaf.label
  }
  for (const e of sections) {
    if (e.id === active.value || e.children?.some((c) => c.id === active.value)) return e.label
  }
  return 'User Settings'
})

// Clicking a sub-item scrolls to its section on the Account page.
const anchors: Record<string, HTMLElement | null> = {}
watch(active, async (id) => {
  await nextTick()
  anchors[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
})

// ---- search filter ---------------------------------------------------------
const q = ref('')
const filtered = computed(() => {
  const s = q.value.trim().toLowerCase()
  if (!s) return sections
  const out: Entry[] = []
  for (const e of sections) {
    const self = e.label.toLowerCase().includes(s)
    if (e.children) {
      const kids = e.children.filter((c) => c.label.toLowerCase().includes(s))
      if (kids.length || (self && !kids.length)) out.push({ ...e, children: kids.length ? kids : e.children })
    } else if (self) out.push(e)
  }
  return out
})

// ---- account data (read-only until the profile/password endpoints land) ---
const displayName = computed(() => auth.user?.displayName ?? auth.user?.username ?? '—')
const initials = computed(() =>
  displayName.value.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || '?',
)

const revealEmail = ref(false)
const maskedEmail = computed(() => {
  const email = auth.user?.email
  if (!email) return '—'
  if (revealEmail.value) return email
  const [local = '', domain = ''] = email.split('@')
  return '•'.repeat(Math.min(local.length, 11)) + '@' + domain
})

const bannerOpen = ref(true)

// ---- soon-pane notes (what ships where) ------------------------------------
const soonNote: Record<string, string> = {
  'data-privacy': 'Data export arrives with the privacy phase.',
  messaging: 'Per-server messaging permission defaults arrive with roles.',
  notifications: 'Notification preferences arrive with Phase 2 messaging.',
  appearance: 'Theme controls arrive with the polish phase.',
  accessibility: 'Accessibility options arrive with the polish phase.',
  system: 'Client-level options arrive with the polish phase.',
  language: 'Language and timezone arrive with the polish phase.',
}

const soonIcon = computed<Component>(() => {
  for (const e of sections) {
    if (e.id === active.value) return e.icon ?? User
    const hit = e.children?.find((c) => c.id === active.value)
    if (hit) return hit.icon ?? e.icon ?? User
  }
  return User
})

// ---- close / sign out ------------------------------------------------------
function onKey(e: KeyboardEvent): void { if (e.key === 'Escape') emit('close') }
onMounted(() => window.addEventListener('keydown', onKey))
onUnmounted(() => window.removeEventListener('keydown', onKey))

function signOut(): void {
  emit('close')
  // B2: leave the LiveKit room before signing out — bible §6.3 lists logout as a leave trigger.
  voice.leave()
  void auth.logout().then(() => router.push('/login'))
}

// ---- account actions (disable / delete) -----------------------------------
const accountBusy = ref(false)

async function accountAction(kind: 'disable' | 'delete'): Promise<void> {
  if (accountBusy.value) return
  const msg = kind === 'disable'
    ? "Disable your account?\n\nYou will be signed out and won't be able to log back in until your account is re-enabled."
    : 'Permanently close your account?\n\nThis cannot be undone.\n\n' +
      '• Your messages, memberships and uploads will be deleted\n' +
      '• Guilds you own will be transferred to another member, or deleted if you are the only one'
  if (!window.confirm(msg)) return
  accountBusy.value = true
  try {
    if (kind === 'disable') await api.disableAccount()
    else await api.deleteAccount()
    emit('close')
    voice.leave() // B2: same leave-trigger as signOut (account disable/delete)
    await auth.logout()
    router.push('/login')
  } catch (e) {
    window.alert(e instanceof Error ? e.message : 'Something went wrong.')
  } finally {
    accountBusy.value = false
  }
}

// ---- profile edit (display name) ------------------------------------------
const editingName = ref(false)
const nameDraft = ref('')
const nameBusy = ref(false)
const nameError = ref('')

function startNameEdit(): void {
  nameDraft.value = auth.user?.displayName ?? ''
  nameError.value = ''
  editingName.value = true
}

async function saveName(): Promise<void> {
  if (nameBusy.value) return
  nameBusy.value = true
  nameError.value = ''
  try {
    auth.setUser(await api.updateProfile(nameDraft.value.trim() || null))
    editingName.value = false
  } catch (e) {
    nameError.value = e instanceof Error ? e.message : 'Could not save your display name.'
  } finally {
    nameBusy.value = false
  }
}

// ---- password change ---------------------------------------------------------
const pwOpen = ref(false)
const pwCurrent = ref('')
const pwNext = ref('')
const pwBusy = ref(false)
const pwError = ref('')
const pwDone = ref(false)

function togglePwForm(): void {
  pwOpen.value = !pwOpen.value
  pwError.value = ''
  pwDone.value = false
  pwCurrent.value = ''
  pwNext.value = ''
}

async function submitPassword(): Promise<void> {
  if (pwBusy.value) return
  pwBusy.value = true
  pwError.value = ''
  pwDone.value = false
  try {
    await api.changePassword(pwCurrent.value, pwNext.value)
    pwCurrent.value = ''
    pwNext.value = ''
    pwDone.value = true
  } catch (e) {
    pwError.value = e instanceof Error ? e.message : 'Could not change your password.'
  } finally {
    pwBusy.value = false
  }
}

/** Nav-card shortcut: jump to the Account Info section. */
function editProfiles(): void {
  active.value = 'account-info'
  anchors['account-info']?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// ---- shared row classes ----------------------------------------------------
const row = 'flex w-full items-center gap-2.5 rounded px-2 py-1.5 text-left text-sm transition-colors'
const rowActive = 'bg-active font-medium text-body'
const rowIdle = 'text-muted hover:bg-hover hover:text-body'
const editBtn =
  'rounded bg-composer px-4 py-1.5 text-sm font-medium text-body transition-opacity hover:opacity-80 disabled:cursor-not-allowed'
</script>

<template>
  <div
    class="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-3 sm:p-8"
    @click.self="emit('close')"
    role="dialog"
    aria-modal="true"
    aria-label="User settings"
  >
    <!-- Large centered modal with allowance around it (like the sample, fullscreen or windowed) -->
    <div class="flex h-[86vh] max-h-[920px] w-full max-w-[1400px] overflow-hidden rounded-lg shadow-2xl">
      <!-- ================= left nav ================= -->
      <aside class="flex w-56 shrink-0 flex-col bg-sidebar px-2 pb-3 pt-4">
        <!-- user card -->
        <div class="flex items-center gap-3 px-2">
          <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-composer text-sm font-bold text-body">
            {{ initials }}
          </span>
          <span class="min-w-0">
            <span class="block truncate text-sm font-semibold text-header">{{ displayName }}</span>
            <button
              class="mt-0.5 flex items-center gap-1 text-xs text-muted transition-colors hover:text-body"
              title="Edit your profile"
              @click="editProfiles"
            >
              Edit Profiles <Pencil :size="11" />
            </button>
          </span>
        </div>

        <!-- search -->
        <div class="relative mt-4">
          <Search :size="14" class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            v-model="q"
            type="text"
            placeholder="Search"
            class="w-full rounded bg-black/25 py-1.5 pl-8 pr-2 text-sm text-body placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-brand"
          />
        </div>

        <!-- nav -->
        <nav class="mt-3 flex-1 space-y-0.5 overflow-y-auto pr-1">
          <template v-for="entry in filtered" :key="entry.id ?? entry.label">
            <!-- group with children (Experience, Account) -->
            <template v-if="entry.children">
              <button
                v-if="entry.id"
                :class="[row, active === entry.id ? rowActive : rowIdle]"
                @click="active = entry.id"
              >
                <component :is="entry.icon" :size="17" class="shrink-0" /> {{ entry.label }}
              </button>
              <p v-else class="px-2 pb-0.5 pt-3 text-xs font-semibold text-muted">{{ entry.label }}</p>
              <div v-if="entry.id" class="ml-[0.85rem] space-y-0.5 border-l border-white/10 pb-1 pl-2">
                <button
                  v-for="leaf in entry.children"
                  :key="leaf.id"
                  :class="[row, 'relative', active === leaf.id ? rowActive : rowIdle]"
                  @click="active = leaf.id"
                >
                  <span
                    v-if="active === leaf.id"
                    class="absolute -left-[9px] top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-white"
                  />
                  {{ leaf.label }}
                </button>
              </div>
            </template>
            <!-- standalone item (Data & Privacy, Messaging Permissions, Notifications) -->
            <button
              v-else
              :class="[row, active === entry.id ? rowActive : rowIdle]"
              @click="active = entry.id!"
            >
              <component :is="entry.icon" :size="17" class="shrink-0" />
              <span class="truncate">{{ entry.label }}</span>
              <span
                v-if="entry.badge"
                class="ml-auto rounded-full bg-brand px-1.5 py-px text-[9px] font-bold uppercase tracking-wide text-white"
              >{{ entry.badge }}</span>
            </button>
          </template>
        </nav>

        <!-- sign out (moved here from the gear menu) -->
        <div class="mt-3 border-t border-white/5 pt-2">
          <button :class="[row, 'text-muted hover:bg-hover hover:text-danger']" @click="signOut()">
            <LogOut :size="16" class="shrink-0" /> Sign Out
          </button>
        </div>
      </aside>

      <!-- ================= main pane ================= -->
      <section class="flex min-w-0 flex-1 flex-col bg-main">
        <header class="flex h-14 shrink-0 items-center justify-between border-b border-white/5 pl-6 pr-4">
          <h1 class="text-lg font-semibold text-header">{{ pageTitle }}</h1>
          <button
            class="rounded p-1 text-muted transition-colors hover:bg-hover hover:text-body"
            title="Close settings (Esc)"
            @click="emit('close')"
          >
            <X :size="18" />
          </button>
        </header>

        <div class="flex-1 overflow-y-auto">
          <div class="mx-auto w-full max-w-4xl px-8 py-8">
            <!-- ============ Account page ============ -->
            <template v-if="isAccountPage && auth.user">
              <!-- Account Info -->
              <section :ref="(el) => { anchors['account-info'] = el as HTMLElement | null }">
                <h2 class="text-xl font-semibold text-header">Account Info</h2>
                <div class="mt-4 space-y-1">
                  <div class="flex items-center justify-between gap-4 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Username</span>
                    <div class="flex items-center gap-3">
                      <span class="text-sm text-body">{{ auth.user.username }}</span>
                      <button disabled :class="editBtn" title="Username changes arrive in a later phase">Edit</button>
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-4 border-t border-white/5 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Email</span>
                    <div class="flex items-center gap-3">
                      <span class="text-sm text-body">{{ maskedEmail }}</span>
                      <button
                        class="text-xs font-medium text-brand hover:underline"
                        @click="revealEmail = !revealEmail"
                      >{{ revealEmail ? 'Hide' : 'Reveal' }}</button>
                      <button disabled :class="editBtn" title="Email change arrives with the privacy phase">Edit</button>
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-4 border-t border-white/5 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Display Name</span>
                    <div v-if="!editingName" class="flex items-center gap-3">
                      <span class="text-sm text-body">{{ displayName }}</span>
                      <button :class="editBtn" @click="startNameEdit">Edit</button>
                    </div>
                    <div v-else class="flex min-w-0 flex-1 flex-col items-end gap-1">
                      <div class="flex w-full items-center justify-end gap-2">
                        <input
                          v-model="nameDraft"
                          type="text"
                          maxlength="32"
                          placeholder="Your display name"
                          class="w-56 rounded bg-black/25 px-2 py-1.5 text-sm text-body placeholder:text-muted focus:outline-none focus:ring-1 focus:ring-brand"
                          @keyup.enter="saveName"
                          @keyup.esc="editingName = false"
                        />
                        <button :class="editBtn" :disabled="nameBusy" @click="saveName">Save</button>
                        <button :class="editBtn" :disabled="nameBusy" @click="editingName = false">Cancel</button>
                      </div>
                      <span v-if="nameError" class="text-xs text-danger">{{ nameError }}</span>
                      <span v-else class="text-xs text-muted">2–32 characters — leave empty to fall back to your initials.</span>
                    </div>
                  </div>
                </div>
              </section>

              <!-- Password & Security -->
              <section :ref="(el) => { anchors['password'] = el as HTMLElement | null }" class="mt-10 border-t border-white/5 pt-8">
                <h2 class="text-xl font-semibold text-header">Password &amp; Security</h2>
                <div class="mt-4 space-y-1">
                  <div class="flex items-center justify-between gap-4 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Password</span>
                    <div class="flex items-center gap-3">
                      <span class="text-sm text-body">••••••••</span>
                      <button :class="editBtn" @click="togglePwForm">{{ pwOpen ? 'Close' : 'Edit' }}</button>
                    </div>
                  </div>
                  <div v-if="pwOpen" class="space-y-2 rounded bg-black/20 px-4 py-3">
                    <div class="flex items-center gap-3">
                      <span class="w-36 shrink-0 text-xs font-medium text-muted">Current password</span>
                      <PasswordInput
                        v-model="pwCurrent"
                        autocomplete="current-password"
                        class="w-64 rounded bg-black/25 px-2 py-1.5 text-sm text-body focus:outline-none focus:ring-1 focus:ring-brand"
                        @keyup.enter="submitPassword"
                      />
                    </div>
                    <div class="flex items-center gap-3">
                      <span class="w-36 shrink-0 text-xs font-medium text-muted">New password</span>
                      <PasswordInput
                        v-model="pwNext"
                        autocomplete="new-password"
                        class="w-64 rounded bg-black/25 px-2 py-1.5 text-sm text-body focus:outline-none focus:ring-1 focus:ring-brand"
                        @keyup.enter="submitPassword"
                      />
                    </div>
                    <p class="text-xs text-muted">10+ characters with 1 capital, 1 number and 1 symbol. Other devices will be signed out.</p>
                    <p v-if="pwError" class="text-xs text-danger">{{ pwError }}</p>
                    <p v-else-if="pwDone" class="text-xs text-brand">✓ Password updated — other devices signed out.</p>
                    <div class="flex justify-end gap-2 pt-1">
                      <button :class="editBtn" @click="togglePwForm">Cancel</button>
                      <button :class="editBtn" :disabled="pwBusy || !pwCurrent || !pwNext" @click="submitPassword">
                        {{ pwBusy ? 'Saving…' : 'Save' }}
                      </button>
                    </div>
                  </div>
                  <div class="flex items-center justify-between gap-4 border-t border-white/5 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Multi-Factor Authentication</span>
                    <button
                      disabled
                      class="flex items-center gap-1 text-sm font-medium text-body disabled:cursor-not-allowed disabled:opacity-60"
                      title="Coming soon"
                    >Set up <ChevronRight :size="14" /></button>
                  </div>
                  <div class="flex items-center justify-between gap-4 border-t border-white/5 py-3">
                    <span class="w-36 shrink-0 text-sm font-medium text-body">Logged-in Devices</span>
                    <span class="flex items-center gap-1 text-sm text-muted">
                      Coming soon <ChevronRight :size="14" />
                    </span>
                  </div>
                </div>
              </section>

              <!-- Account Status -->
              <section :ref="(el) => { anchors['account-status'] = el as HTMLElement | null }" class="mt-10 border-t border-white/5 pt-8">
                <h2 class="text-xl font-semibold text-header">Account Status</h2>

                <div
                  v-if="bannerOpen"
                  class="mt-4 flex items-start gap-3 rounded-lg border border-brand/40 bg-brand/10 px-4 py-3"
                >
                  <Info :size="16" class="mt-0.5 shrink-0 text-brand" />
                  <p class="flex-1 text-sm text-body">
                    Age groups determine which content and settings are available to you.
                    The age gate of Mist requires 13+ — your age group is based on the date of
                    birth you provided at registration.
                  </p>
                  <button class="shrink-0 text-muted transition-colors hover:text-body" title="Dismiss" @click="bannerOpen = false">
                    <X :size="14" />
                  </button>
                </div>

                <div class="mt-4 space-y-1">
                  <div class="flex items-center gap-4 py-3">
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-composer">
                      <User :size="18" class="text-muted" />
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block text-sm font-medium text-body">Age Group</span>
                      <span class="block text-xs text-muted">Based on your date of birth at registration.</span>
                    </span>
                    <span class="text-sm text-muted">Coming soon</span>
                  </div>
                  <div class="flex items-center gap-4 border-t border-white/5 py-3">
                    <span class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-composer">
                      <CheckCircle2 :size="18" class="text-status-online" />
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block text-sm font-medium text-body">Account Standing</span>
                      <span class="block text-xs text-muted">
                        You're following the Mist Community Guidelines. Any violations would appear here.
                      </span>
                    </span>
                    <span class="flex items-center gap-1 text-sm font-medium text-body">
                      All good <ChevronRight :size="14" class="text-muted" />
                    </span>
                  </div>
                </div>
              </section>

              <!-- ============ Account actions (disable / close) ============ -->
              <section class="mt-10 border-t border-white/5 pt-8">
                <div class="py-3">
                  <div class="flex items-center justify-between gap-4">
                    <span class="min-w-0">
                      <span class="block text-sm font-semibold text-header">Disable your account</span>
                      <span class="block text-xs text-muted">Temporarily disable your account.</span>
                    </span>
                    <button
                      :disabled="accountBusy"
                      title="Temporarily disable your account"
                      class="shrink-0 rounded bg-composer px-4 py-1.5 text-sm font-medium text-danger transition-opacity enabled:hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-70"
                      @click="accountAction('disable')"
                    >
                      Disable Account
                    </button>
                  </div>
                </div>
                <div class="flex items-center justify-between gap-4 border-t border-white/5 py-3">
                  <span class="min-w-0">
                    <span class="block text-sm font-semibold text-header">Close your account</span>
                    <span class="block text-xs text-muted">Permanently close your account.</span>
                  </span>
                  <button
                    :disabled="accountBusy"
                    title="Permanently close your account"
                    class="shrink-0 rounded bg-danger px-4 py-1.5 text-sm font-medium text-white transition-opacity enabled:hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-70"
                    @click="accountAction('delete')"
                  >
                    Delete Account
                  </button>
                </div>
              </section>
            </template>

            <!-- ============ Voice & Video pane (PR-2 — real settings) ============ -->
            <VoiceSettingsPane v-else-if="active === 'voice'" />
            <ConnectCodePane v-else-if="active === 'connect-code' || (active === 'mist' && mist.length)" />
            <PeoplePane v-else-if="active === 'people'" />

            <!-- ============ Coming-soon pane ============ -->
            <div v-else class="flex min-h-[50vh] flex-col items-center justify-center gap-3 text-center">
              <span class="flex h-14 w-14 items-center justify-center rounded-full bg-composer">
                <component :is="soonIcon" :size="24" class="text-muted" />
              </span>
              <p class="text-lg font-semibold text-header">{{ pageTitle === 'User Settings' ? '' : pageTitle }}</p>
              <span class="rounded-full bg-hover px-3 py-1 text-xs font-semibold uppercase tracking-wide text-muted">
                Coming soon
              </span>
              <p class="max-w-sm text-sm text-muted">
                {{ soonNote[active] ?? 'This part of User Settings ships in a later phase.' }}
              </p>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
