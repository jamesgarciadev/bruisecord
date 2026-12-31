<script setup lang="ts">
import type { Part } from '@/lib/messageText'

defineProps<{ parts: Part[] }>()
</script>

<template>
  <template v-for="(p, i) in parts" :key="i">
    <template v-if="p.kind === 'text'">{{ p.text }}</template>
    <a
      v-else-if="p.kind === 'link'"
      :href="p.href"
      target="_blank"
      rel="noopener noreferrer"
      class="text-link hover:underline"
    >{{ p.text }}</a>
    <code v-else-if="p.kind === 'code'" class="rounded bg-rail px-1 py-0.5 text-[0.85em]">{{ p.text }}</code>
    <code v-else-if="p.kind === 'block'" class="my-1 block rounded bg-rail p-2 text-[0.85em]">{{ p.text }}</code>
    <strong v-else-if="p.kind === 'bold'"><MessageText :parts="p.parts" /></strong>
    <em v-else-if="p.kind === 'italic'"><MessageText :parts="p.parts" /></em>
  </template>
</template>
