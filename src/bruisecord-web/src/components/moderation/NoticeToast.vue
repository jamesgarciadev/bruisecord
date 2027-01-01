<script setup lang="ts">
import { X } from 'lucide-vue-next'

import { useNoticesStore } from '@/stores/notices'

const notices = useNoticesStore()
</script>

<template>
  <!-- The status region is always there: screen readers only announce changes inside an existing one. -->
  <div role="status" class="pointer-events-none fixed inset-x-0 top-4 z-[80] flex justify-center px-4">
    <div
      v-if="notices.text"
      class="pointer-events-auto flex max-w-md items-center gap-3 rounded-lg bg-floating px-4 py-2.5 text-sm text-body shadow-xl"
    >
      <span>{{ notices.text }}</span>
      <button
        v-if="notices.action"
        type="button"
        class="shrink-0 rounded bg-brand px-3 py-1.5 font-medium text-white hover:opacity-90"
        @click="notices.act()"
      >
        {{ notices.action.label }}
      </button>
      <button class="shrink-0 rounded p-0.5 text-muted hover:text-body" aria-label="Dismiss" @click="notices.clear()">
        <X :size="15" />
      </button>
    </div>
  </div>
</template>
