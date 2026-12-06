<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Check, ChevronDown, ChevronRight, Settings } from 'lucide-vue-next'
import { useAudioStore } from '@/stores/audio'
import { useMicPreview } from '@/composables/useMicPreview'

// Discord-style quick device menu — what the user-panel chevrons open.
// Input:  Input Device / Input Profile / Input Volume / Input Level / Voice Settings
// Output: Output Device / Output Volume / Voice Settings
// Every control writes the SAME audio store the Settings → Voice & Video pane
// writes, and the voice store's watchers apply changes live (inputDeviceId ->
// mic pipeline rebuild, outputDeviceId -> setSinkId on every attached element).
//
// DECISION-NEEDED: "Input Profile" here is browser noise suppression (the
// standard getUserMedia / livekit-client capture constraint, on by default).
// Discord's "Voice Isolation" is an ML feature; livekit-client exposes an
// experimental `voiceIsolation` capture option (w3c mediacapture-extensions)
// but browser support is limited — revisit when it is widespread.

const props = defineProps<{ kind: 'input' | 'output'; open: boolean }>()
const emit = defineEmits<{
  (e: 'toggle'): void
  (e: 'close'): void
  (e: 'open-settings'): void
}>()

const audio = useAudioStore()
const { levelPct, liveRms, deadZeros, startPreview, stopPreview } = useMicPreview()

interface Dev {
  deviceId: string
  label: string
}

const devices = ref<Dev[]>([])
const labelsKnown = ref(false)
const expanded = ref<'devices' | 'profile' | null>(null)
const sinkOk = audio.sinkIdSupported()

function toDevs(list: MediaDeviceInfo[]): Dev[] {
  return list.map((d) => ({
    deviceId: d.deviceId,
    label: d.label || '(no label — grant microphone access to see names)',
  }))
}

async function refresh(): Promise<void> {
  try {
    const list = props.kind === 'input' ? await audio.listInputDevices() : await audio.listOutputDevices()
    devices.value = toDevs(list)
    // Labels only exist after a mic permission grant; output labels are often
    // available without one.
    labelsKnown.value = props.kind === 'output' || list.some((d) => d.label)
  } catch {
    devices.value = []
    labelsKnown.value = false
  }
}

/** One-shot permission grant so device labels appear (same trick as the settings pane). */
async function grantAndList(): Promise<void> {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    s.getTracks().forEach((t) => t.stop()) // permission is sticky; release the device
    await refresh()
  } catch {
    /* user denied — list stays unlabeled */
  }
}

const currentDeviceLabel = computed(() => {
  const id = props.kind === 'input' ? audio.inputDeviceId : audio.outputDeviceId
  if (!id) return 'Default'
  return devices.value.find((d) => d.deviceId === id)?.label ?? 'Default'
})

// "Input Profile" = browser noise suppression. On = standard processing (the
// livekit-client + Chrome default, so this matches out-of-the-box behavior);
// off = raw capture. Applies at capture time; toggling mid-call rebuilds the
// mic pipeline (brief gap), same as an input-device change.
const profileOn = computed(() => audio.noiseSuppression)
const profileLabel = computed(() =>
  profileOn.value ? 'Standard — noise suppression' : 'Raw — no processing',
)

function pickDevice(id: string): void {
  if (props.kind === 'input') audio.setInputDevice(id)
  else audio.setOutputDevice(id)
  expanded.value = null
}

function pickProfile(on: boolean): void {
  audio.setNoiseSuppression(on)
  expanded.value = null
}

const volumePct = computed(() =>
  props.kind === 'input' ? Math.round(audio.inputGain * 100) : Math.round(audio.masterVolume * 100),
)
const volumeMax = computed(() => (props.kind === 'input' ? 200 : 100))

function setVolume(e: Event): void {
  const v = Number((e.target as HTMLInputElement).value) / 100
  if (props.kind === 'input') audio.setInputGain(v)
  else audio.setMasterVolume(v)
}

function openMenu(): void {
  void refresh()
  if (props.kind === 'input') void startPreview()
}

function close(): void {
  if (props.kind === 'input') stopPreview()
  expanded.value = null
}

watch(
  () => props.open,
  (now) => {
    if (now) openMenu()
    else close()
  },
)

// Outside click / Escape closes — the parent owns the single-open state.
function onDocPointer(e: MouseEvent): void {
  if (!(e.target as Element).closest?.('.voice-device-menu')) emit('close')
}
function onKey(e: KeyboardEvent): void {
  if (e.key === 'Escape') emit('close')
}
onMounted(() => {
  document.addEventListener('mousedown', onDocPointer)
  document.addEventListener('keydown', onKey)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocPointer)
  document.removeEventListener('keydown', onKey)
  if (props.kind === 'input') stopPreview()
})
</script>

