import { onScopeDispose, ref, watch } from 'vue'
import { useAudioStore } from '@/stores/audio'

// Shared mic-preview meter — the analyser chain behind the "Input Level" bar in
// Settings → Voice & Video AND the Input quick menu (components/voice/
// VoiceDeviceMenu.vue). Extracted verbatim from VoiceSettingsPane.vue so both
// surfaces show the same live level and never fork the DSP.
//
// Callers own the lifecycle: start it while a surface is visible, stop when it
// hides. onScopeDispose is a safety net for the owner's scope (the settings
// pane unmounts; the quick menu stops on close and on unmount).
export function useMicPreview() {
  const audio = useAudioStore()

  const previewing = ref(false)
  const levelPct = ref(0)
  /** Raw 0–1 RMS, shown next to the bar so users can calibrate by ear. */
  const liveRms = ref(0)
  /** True when the mic is open but reporting pure zeros (muted OS mic, dead cable…). */
  const deadZeros = ref(false)
  /** Last preview failure (permission denied, device gone…) — empty when fine. */
  const error = ref('')

  let pvStream: MediaStream | null = null
  let pvCtx: AudioContext | null = null
  let pvTimer: number | null = null
  let pvRaf = 0

  function stopPreview(): void {
    previewing.value = false
    levelPct.value = 0
    liveRms.value = 0
    deadZeros.value = false
    if (pvRaf) cancelAnimationFrame(pvRaf)
    pvRaf = 0
    if (pvTimer !== null) {
      clearInterval(pvTimer)
      pvTimer = null
    }
    pvStream?.getTracks().forEach((t) => t.stop())
    pvStream = null
    if (pvCtx) void pvCtx.close().catch(() => undefined)
    pvCtx = null
  }

  async function startPreview(): Promise<void> {
    stopPreview()
    error.value = ''
    try {
      const constraints: MediaTrackConstraints = {}
      if (audio.inputDeviceId) constraints.deviceId = { exact: audio.inputDeviceId }
      pvStream = await navigator.mediaDevices.getUserMedia({ audio: constraints })
      const Ctx =
        window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctx) throw new Error('AudioContext unsupported')
      pvCtx = new Ctx()
      await pvCtx.resume().catch(() => undefined)
      const src = pvCtx.createMediaStreamSource(pvStream)
      // Same chain as the publish path: the meter reflects the input gain the
      // room will actually receive, not the raw device level.
      const g = pvCtx.createGain()
      g.gain.value = audio.inputGain
      const analyser = pvCtx.createAnalyser()
      analyser.fftSize = 2048
      src.connect(g)
      g.connect(analyser)
      previewing.value = true

      const buf = new Uint8Array(analyser.fftSize)
      let lastT = performance.now()
      const tick = (): void => {
        if (!pvCtx) return
        analyser.getByteTimeDomainData(buf)
        let sum = 0
        let peak = 0
        for (let i = 0; i < buf.length; i++) {
          const v = ((buf[i] ?? 128) - 128) / 128
          sum += v * v
          if (Math.abs(v) > peak) peak = Math.abs(v)
        }
        const rms = Math.sqrt(sum / buf.length)
        liveRms.value = rms
        // dBFS-ish mapping: -60 dB ≈ 0, 0 dB ≈ 100.
        levelPct.value = Math.min(100, Math.max(0, Math.round(20 * Math.log10(Math.max(rms, 1e-4)) + 60)))
        const now = performance.now()
        if (now - lastT > 1200) {
          lastT = now
          deadZeros.value = peak < 0.001
        }
        pvRaf = requestAnimationFrame(tick)
      }
      pvRaf = requestAnimationFrame(tick)
      // Keep the gain node in sync while preview runs (slider changes mid-preview).
      pvTimer = window.setInterval(() => {
        if (Math.abs(g.gain.value - audio.inputGain) > 0.001) g.gain.value = audio.inputGain
      }, 250)
    } catch (e) {
      error.value = `Preview failed: ${e instanceof Error ? e.message : 'unknown error'}`
      stopPreview()
    }
  }

  function toggle(): void {
    if (previewing.value) stopPreview()
    else void startPreview()
  }

  // Restart the preview when the input device changes while it's running, so the
  // meter always reflects the pinned device (same semantics as the publish path).
  watch(
    () => audio.inputDeviceId,
    () => {
      if (previewing.value) void startPreview()
    },
  )

  onScopeDispose(stopPreview)

  return { previewing, levelPct, liveRms, deadZeros, error, startPreview, stopPreview, toggle }
}