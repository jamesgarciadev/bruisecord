<script setup lang="ts">
import { ref } from 'vue'

import { api, type MemberDto } from '@/lib/api'

const props = defineProps<{ member: MemberDto }>()
const emit = defineEmits<{ close: [] }>()

const reason = ref('')
const error = ref('')
const busy = ref(false)
const name = props.member.nickname || props.member.displayName || props.member.username

async function kick(): Promise<void> {
  busy.value = true
  error.value = ''
  try {
    await api.kickMember(props.member.guildId, props.member.userId, reason.value.trim())
    emit('close')
  } catch (e) {
    error.value = e instanceof Error ? e.message : "That didn't work. Please try again."
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" @click.self="emit('close')" @keydown.esc="emit('close')">
      <form
        role="dialog"
        aria-modal="true"
        :aria-label="`Kick ${name}`"
        class="w-full max-w-sm rounded-lg bg-floating p-6 shadow-xl"
        @submit.prevent="kick"
      >
        <h2 class="text-lg font-semibold text-header">Kick {{ name }}?</h2>
        <p class="mt-2 text-sm text-muted">
          They leave the server and any call in it, and their own invites stop working. This isn't a ban: they can come
          back with someone else's invite.
        </p>
        <label class="mt-3 block text-xs text-muted">
          Reason (optional, shown in the moderation log)
          <input
            v-model="reason"
            type="text"
            maxlength="512"
            class="mt-1 w-full rounded bg-composer px-3 py-2 text-sm text-body focus:outline-none focus:ring-2 focus:ring-brand"
          />
        </label>
        <p v-if="error" class="mt-2 text-sm text-danger">{{ error }}</p>
        <div class="mt-4 flex justify-end gap-2">
          <button type="button" class="rounded px-3 py-1.5 text-sm text-muted hover:text-body" @click="emit('close')">Cancel</button>
          <button
            type="submit"
            :disabled="busy"
            class="rounded bg-danger px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            Kick
          </button>
        </div>
      </form>
    </div>
  </Teleport>
</template>