<template>
  <span class="voice-device-menu relative -ml-1.5 inline-flex">
    <button
      class="rounded p-0.5 text-muted transition-colors hover:bg-hover hover:text-body"
      :title="kind === 'input' ? 'Input settings' : 'Output settings'"
      :aria-expanded="open"
      aria-haspopup="menu"
      @click="emit('toggle')"
    >
      <ChevronDown :size="12" />
    </button>

    <div
      v-if="open"
      class="absolute bottom-full left-0 z-50 mb-2 w-64 rounded-lg border border-black/30 bg-floating py-2 shadow-xl"
      role="menu"
    >
      <!-- Current device row -->
      <button
        class="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-hover"
        role="menuitem"
        @click="expanded = expanded === 'devices' ? null : 'devices'"
      >
        <span class="min-w-0">
          <span class="block text-[11px] font-semibold uppercase tracking-wide text-muted">
            {{ kind === 'input' ? 'Input Device' : 'Output Device' }}
          </span>
          <span class="block truncate text-sm text-body">{{ currentDeviceLabel }}</span>
        </span>
        <ChevronDown v-if="expanded === 'devices'" :size="14" class="shrink-0 text-muted" />
        <ChevronRight v-else :size="14" class="shrink-0 text-muted" />
      </button>

      <!-- Device list -->
      <div v-if="expanded === 'devices'" class="max-h-48 overflow-y-auto py-1">
        <button
          class="flex w-full items-center justify-between gap-2 px-3 py-1 text-left text-sm text-body transition-colors hover:bg-hover"
          role="menuitemradio"
          :aria-checked="
            (kind === 'input' ? audio.inputDeviceId : audio.outputDeviceId) === ''
          "
          @click="pickDevice('')"
        >
          Default
          <Check
            v-if="(kind === 'input' ? audio.inputDeviceId : audio.outputDeviceId) === ''"
            :size="14"
            class="text-status-online"
          />
        </button>
        <button
          v-for="d in devices"
          :key="d.deviceId"
          class="flex w-full items-center justify-between gap-2 px-3 py-1 text-left text-sm text-body transition-colors hover:bg-hover"
          role="menuitemradio"
          :aria-checked="
            (kind === 'input' ? audio.inputDeviceId : audio.outputDeviceId) === d.deviceId
          "
          :disabled="kind === 'output' && !sinkOk"
          @click="pickDevice(d.deviceId)"
        >
          <span class="truncate">{{ d.label }}</span>
          <Check
            v-if="(kind === 'input' ? audio.inputDeviceId : audio.outputDeviceId) === d.deviceId"
            :size="14"
            class="shrink-0 text-status-online"
          />
        </button>
        <button
          v-if="kind === 'input' && !labelsKnown"
          class="w-full px-3 py-1 text-left text-xs text-muted underline transition-colors hover:text-body"
          @click="grantAndList()"
        >
          Grant microphone access to see device names
        </button>
        <p v-if="kind === 'output' && !sinkOk" class="px-3 py-1 text-xs text-muted">
          This browser can't choose an output device — playback stays on the system default.
        </p>
      </div>

      <!-- Input profile (input only) -->
      <template v-if="kind === 'input'">
        <div class="my-1 border-t border-black/20" />
        <button
          class="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left transition-colors hover:bg-hover"
          role="menuitem"
          @click="expanded = expanded === 'profile' ? null : 'profile'"
        >
          <span class="min-w-0">
            <span class="block text-[11px] font-semibold uppercase tracking-wide text-muted">
              Input Profile
            </span>
            <span class="block truncate text-sm text-body">{{ profileLabel }}</span>
          </span>
          <ChevronDown v-if="expanded === 'profile'" :size="14" class="shrink-0 text-muted" />
          <ChevronRight v-else :size="14" class="shrink-0 text-muted" />
        </button>
        <div v-if="expanded === 'profile'" class="py-1">
          <button
            class="flex w-full items-center justify-between gap-2 px-3 py-1 text-left text-sm text-body transition-colors hover:bg-hover"
            role="menuitemradio"
            :aria-checked="profileOn"
            @click="pickProfile(true)"
          >
            Standard — noise suppression
            <Check v-if="profileOn" :size="14" class="shrink-0 text-status-online" />
          </button>
          <button
            class="flex w-full items-center justify-between gap-2 px-3 py-1 text-left text-sm text-body transition-colors hover:bg-hover"
            role="menuitemradio"
            :aria-checked="!profileOn"
            @click="pickProfile(false)"
          >
            Raw — no processing
            <Check v-if="!profileOn" :size="14" class="shrink-0 text-status-online" />
          </button>
        </div>
      </template>

      <!-- Volume -->
      <div class="my-1 border-t border-black/20" />
      <div class="px-3 py-1.5">
        <div class="flex items-center justify-between">
          <span class="text-[11px] font-semibold uppercase tracking-wide text-muted">
            {{ kind === 'input' ? 'Input Volume' : 'Output Volume' }}
          </span>
          <span class="text-[11px] text-muted">{{ volumePct }}%</span>
        </div>
        <input
          type="range"
          class="mt-1.5 w-full accent-brand"
          min="0"
          :max="volumeMax"
          step="5"
          :value="volumePct"
          aria-label="Volume"
          @input="setVolume"
        />
      </div>

      <!-- Input level meter (input only) — shared composable with the settings pane -->
      <div v-if="kind === 'input'" class="px-3 py-1.5">
        <div class="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted">Input Level</div>
        <div class="flex items-center gap-2">
          <div class="flex h-2 flex-1 items-center gap-[2px]">
            <span
              v-for="i in 12"
              :key="i"
              class="h-full flex-1 rounded-[1px] transition-colors"
              :class="i * 8 <= levelPct ? (i >= 10 ? 'bg-danger' : 'bg-status-online') : 'bg-composer'"
            />
          </div>
          <span class="w-8 text-right text-[10px] text-muted">{{ liveRms.toFixed(2) }}</span>
        </div>
        <p v-if="deadZeros" class="mt-1 text-[10px] text-muted">
          No signal — check the device or its system level.
        </p>
      </div>

      <!-- Voice settings -->
      <div class="my-1 border-t border-black/20" />
      <button
        class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm text-body transition-colors hover:bg-hover"
        role="menuitem"
        @click="emit('open-settings')"
      >
        <Settings :size="14" class="text-muted" />
        Voice Settings
      </button>
    </div>
  </span>
</template>