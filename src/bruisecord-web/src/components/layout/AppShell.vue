<script setup lang="ts">
// Phase 0 shell — empty 4-column Discord-like layout (bible §7.1).
// Phase 1 fills the guild rail + channel sidebar from the gateway `ready` payload.
// Surface colors come from the design tokens in assets/main.css (bg-rail, bg-sidebar,
// bg-main, text-muted, ...) — architecture follows design-references/party-voice-plaza.
// Kept presentational (slots only) so its spec mounts without Pinia; GuildView feeds it.
//
// Responsive (bible §7.4): below 768px the guild rail + channel sidebar collapse into one
// slide-out drawer (v-model:navOpen); below 1024px the member list becomes a slide-in
// drawer (v-model:membersOpen). Open state lives in the parent (GuildView); the scrim
// below closes both on tap.
const navOpen = defineModel<boolean>('navOpen', { default: false })
const membersOpen = defineModel<boolean>('membersOpen', { default: false })

/** What the right column is called: "Members" in a server. */
withDefaults(defineProps<{ asideLabel?: string }>(), { asideLabel: 'Members' })

function closeDrawers(): void {
  navOpen.value = false
  membersOpen.value = false
}
</script>

<template>
  <div class="flex h-full overflow-hidden">
    <!-- Guild rail (72px) + channel sidebar (240px): two static columns on md+; below md
         they form one slide-out drawer (§7.4). The wrapper translates off-canvas when
         closed — the root's overflow-hidden keeps it from adding scroll. -->
    <div
      class="fixed inset-y-0 left-0 z-40 flex transition-transform duration-200 md:static md:z-auto md:transition-none md:translate-x-0"
      :class="navOpen ? 'translate-x-0' : '-translate-x-full'"
    >
      <nav
        class="discord-rail-scroll flex w-[72px] shrink-0 flex-col items-center gap-2 overflow-y-auto bg-rail py-3"
        aria-label="Servers"
      >
        <slot name="rail" />
      </nav>

      <aside class="flex w-[240px] shrink-0 flex-col bg-sidebar">
        <header
          class="flex h-12 items-center border-b border-black/20 px-4 font-medium text-header shadow-[0_1px_0_rgba(0,0,0,0.2)]"
        >
          <slot name="sidebar-header">Select a server</slot>
        </header>
        <div class="discord-scroll flex-1 overflow-y-auto p-2 text-muted">
          <slot name="channels" />
        </div>
        <!-- Voice connection panel (Bible §6.3 — above the user panel). GuildView fills this
             while a voice session is active; an unfilled slot renders nothing. -->
        <slot name="voice-panel" />
        <!-- User panel (52px) -->
        <div class="flex h-[52px] items-center gap-2 bg-rail px-2">
          <slot name="user-panel">
            <span class="text-sm text-muted">Not signed in</span>
          </slot>
        </div>
      </aside>
    </div>

    <!-- Main content -->
    <main class="flex min-w-0 flex-1 flex-col bg-main">
      <slot />
    </main>

    <!-- Member list (240px): static column on lg+; below lg a slide-in drawer (§7.4:
         "< 1024 px: member list hidden (toggle in header)" — the toggle lives in the
         mobile top bar GuildView renders in the main pane). -->
    <div
      class="fixed inset-y-0 right-0 z-40 transition-transform duration-200 lg:static lg:z-auto lg:transition-none lg:translate-x-0"
      :class="membersOpen ? 'translate-x-0' : 'translate-x-full'"
    >
      <aside
        class="discord-scroll h-full w-[280px] max-w-[85vw] overflow-y-auto bg-sidebar p-4 text-muted lg:w-[240px]"
        :aria-label="asideLabel"
      >
        <slot name="members" />
      </aside>
    </div>

    <!-- Mobile scrim: tap closes any open drawer. Hidden at lg+ where both are static. -->
    <div
      v-if="navOpen || membersOpen"
      class="fixed inset-0 z-30 bg-black/50 lg:hidden"
      aria-hidden="true"
      @click="closeDrawers"
    />
  </div>
</template>
