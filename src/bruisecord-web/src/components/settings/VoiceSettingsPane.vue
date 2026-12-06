<script setup lang="ts">
// Voice & Video settings pane (PR-2). Ported from
// reference/legacy-voice/web/components/AudioSettingsPanel.vue — same controls and
// same live-apply semantics (the voice store watches the audio store: an input
// device change rebuilds the mic pipeline; gain/output/volume changes apply live)
// — restyled to match User Settings and switched from the legacy reactive()
// singleton to the Pinia audio store. The legacy /mic-test route does not exist
// in bruisecord-web, so its dead-zeros hint points at switching devices instead.
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useAudioStore } from '@/stores/audio'

interface Dev {
  deviceId: string
  label: string
}

const audio = useAudioStore()

const inputs = ref<Dev[]>([])
const outputs = ref<Dev[]>([])
const hasLabels = ref(false)
const secure = ref(true)
const note = ref('')
const sinkOk = ref(audio.sinkIdSupported())

// ---------- input preview (captures the SELECTED device through the SAME gain chain we publish) ----------
const previewing = ref(false)
const levelPct = ref(0)
const liveRms = ref(0)
const deadZeros = ref(false)

let pvStream: MediaStream | null = null
let pvCtx: AudioContext | null = null
let pvTimer: number | null = null
let pvRaf: number | null = null

function toDevs(list: MediaDeviceInfo[]): Dev[] {
  return list.map((d) => ({ deviceId: d.deviceId, label: d.label || '(no label — grant microphone access to see names)' }))
}

async function refreshDevices(): Promise<void> {
  try {
    inputs.value = toDevs(await audio.listInputDevices())
    outputs.value = toDevs(await audio.listOutputDevices())
    hasLabels.value = inputs.value.some((d) => !d.label.startsWith('(no label'))
  } catch (e) {
    note.value = `Could not enumerate devices: ${String(e)}`
  }
}

async function grantAndList(): Promise<void> {
  note.value = ''
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    s.getTracks().forEach((t) => t.stop()) // permission is sticky; release the device
    await refreshDevices()
  } catch (e) {
    note.value = `Mic access failed: ${e instanceof DOMException ? `${e.name}: ${e.message}` : String(e)}`
  }
}

function stopPreview(): void {
  if (pvTimer !== null) window.clearTimeout(pvTimer)
  pvTimer = null
  if (pvRaf !== null) cancelAnimationFrame(pvRaf)
  pvRaf = null
  pvStream?.getTracks().forEach((t) => t.stop())
  pvStream = null
  void pvCtx?.close().catch(() => undefined)
  pvCtx = null
  previewing.value = false
  levelPct.value = 0
  liveRms.value = 0
  deadZeros.value = false
}

async function startPreview(): Promise<void> {
  if (previewing.value) return
  stopPreview()
  try {
    const constraints: MediaTrackConstraints = {}
    if (audio.inputDeviceId) constraints.deviceId = { exact: audio.inputDeviceId }
    pvStream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) throw new Error('AudioContext unsupported')
    pvCtx = new Ctx()
    await pvCtx.resume().catch(() => undefined)
    // Same chain as the publish path: source -> GainNode(settings gain) -> analyser.
    const src = pvCtx.createMediaStreamSource(pvStream)
    const g = pvCtx.createGain()
    g.gain.value = audio.inputGain
    const an = pvCtx.createAnalyser()
    an.fftSize = 2048
    src.connect(g)
    g.connect(an)
    const buf = new Float32Array(an.fftSize)

    let allZeroMs = 0
    let lastT = performance.now()
    const tick = (): void => {
      if (!an || !pvCtx) return
      an.getFloatTimeDomainData(buf)
      let s = 0
      let p = 0
      for (const sample of buf) {
        const v = Math.abs(sample)
        if (v > 0) allZeroMs = 0
        s += sample * sample
        if (v > p) p = v
      }
      const now = performance.now()
      if (allZeroMs === 0 && p === 0) allZeroMs = now - lastT // start counting exact-zero time
      else if (p === 0) allZeroMs += now - lastT
      lastT = now
      deadZeros.value = allZeroMs > 1500
      const rms = Math.sqrt(s / buf.length)
      liveRms.value = rms
      levelPct.value = Math.min(100, p * 250)
      pvRaf = requestAnimationFrame(tick)
    }
    tick()
    previewing.value = true
    // keep the gain node in sync while preview runs (slider changes mid-preview)
    pvTimer = window.setInterval(() => {
      if (g && Math.abs(g.gain.value - audio.inputGain) > 0.001) g.gain.value = audio.inputGain
    }, 250)
  } catch (e) {
    note.value = `Preview failed: ${e instanceof DOMException ? `${e.name}: ${e.message}` : String(e)} — is the device still connected?`
    stopPreview()
  }
}

