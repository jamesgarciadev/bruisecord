import { reactive, watch } from 'vue'

// Central audio settings store — persisted to localStorage so device mappings and volumes
// survive reloads. This is what lets a user PIN a known-good input device (see /mic-test)
// instead of trusting the browser's default, which was silently publishing digital silence.

export interface AudioSettings {
  /** '' = browser default input */
  inputDeviceId: string
  /** '' = browser default output */
  outputDeviceId: string
  /** 0..2 — 1 is passthrough; !=1 routes the mic through a WebAudio GainNode before publish */
  inputGain: number
  /** 0..1 — master multiplier applied to every remote participant's playback volume */
  masterVolume: number
  /** identity -> 0..1 per-remote-participant playback volume (absent = 1) */
  participantVolumes: Record<string, number>
}

const KEY = 'bruisecord.audioSettings.v1'

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Number.isFinite(v) ? v : lo))
}

function load(): AudioSettings {
  const def: AudioSettings = {
    inputDeviceId: '',
    outputDeviceId: '',
    inputGain: 1,
    masterVolume: 1,
    participantVolumes: {},
  }
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return def
    const p = JSON.parse(raw) as Partial<AudioSettings>
    return {
      inputDeviceId: typeof p.inputDeviceId === 'string' ? p.inputDeviceId : '',
      outputDeviceId: typeof p.outputDeviceId === 'string' ? p.outputDeviceId : '',
      inputGain: clamp(p.inputGain ?? 1, 0, 2),
      masterVolume: clamp(p.masterVolume ?? 1, 0, 1),
      participantVolumes:
        p.participantVolumes && typeof p.participantVolumes === 'object' ? p.participantVolumes : {},
    }
  } catch {
    return def
  }
}

export const audioSettings = reactive<AudioSettings>(load())

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(audioSettings))
  } catch {
    /* private mode etc. — settings stay in-memory */
  }
}

// Singleton store: one deep watch for the app's lifetime persists every mutation.
watch(
  audioSettings,
  () => save(),
  { deep: true },
)

export function participantVolume(identity: string): number {
  return clamp(audioSettings.participantVolumes[identity] ?? 1, 0, 1)
}

export function setParticipantVolume(identity: string, v: number): void {
  audioSettings.participantVolumes[identity] = clamp(v, 0, 1)
}

export function forgetParticipantVolume(identity: string): void {
  delete audioSettings.participantVolumes[identity]
}

/** Effective playback volume for one remote participant (master x per-participant). */
export function effectiveVolume(identity: string): number {
  return clamp(audioSettings.masterVolume * participantVolume(identity), 0, 1)
}

// ---------- device enumeration helpers ----------

export async function listInputDevices(): Promise<MediaDeviceInfo[]> {
  const all = await navigator.mediaDevices.enumerateDevices()
  return all.filter((d) => d.kind === 'audioinput')
}

export async function listOutputDevices(): Promise<MediaDeviceInfo[]> {
  const all = await navigator.mediaDevices.enumerateDevices()
  return all.filter((d) => d.kind === 'audiooutput')
}

/** True when the browser can route playback to a chosen output device (Chrome/Edge; not Firefox). */
export function sinkIdSupported(): boolean {
  return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype
}
