<script setup lang="ts">
// Phase 0 shell — empty 4-column Discord-like layout (bible §7.1).
// Phase 1 fills the guild rail + channel sidebar from the gateway `ready` payload.
// Surface colors come from the design tokens in assets/main.css (bg-rail, bg-sidebar,
// bg-main, text-muted, ...) — architecture follows design-references/party-voice-plaza.
// Kept presentational (slots only) so its spec mounts without Pinia; GuildView feeds it.
</script>

<template>
  <div class="flex h-full overflow-hidden">
    <!-- Guild rail (72px) -->
    <nav
      class="discord-rail-scroll flex w-[72px] shrink-0 flex-col items-center gap-2 overflow-y-auto bg-rail py-3"
      aria-label="Servers"
    >
      <slot name="rail" />
    </nav>

    <!-- Channel sidebar (240px) -->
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

    <!-- Main content -->
    <main class="flex min-w-0 flex-1 flex-col bg-main">
      <slot />
    </main>

    <!-- Member list (240px) -->
    <aside
      class="discord-scroll w-[240px] shrink-0 overflow-y-auto bg-sidebar p-4 text-muted"
      aria-label="Members"
    >
      <slot name="members" />
    </aside>
  </div>
</template>
