<script setup lang="ts">
// Mic diagnostic — standalone input-device tester.
// Purpose: our room's web mic was publishing pure digital silence to LiveKit while the
// track itself existed and was unmuted server-side. This page isolates WHERE the signal
// dies: it lists every audioinput the browser sees, then captures each one directly via
// getUserMedia (bypassing LiveKit entirely) and measures real levels.
//   LIVE        -> device produces voice-level signal; hardware+OS path is fine
//   QUIET       -> tiny but real signal; alive, just quiet (gain/distance)
//   DEAD ZEROS  -> exact digital silence from the OS capture layer: wrong/stale device,
//                  unplugged hardware, hardware mute, or exclusive-mode grab by another app
import { onBeforeUnmount, onMounted, ref } from 'vue'

interface DeviceInfo {
  deviceId: string
  label: string
}

type Verdict = 'LIVE' | 'QUIET' | 'DEAD ZEROS'

const devices = ref<DeviceInfo[]>([])
const hasLabels = ref(false)
const secure = ref(true)
const note = ref('')
const testingKey = ref<string | null>(null) // deviceId, or 'default'
const levelPct = ref(0)
const liveAvg = ref(0)
const livePeak = ref(0)
const usedDevice = ref('') // what the browser ACTUALLY gave us (may differ from requested)
const verdicts = ref<Record<string, Verdict>>({})

let stream: MediaStream | null = null
let ctx: AudioContext | null = null
let stopTimer: number | null = null
let rafId: number | null = null

const TEST_MS = 8000 // per-device capture window for "test all"

function keyOf(deviceId?: string): string {
  return deviceId ?? 'default'
}

async function enumerate(): Promise<void> {
  const list = await navigator.mediaDevices.enumerateDevices()
  devices.value = list
    .filter((d) => d.kind === 'audioinput')
    .map((d) => ({ deviceId: d.deviceId, label: d.label || '(no label — permission not granted yet)' }))
  hasLabels.value = devices.value.some((d) => !d.label.startsWith('(no label'))
}

async function grantAndList(): Promise<void> {
  note.value = ''
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    s.getTracks().forEach((t) => t.stop()) // permission is now sticky; release the device
    await enumerate()
  } catch (e) {
    note.value = `Mic access failed: ${errMsg(e)} — check OS permissions and that a mic exists.`
  }
}

function errMsg(e: unknown): string {
  if (e instanceof DOMException) return `${e.name}: ${e.message}`
  return String(e)
}

function stopTest(): void {
  if (stopTimer !== null) window.clearTimeout(stopTimer)
  stopTimer = null
  if (rafId !== null) cancelAnimationFrame(rafId)
  rafId = null
  stream?.getTracks().forEach((t) => t.stop())
  stream = null
  void ctx?.close().catch(() => undefined)
  ctx = null
  testingKey.value = null
}

/** Capture one device (or the default) and measure levels. Resolves when the window ends. */
function testDevice(deviceId: string | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    const key = keyOf(deviceId)
    stopTest()
    testingKey.value = key
    delete verdicts.value[key] // clear stale badge
    levelPct.value = 0
    liveAvg.value = 0
    livePeak.value = 0
    usedDevice.value = ''

    let allZero = true
    let sumRms = 0
    let n = 0
    let maxPeak = 0

    const finish = (): void => {
      stopTest()
      const avg = n > 0 ? sumRms / n : 0
      liveAvg.value = avg
      livePeak.value = maxPeak
      levelPct.value = 0
      verdicts.value[key] = allZero ? 'DEAD ZEROS' : avg > 0.005 || maxPeak > 0.02 ? 'LIVE' : 'QUIET'
      resolve()
    }

    void (async () => {
      try {
        const constraints: MediaTrackConstraints = {}
        if (deviceId) constraints.deviceId = { exact: deviceId }
        stream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
        const track = stream.getAudioTracks()[0]
        if (!track) throw new Error('no audio tracks')
        const settings = track.getSettings()
        usedDevice.value =
          settings.deviceId && settings.deviceId !== deviceId
            ? `note: browser substituted device ${settings.deviceId}`
            : 'requested device confirmed'

        const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        if (!Ctx) throw new Error('AudioContext unsupported')
        ctx = new Ctx()
        await ctx.resume() // user gesture (button click) makes this reliable
        const src = ctx.createMediaStreamSource(stream)
        const an = ctx.createAnalyser()
        an.fftSize = 2048
        src.connect(an)
        const buf = new Float32Array(an.fftSize)

        const tick = (): void => {
          if (!an) return
          an.getFloatTimeDomainData(buf)
          let s = 0
          let p = 0
          for (const sample of buf) {
            const v = Math.abs(sample)
            if (v > 0) allZero = false
            s += sample * sample
            if (v > p) p = v
          }
          const rms = Math.sqrt(s / buf.length)
          sumRms += rms
          n++
          if (p > maxPeak) maxPeak = p
          liveAvg.value = rms
          levelPct.value = Math.min(100, p * 250) // peak 0.4 -> full bar
          rafId = requestAnimationFrame(tick)
        }
        tick()
        stopTimer = window.setTimeout(finish, TEST_MS)
      } catch (e) {
        note.value = `Test failed for ${key === 'default' ? 'default device' : deviceId}: ${errMsg(e)}`
        finish()
      }
    })()
  })
}