function togglePreview(): void {
  if (previewing.value) stopPreview()
  else void startPreview()
}

// Restart preview when the selected input device changes mid-preview.
watch(
  () => audio.inputDeviceId,
  () => {
    if (previewing.value) {
      stopPreview()
      void startPreview()
    }
  },
)

// ---------- output test tone ----------
const tonePlaying = ref(false)
async function playTestTone(): Promise<void> {
  if (tonePlaying.value) return
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) throw new Error('AudioContext unsupported')
    const ctx = new Ctx()
    await ctx.resume().catch(() => undefined)
    if (audio.outputDeviceId && 'setSinkId' in ctx) {
      await (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(audio.outputDeviceId).catch(() => undefined)
    }
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = 440
    const g = ctx.createGain()
    g.gain.value = Math.max(0.05, audio.masterVolume * 0.6) // audible even at low master
    osc.connect(g)
    g.connect(ctx.destination)
    tonePlaying.value = true
    osc.start()
    await new Promise((r) => setTimeout(r, 1200))
    osc.stop()
    await ctx.close().catch(() => undefined)
  } catch (e) {
    note.value = `Test tone failed: ${String(e)}`
  } finally {
    tonePlaying.value = false
  }
}

onMounted(() => {
  secure.value = window.isSecureContext
  void refreshDevices()
})

onBeforeUnmount(() => stopPreview())

// ---------- shared classes ----------
const card = 'rounded-lg border border-white/5 bg-black/20 p-4'
const fieldLabel = 'mb-1.5 block text-sm font-medium text-body'
const hint = 'mt-2 text-xs leading-relaxed text-muted'
const selectCls =
  'w-full rounded bg-black/25 px-2 py-1.5 text-sm text-body focus:outline-none focus:ring-1 focus:ring-brand disabled:cursor-not-allowed disabled:opacity-50'
const rangeCls = 'w-full accent-brand'
const btn =
  'rounded bg-brand px-4 py-1.5 text-sm font-medium text-white transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50'
const btnGhost =
  'rounded bg-composer px-4 py-1.5 text-sm font-medium text-body transition-opacity hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-50'
</script>

