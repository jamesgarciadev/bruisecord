<script setup lang="ts">
// Above the messages of a conversation: its call, with Leave call if you are in it, or who is in it if you aren't.
import { computed } from 'vue'
import { PhoneOff, Volume2 } from 'lucide-vue-next'

import CallMessages from '@/components/voice/CallMessages.vue'
import VoiceRoster from '@/components/voice/VoiceRoster.vue'
import type { PersonDto } from '@/lib/api'
import { personName } from '@/lib/conversations'
import { callStatus } from '@/lib/labels'
import { useVoiceStore } from '@/stores/voice'

/** `people`: the others in the call, as the server reports them. */
const props = defineProps<{ conversationId: string; people: PersonDto[] }>()
const voice = useVoiceStore()

const mine = computed(() => voice.channelId === props.conversationId)
/** Only how long nobody came: not whether someone is busy or on Do Not Disturb, and not that it rings, because it may not. */
const state = computed(() => {
  if (voice.status !== 'connected') return callStatus(voice).text
  if (voice.unanswered && voice.declined) return voice.declined
  if (voice.unanswered === 'waiting') return 'Waiting for an answer…'
  return voice.unanswered === 'long' ? 'No answer yet.' : 'You are in the call.'
})
</script>

<template>
  <section v-if="mine || people.length" data-call class="shrink-0 border-b border-black/20 bg-sidebar px-4 py-2" aria-label="Call">
    <template v-if="mine">
      <div class="flex items-center gap-3">
        <p data-call-state role="status" class="min-w-0 flex-1 text-sm text-body">{{ state }}</p>
        <button
          type="button"
          class="inline-flex shrink-0 items-center gap-2 rounded bg-danger px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
          @click="voice.leave()"
        >
          <PhoneOff :size="16" /> Leave call
        </button>
      </div>
      <CallMessages />
      <!-- Scrolls by itself, so that the messages below stay in view. -->
      <div class="discord-scroll mt-2 max-h-[30vh] overflow-y-auto p-0.5">
        <VoiceRoster no-lock-in :participants="voice.participants" />
      </div>
    </template>
    <p v-else class="flex items-center gap-2 text-sm text-body">
      <Volume2 :size="16" class="shrink-0 text-status-online" aria-hidden="true" />
      <span class="min-w-0 [overflow-wrap:anywhere]">In the call: {{ people.map(personName).join(', ') }}</span>
    </p>
  </section>
</template>