async function testAll(): Promise<void> {
  if (testingKey.value) return
  const targets: Array<{ id?: string }> = [
    { id: undefined },
    ...devices.value.map((d) => ({ id: d.deviceId })),
  ]
  for (const t of targets) {
    await testDevice(t.id)
  }
}

onMounted(() => {
  secure.value = window.isSecureContext
  void enumerate().catch(() => undefined)
})

onBeforeUnmount(() => stopTest())
</script>

<template>
  <main class="mic">
    <h1>Mic diagnostic</h1>
    <p class="sub">Input-device tester — bypasses LiveKit, captures each device directly.</p>

    <p v-if="!secure" class="error">
      This page needs a secure context (https or localhost) for microphone access. Open it via your Tailscale URL or localhost.
    </p>

    <section class="card">
      <h2>1 · List devices</h2>
      <p v-if="!hasLabels && devices.length > 0" class="hint">
        Device labels are hidden until the browser grants mic permission for this site.
      </p>
      <button v-if="!hasLabels" @click="grantAndList">Grant microphone access &amp; list devices</button>
      <ul v-if="devices.length > 0" class="devlist">
        <li><span class="tag default">default</span> the browser's current default input (what our room uses unless site settings pin a device)</li>
        <li v-for="d in devices" :key="d.deviceId">
          <span class="devlabel">{{ d.label }}</span>
          <code class="did">{{ d.deviceId.slice(0, 18) }}…</code>
        </li>
      </ul>
      <p v-else-if="hasLabels" class="error">No audio input devices visible to this browser.</p>
    </section>

    <section class="card">
      <h2>2 · Test each device</h2>
      <p class="hint">
        Each test captures for 8 seconds while you talk normally. If your room's mic shows
        <strong>DEAD ZEROS</strong> here, that is exactly why nothing reaches LiveKit and your speaker indicator never lights up.
      </p>
      <button :disabled="testingKey !== null || !hasLabels" @click="testAll">Test all devices (sequential)</button>

      <div class="meter-row">
        <span class="meter-label">{{ testingKey ? `capturing: ${testingKey === 'default' ? 'default' : testingKey.slice(0, 16) + '…'}` : 'idle' }}</span>
        <div class="bar"><div class="fill" :style="{ width: levelPct + '%' }"></div></div>
        <code class="nums">rms {{ liveAvg.toFixed(4) }} · peak {{ livePeak.toFixed(3) }}</code>
      </div>
      <p v-if="usedDevice" class="hint">{{ usedDevice }}</p>

      <ul class="results">
        <li :class="'verdict ' + (verdicts['default'] ?? '')">
          default — {{ verdicts['default'] ? `verdict: ${verdicts['default']}` : 'not tested' }}
          <button v-if="!testingKey" @click="testDevice(undefined)">Test</button>
        </li>
        <li v-for="d in devices" :key="'v-' + d.deviceId" :class="'verdict ' + (verdicts[d.deviceId] ?? '')">
          {{ d.label }} — {{ verdicts[d.deviceId] ? `verdict: ${verdicts[d.deviceId]}` : 'not tested' }}
          <button v-if="!testingKey" @click="testDevice(d.deviceId)">Test</button>
        </li>
      </ul>

      <div class="legend">
        <p><span class="tag live">LIVE</span> voice-level signal — this device works end-to-end at the OS layer.</p>
        <p><span class="tag quiet">QUIET</span> real but tiny signal — alive; raise gain or get closer to the mic.</p>
        <p><span class="tag dead">DEAD ZEROS</span> exact digital silence from the capture layer — stale/wrong device, unplugged hardware, hardware mute switch, or another app holding the mic in exclusive mode. If your room's input shows this: that is your bug.</p>
      </div>

      <p v-if="note" class="error">{{ note }}</p>
    </section>

    <section class="card">
      <h2>3 · What to do with the results</h2>
      <ul class="next">
        <li><strong>All devices DEAD ZEROS</strong> → OS-level problem. Windows: Settings → System → Sound → Input — check the selected device, its level bar while speaking, mute switches, and that no other app (call software, voice recorder) is grabbing it.</li>
        <li><strong>Some LIVE, your room's mic DEAD</strong> → the tab has a stale/wrong device pinned. Click the mic icon left of the URL bar on our room page and switch the selection to a LIVE device (or clear site permission and rejoin).</li>
        <li><strong>All fine here but still silent in the room</strong> → tell me; then we instrument the LiveKit publish path itself.</li>
      </ul>
    </section>

    <p class="back"><a href="/">← back to rooms</a></p>
  </main>