<template>
  <div class="space-y-5">
    <p v-if="!secure" class="rounded-lg border border-status-idle/40 bg-status-idle/10 px-4 py-3 text-sm text-body">
      This page needs a secure context (https or localhost) for microphone access.
    </p>

    <!-- ============ INPUT ============ -->
    <section :class="card">
      <h2 class="mb-3 text-base font-semibold text-header">Input (microphone)</h2>
      <button v-if="!hasLabels && inputs.length > 0" :class="btn" @click="grantAndList">
        Grant microphone access &amp; list devices
      </button>

      <label class="mt-3 block">
        <span :class="fieldLabel">Device</span>
        <select
          :class="selectCls"
          :value="audio.inputDeviceId"
          @change="audio.inputDeviceId = ($event.target as HTMLSelectElement).value"
        >
          <option value="">Default (browser's choice)</option>
          <option v-for="d in inputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}</option>
        </select>
      </label>

      <label class="mt-4 block">
        <span :class="fieldLabel">Input gain — {{ Math.round(audio.inputGain * 100) }}%</span>
        <input
          :class="rangeCls"
          type="range"
          min="0"
          max="200"
          step="5"
          :value="Math.round(audio.inputGain * 100)"
          @input="audio.inputGain = Number(($event.target as HTMLInputElement).value) / 100"
        />
      </label>
      <p :class="hint">
        100% is passthrough. Above/below routes your mic through a gain stage before it reaches the room —
        the mute button keeps working either way. Browser auto-gain-control also runs on top of this.
      </p>

      <div class="mt-3 flex flex-wrap items-center gap-3">
        <button :class="previewing ? btnGhost : btn" @click="togglePreview">
          {{ previewing ? 'Stop preview' : 'Preview input (talk while it runs)' }}
        </button>
        <span v-if="previewing" class="font-mono text-xs text-muted">
          rms {{ liveRms.toFixed(4) }}<span v-if="deadZeros" class="text-status-idle"> — dead zeros: this device is silent, try another input device</span>
        </span>
      </div>
      <div v-if="previewing" class="mt-2.5 h-2.5 overflow-hidden rounded bg-black/40">
        <div
          class="h-full bg-gradient-to-r from-status-online via-status-idle to-danger transition-[width] duration-75"
          :style="{ width: levelPct + '%' }"
        ></div>
      </div>
    </section>

    <!-- ============ OUTPUT ============ -->
    <section :class="card">
      <h2 class="mb-3 text-base font-semibold text-header">Output (speakers / headphones)</h2>
      <p v-if="!sinkOk" class="mb-3 text-xs text-status-idle">
        This browser can't route playback to a chosen device (setSinkId unsupported) — output follows the system default.
        Chrome/Edge support per-device routing.
      </p>

      <label class="block">
        <span :class="fieldLabel">Device</span>
        <select
          :class="selectCls"
          :disabled="!sinkOk"
          :value="audio.outputDeviceId"
          @change="audio.outputDeviceId = ($event.target as HTMLSelectElement).value"
        >
          <option value="">Default (system output)</option>
          <option v-for="d in outputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}</option>
        </select>
      </label>

      <label class="mt-4 block">
        <span :class="fieldLabel">Main volume — {{ Math.round(audio.masterVolume * 100) }}%</span>
        <input
          :class="rangeCls"
          type="range"
          min="0"
          max="100"
          step="5"
          :value="Math.round(audio.masterVolume * 100)"
          @input="audio.masterVolume = Number(($event.target as HTMLInputElement).value) / 100"
        />
      </label>
      <p :class="hint">
        Main volume scales every participant's playback. Per-participant sliders live in the voice channel,
        next to each name. The test tone below plays at a minimum level even when Main volume is 0 —
        so an audible tone does NOT prove remote voices will be heard.
      </p>

      <div class="mt-3">
        <button :class="btn" :disabled="tonePlaying" @click="playTestTone">
          {{ tonePlaying ? 'Playing…' : 'Play test tone (1s)' }}
        </button>
      </div>
    </section>

    <!-- ============ SOUNDS ============ -->
    <section :class="card">
      <h2 class="mb-3 text-base font-semibold text-header">Sounds</h2>
      <label class="flex cursor-pointer items-center gap-2 text-sm text-body">
        <input
          type="checkbox"
          class="h-4 w-4 accent-brand"
          :checked="audio.connectionSounds"
          @change="audio.setConnectionSounds(($event.target as HTMLInputElement).checked)"
        />
        Interface sounds — hear tones when joining or leaving voice, and when muting or deafening
      </label>

      <label class="mt-4 block">
        <span :class="fieldLabel">Interface volume — {{ Math.round(audio.soundsVolume * 100) }}%</span>
        <input
          :class="rangeCls"
          type="range"
          min="0"
          max="100"
          step="5"
          :disabled="!audio.connectionSounds"
          :value="Math.round(audio.soundsVolume * 100)"
          @input="audio.soundsVolume = Number(($event.target as HTMLInputElement).value) / 100"
        />
      </label>

      <p :class="hint">
        Interface sounds are their own track — this volume is independent of Main volume under Output,
        so muting or quieting voice never mutes alerts, and vice versa. Bruisecord's cues are
        synthesized, no sound files. If the browser blocks audio until you interact with the page, a
        chime may stay silent until then.
      </p>
    </section>

    <p v-if="note" class="text-sm text-danger">{{ note }}</p>
    <p class="text-xs text-muted">
      Settings save automatically and apply live while you're in a voice channel. Camera and screen share
      arrive in a later phase.
    </p>
  </div>
</template>