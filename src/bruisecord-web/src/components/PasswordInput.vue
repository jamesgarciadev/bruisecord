<script setup lang="ts">
// A password box with an eye that shows what was typed. Starts hidden every time. Attributes go to the input.
import { ref } from 'vue'
import { Eye, EyeOff } from 'lucide-vue-next'

defineOptions({ inheritAttrs: false })
const password = defineModel<string>({ required: true })
const shown = ref(false)
</script>

<template>
  <span class="relative block">
    <input
      v-bind="$attrs"
      v-model="password"
      :type="shown ? 'text' : 'password'"
      autocapitalize="off"
      spellcheck="false"
      class="pr-10 [&::-ms-reveal]:hidden"
    />
    <!-- mousedown: the cursor stays in the box -->
    <button
      type="button"
      class="absolute inset-y-0 right-0 flex items-center px-3 text-muted hover:text-body focus-visible:text-body"
      :aria-label="shown ? 'Hide password' : 'Show password'"
      :title="shown ? 'Hide password' : 'Show password'"
      @mousedown.prevent
      @click="shown = !shown"
    >
      <EyeOff v-if="shown" :size="18" />
      <Eye v-else :size="18" />
    </button>
  </span>
</template>
