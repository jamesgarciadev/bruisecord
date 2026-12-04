<script setup lang="ts">
// Shared audio settings panel — used on the standalone /settings page AND inside a room,
// where changes apply live (input device change rebuilds the mic pipeline; output/volume
// changes re-route attached playback elements). All state lives in lib/audioSettings.ts.
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  audioSettings,
  listInputDevices,
  listOutputDevices,
  sinkIdSupported,
} from '@/lib/audioSettings'

interface Dev {
  deviceId: string
  label: string
}

const inputs = ref<Dev[]>([])
const outputs = ref<Dev[]>([])
const hasLabels = ref(false)
const secure = ref(true)
const note = ref('')
const sinkOk = ref(sinkIdSupported())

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
  return list.map((d) => ({ deviceId: d.deviceId, label: d.label || '(no label — permission not granted yet)' }))
}

async function refreshDevices(): Promise<void> {
  try {
    inputs.value = toDevs(await listInputDevices())
    outputs.value = toDevs(await listOutputDevices())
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
    if (audioSettings.inputDeviceId) constraints.deviceId = { exact: audioSettings.inputDeviceId }
    pvStream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) throw new Error('AudioContext unsupported')
    pvCtx = new Ctx()
    await pvCtx.resume().catch(() => undefined)
    // Same chain as the publish path: source -> GainNode(settings gain) -> analyser.
    const src = pvCtx.createMediaStreamSource(pvStream)
    const g = pvCtx.createGain()
    g.gain.value = audioSettings.inputGain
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
      if (g && Math.abs(g.gain.value - audioSettings.inputGain) > 0.001) g.gain.value = audioSettings.inputGain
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
  () => audioSettings.inputDeviceId,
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
    if (audioSettings.outputDeviceId && 'setSinkId' in ctx) {
      await (ctx as AudioContext & { setSinkId(id: string): Promise<void> }).setSinkId(audioSettings.outputDeviceId).catch(() => undefined)
    }
    const osc = ctx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = 440
    const g = ctx.createGain()
    g.gain.value = Math.max(0.05, audioSettings.masterVolume * 0.6) // audible even at low master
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
</script>

<template>
  <div class="asp">
    <p v-if="!secure" class="error">
      This page needs a secure context (https or localhost) for microphone access. Open it via your Tailscale URL or localhost.
    </p>

    <!-- ============ INPUT ============ -->
    <section class="card">
      <h2>&#127908; Input (microphone)</h2>
      <button v-if="!hasLabels && inputs.length > 0" @click="grantAndList">Grant microphone access &amp; list devices</button>

      <label class="field">
        <span>Device</span>
        <select :value="audioSettings.inputDeviceId" @change="(e) => (audioSettings.inputDeviceId = (e.target as HTMLSelectElement).value)">
          <option value="">Default (browser's choice)</option>
          <option v-for="d in inputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}</option>
        </select>
      </label>

      <label class="field">
        <span>Input gain — {{ Math.round(audioSettings.inputGain * 100) }}%</span>
        <input
          type="range"
          min="0"
          max="200"
          step="5"
          :value="Math.round(audioSettings.inputGain * 100)"
          @input="(e) => (audioSettings.inputGain = Number((e.target as HTMLInputElement).value) / 100)"
        />
      </label>
      <p class="hint">
        100% is passthrough. Above/below routes your mic through a gain stage before it reaches LiveKit — the room's mute button keeps working either way. Note: browser auto-gain-control also runs on top of this.
      </p>

      <div class="preview-row">
        <button :class="{ ghost: previewing }" @click="togglePreview">{{ previewing ? 'Stop preview' : 'Preview input (talk while it runs)' }}</button>
        <span v-if="previewing" class="pv-state">rms {{ liveRms.toFixed(4) }}{{ deadZeros ? ' — DEAD ZEROS: this device is silent, check /mic-test' : '' }}</span>
      </div>
      <div v-if="previewing" class="bar"><div class="fill" :style="{ width: levelPct + '%' }"></div></div>
    </section>

    <!-- ============ OUTPUT ============ -->
    <section class="card">
      <h2>&#128266; Output (speakers / headphones)</h2>
      <p v-if="!sinkOk" class="hint warn-note">This browser can't route playback to a chosen device (setSinkId unsupported) — output follows the system default. Chrome/Edge support per-device routing.</p>

      <label class="field">
        <span>Device</span>
        <select :disabled="!sinkOk" :value="audioSettings.outputDeviceId" @change="(e) => (audioSettings.outputDeviceId = (e.target as HTMLSelectElement).value)">
          <option value="">Default (system output)</option>
          <option v-for="d in outputs" :key="d.deviceId" :value="d.deviceId">{{ d.label }}</option>
        </select>
      </label>

      <label class="field">
        <span>Main volume — {{ Math.round(audioSettings.masterVolume * 100) }}%</span>
        <input
          type="range"
          min="0"
          max="100"
          step="5"
          :value="Math.round(audioSettings.masterVolume * 100)"
          @input="(e) => (audioSettings.masterVolume = Number((e.target as HTMLInputElement).value) / 100)"
        />
      </label>
      <p class="hint">Main volume scales every participant's playback. Per-participant sliders live in the room, next to each name. Note: the test tone below plays at a minimum level even when Main volume is 0 &mdash; so an audible tone does NOT prove remote voices will be heard.</p>

      <div class="preview-row">
        <button :disabled="tonePlaying" @click="playTestTone">{{ tonePlaying ? 'Playing…' : 'Play test tone (1s)' }}</button>
      </div>
    </section>

    <p v-if="note" class="error">{{ note }}</p>
    <p class="saved">Settings save automatically and persist across reloads. <a href="/mic-test">Device health check →</a></p>
  </div>
</template>

<style scoped>
.asp { display: block; }
.card {
  background: #161a22;
  border: 1px solid #262c3a;
  border-radius: 10px;
  padding: 16px 18px;
  margin-bottom: 16px;
}
.card h2 { font-size: 1.05rem; margin: 0 0 12px; }
.hint { color: #8b93a7; font-size: 0.8rem; line-height: 1.45; margin: 6px 0 0; }
.warn-note { color: #d29922; }
.error { color: #f07178; font-size: 0.85rem; }
.field { display: block; margin-bottom: 14px; }
.field span { display: block; font-size: 0.85rem; color: #cdd6e4; margin-bottom: 6px; }
select, input[type='range'] { width: 100%; box-sizing: border-box; }
select {
  padding: 8px 10px;
  border-radius: 6px;
  border: 1px solid #30363d;
  background: #0d1117;
  color: inherit;
  font-size: 0.9rem;
}
select:disabled { opacity: 0.5; }
input[type='range'] { accent-color: #2d6cdf; }
button {
  background: #2d6cdf;
  border: none;
  color: #fff;
  padding: 8px 14px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 0.9rem;
}
button:hover { filter: brightness(1.1); }
button:disabled { opacity: 0.5; cursor: default; }
button.ghost { background: #2a3140; }
.preview-row { display: flex; align-items: center; gap: 12px; margin-top: 12px; flex-wrap: wrap; }
.pv-state { font-size: 0.78rem; color: #8b93a7; font-family: ui-monospace, monospace; }
.bar { height: 10px; background: #0d1016; border-radius: 5px; overflow: hidden; margin-top: 10px; }
.fill { height: 100%; background: linear-gradient(90deg, #3fb950, #d29922, #f85149); transition: width 80ms linear; }
.saved { color: #5c6579; font-size: 0.8rem; margin-top: 4px; }
.saved a { color: #7aa2f7; text-decoration: none; }
</style>
