import { watch } from 'vue'
import type { Router } from 'vue-router'

import { useAuthStore } from '@/stores/auth'
import { useConversationsStore } from '@/stores/conversations'
import { useFriendsStore } from '@/stores/friends'
import { useGuildsStore } from '@/stores/guilds'
import { useMessagesStore } from '@/stores/messages'
import { useRingsStore } from '@/stores/rings'
import { useVoiceStore } from '@/stores/voice'

/** A call and the live connection last as long as the login, whichever page is open. This ends them. */
export function watchSession(router: Router): void {
  const auth = useAuthStore()
  const conversations = useConversationsStore()
  const friends = useFriendsStore()
  const guilds = useGuildsStore()
  const messages = useMessagesStore()
  const rings = useRingsStore()
  const voice = useVoiceStore()

  // Signed out, by us or by the server. Sync: the leave is still reported over the connection that is about to close.
  watch(
    () => auth.user?.id,
    () => {
      voice.leave()
      guilds.stop()
      friends.clear()
      messages.clear()
      conversations.clear()
      rings.forget()
    },
    { flush: 'sync' },
  )

  // The channel was deleted, its server is gone, or we were removed from the server or the conversation: don't stay in a room we can
  // no longer see.
  watch(
    () => {
      const id = voice.channelId
      return id !== null && !guilds.channels.some((c) => c.id === id) && !conversations.find(id)
    },
    (gone) => {
      if (gone) voice.leave()
    },
  )

  // Only pages for signed-in people have the call controls. A call never runs without a way to end it.
  router.afterEach((to, _, failure) => {
    if (!failure && !to.meta.requiresAuth) voice.leave()
  })
}
