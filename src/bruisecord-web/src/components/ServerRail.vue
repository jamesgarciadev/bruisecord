<script setup lang="ts">
// The column of circles on every page: home, your servers, and + for another one.
import { computed, ref } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import { Plus } from 'lucide-vue-next'

import AddServerDialog from '@/components/AddServerDialog.vue'
import { initials } from '@/lib/participants'
import { useGuildsStore } from '@/stores/guilds'

const guilds = useGuildsStore()
const route = useRoute()
const router = useRouter()
const here = computed(() => (route.name === 'guild' ? route.params.guildId : null))
const adding = ref(false)

function open(id: string): void {
  if (id !== here.value) void router.push({ name: 'guild', params: { guildId: id } })
}

const circle = 'flex h-12 w-12 shrink-0 items-center justify-center font-semibold transition-all duration-200 hover:rounded-2xl'
const look = (selected: boolean): string =>
  selected ? 'rounded-2xl bg-brand text-header' : 'rounded-full bg-composer text-body hover:bg-brand hover:text-header'
</script>

<template>
  <RouterLink to="/" :class="[circle, look(!here)]" title="Home">M</RouterLink>
  <div class="h-px w-8 shrink-0 bg-black/30" />
  <button v-for="g in guilds.guilds" :key="g.id" type="button" :class="[circle, look(g.id === here)]" :title="g.name" @click="open(g.id)">
    {{ initials(g.name) }}
  </button>
  <button
    type="button"
    :class="[circle, 'rounded-full bg-composer text-status-online hover:bg-status-online hover:text-white']"
    title="Add a server"
    aria-label="Add a server"
    @click="adding = true"
  >
    <Plus :size="22" />
  </button>
  <AddServerDialog v-if="adding" @close="adding = false" />
</template>
