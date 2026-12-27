<script setup lang="ts">
import { watch } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'

import InviteDialog from '@/components/invite/InviteDialog.vue'
import NoticeToast from '@/components/moderation/NoticeToast.vue'
import { useInviteStore } from '@/stores/invite'

const route = useRoute()
const router = useRouter()
const invite = useInviteStore()

// The router guard forwards signed-in invite visits here as /?invite=CODE.
// Pop the dialog over the interface, then strip the query param so a refresh
// or a cancel doesn't re-trigger it.
watch(
  () => route.query.invite,
  (c) => {
    if (typeof c === 'string' && c) {
      invite.open(c)
      void router.replace({ query: { ...route.query, invite: undefined } })
    }
  },
  { immediate: true },
)
</script>

<template>
  <RouterView />
  <InviteDialog />
  <NoticeToast />
</template>