</template>

<style scoped>
.mic {
  max-width: 760px;
  margin: 0 auto;
  padding: 24px 16px 64px;
  font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
}
h1 { font-size: 1.5rem; margin: 0 0 4px; }
.sub { color: #8b93a7; margin: 0 0 20px; font-size: 0.9rem; }
.card {
  background: #161a22;
  border: 1px solid #262c3a;
  border-radius: 10px;
  padding: 16px 18px;
  margin-bottom: 16px;
}
.card h2 { font-size: 1.05rem; margin: 0 0 10px; }
.hint { color: #8b93a7; font-size: 0.85rem; line-height: 1.45; }
.error { color: #f07178; font-size: 0.85rem; }
button {
  background: #2d6cdf;
  border: none;
  color: #fff;
  padding: 8px 14px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 0.9rem;
}
button:disabled { opacity: 0.45; cursor: default; }
.devlist, .results, .next { list-style: none; padding: 0; margin: 12px 0 0; }
.devlist li, .results li, .next li {
  padding: 7px 0;
  border-bottom: 1px solid #232936;
  font-size: 0.85rem;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tag {
  font-size: 0.7rem;
  padding: 2px 7px;
  border-radius: 4px;
  background: #2a3140;
  color: #cdd6e4;
}
.tag.default { background: #2d6cdf33; }
.devlabel { flex: 1; min-width: 180px; }
.did { color: #5c6579; font-size: 0.75rem; }
.meter-row { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.meter-label { font-size: 0.8rem; color: #8b93a7; min-width: 170px; }
.bar { flex: 1; height: 10px; background: #0d1016; border-radius: 5px; overflow: hidden; }
.fill { height: 100%; background: linear-gradient(90deg, #3fb950, #d29922, #f85149); transition: width 80ms linear; }
.nums { font-size: 0.75rem; color: #5c6579; white-space: nowrap; }
.results li button { padding: 3px 10px; font-size: 0.75rem; margin-left: auto; }
.verdict.LIVE { color: #3fb950; }
.verdict.QUIET { color: #d29922; }
.verdict.DEAD\ ZEROS { color: #f85149; }
.legend p { margin: 6px 0; font-size: 0.8rem; color: #aab3c5; display: flex; gap: 8px; align-items: baseline; }
.tag.live { background: #3fb95022; color: #3fb950; }
.tag.quiet { background: #d2992222; color: #d29922; }
.tag.dead { background: #f8514922; color: #f85149; }
.back { margin-top: 8px; }
.back a { color: #7aa2f7; text-decoration: none; font-size: 0.9rem; }
</style>
