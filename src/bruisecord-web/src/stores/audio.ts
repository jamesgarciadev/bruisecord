import { defineStore } from 'pinia'
import { ref, watch } from 'vue'

import { MAX_GROUP_VOLUME, useLockInStore } from '@/stores/lockIn'

// Central audio settings store (Phase 2 voice). Ported from
// reference/legacy-voice/web/lib/audioSettings.ts — same localStorage key, same
// clamp/guard semantics — converted from a reactive() singleton to a Pinia setup
// store so device mappings and volumes survive reloads and stay reactive app-wide.
// This is what lets a user PIN a known-good input device instead of trusting the
// browser default, which was silently publishing digital silence.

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
  /** identities this user muted for themselves; their volume is kept */
  participantMutes: Record<string, boolean>
  /** Play a chime when joining / leaving a voice channel (lib/sounds.ts) */
  connectionSounds: boolean
  /** 0..1 - chime volume; its own track, independent of masterVolume (interface sounds vs voice). */
  soundsVolume: number
  /** Browser noise suppression on mic capture (standard constraint; true = livekit/Chrome default). */
  noiseSuppression: boolean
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
    participantMutes: {},
    connectionSounds: true,
    soundsVolume: 1,
    noiseSuppression: true,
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
      participantMutes:
        p.participantMutes && typeof p.participantMutes === 'object' ? p.participantMutes : {},
      connectionSounds: p.connectionSounds !== false,
      soundsVolume: clamp(p.soundsVolume ?? 1, 0, 1),
      noiseSuppression: p.noiseSuppression !== false,
    }
  } catch {
    return def
  }
}

export const useAudioStore = defineStore('audio', () => {
  const initial = load()
  const lockIn = useLockInStore()

  const inputDeviceId = ref(initial.inputDeviceId)
  const outputDeviceId = ref(initial.outputDeviceId)
  const inputGain = ref(initial.inputGain)
  const masterVolume = ref(initial.masterVolume)
  const participantVolumes = ref<Record<string, number>>(initial.participantVolumes)
  const participantMutes = ref<Record<string, boolean>>(initial.participantMutes)
  const connectionSounds = ref(initial.connectionSounds)
  const soundsVolume = ref(initial.soundsVolume)
  const noiseSuppression = ref(initial.noiseSuppression)

  function save(): void {
    try {
      const snapshot: AudioSettings = {
        inputDeviceId: inputDeviceId.value,
        outputDeviceId: outputDeviceId.value,
        inputGain: inputGain.value,
        masterVolume: masterVolume.value,
        participantVolumes: participantVolumes.value,
        participantMutes: participantMutes.value,
        connectionSounds: connectionSounds.value,
        soundsVolume: soundsVolume.value,
        noiseSuppression: noiseSuppression.value,
      }
      localStorage.setItem(KEY, JSON.stringify(snapshot))
    } catch {
      /* private mode etc. — settings stay in-memory */
    }
  }

  // One deep watch for the app's lifetime persists every mutation (including nested
  // per-participant volume edits). Mirrors the legacy singleton's deep watch.
  watch(
    [inputDeviceId, outputDeviceId, inputGain, masterVolume, participantVolumes, participantMutes, connectionSounds, soundsVolume, noiseSuppression],
    () => save(),
    {
      deep: true,
    },
  )

  function participantVolume(identity: string): number {
    return clamp(participantVolumes.value[identity] ?? 1, 0, 1)
  }

  /** Moving the slider of someone muted unmutes them. */
  function setParticipantVolume(identity: string, v: number): void {
    participantVolumes.value[identity] = clamp(v, 0, 1)
    delete participantMutes.value[identity]
  }

  /** Muted by this user, for this user only. */
  function participantMuted(identity: string): boolean {
    return participantMutes.value[identity] === true
  }

  function toggleParticipantMute(identity: string): void {
    if (participantMuted(identity)) delete participantMutes.value[identity]
    else participantMutes.value[identity] = true
  }

  function forgetParticipantVolume(identity: string): void {
    delete participantVolumes.value[identity]
  }

  /**
   * Effective playback volume for one remote participant (master x per-participant x Lock In group).
   * Above 1 it needs a boost (lib/boost.ts), because an audio element stops at 1.
   */
  function effectiveVolume(identity: string): number {
    if (participantMuted(identity)) return 0
    return clamp(masterVolume.value * participantVolume(identity) * lockIn.gainFor(identity), 0, MAX_GROUP_VOLUME)
  }

  function setInputDevice(deviceId: string): void {
    inputDeviceId.value = deviceId
  }

  function setOutputDevice(deviceId: string): void {
    outputDeviceId.value = deviceId
  }

  function setInputGain(g: number): void {
    inputGain.value = clamp(g, 0, 2)
  }

  function setMasterVolume(v: number): void {
    masterVolume.value = clamp(v, 0, 1)
  }

  function setConnectionSounds(enabled: boolean): void {
    connectionSounds.value = enabled
  }

  /** Chime volume (0..1) - its own track, independent of masterVolume. */
  function setSoundsVolume(v: number): void {
    soundsVolume.value = clamp(v, 0, 1)
  }

  /** Input profile: browser noise suppression on/off (applies at capture; mid-call changes rebuild the mic). */
  function setNoiseSuppression(v: boolean): void {
    noiseSuppression.value = v
  }

  async function listInputDevices(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices()
    return all.filter((d) => d.kind === 'audioinput')
  }

  async function listOutputDevices(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices()
    return all.filter((d) => d.kind === 'audiooutput')
  }

  /** True when the browser can route playback to a chosen output device (Chrome/Edge; not Firefox). */
  function sinkIdSupported(): boolean {
    return typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype
  }

  return {
    // state
    inputDeviceId,
    outputDeviceId,
    inputGain,
    masterVolume,
    participantVolumes,
    participantMutes,
    connectionSounds,
    soundsVolume,
    noiseSuppression,
    // per-participant volume
    participantVolume,
    setParticipantVolume,
    participantMuted,
    toggleParticipantMute,
    forgetParticipantVolume,
    effectiveVolume,
    // setters
    setInputDevice,
    setOutputDevice,
    setInputGain,
    setMasterVolume,
    setConnectionSounds,
    setSoundsVolume,
    setNoiseSuppression,
    // device enumeration
    listInputDevices,
    listOutputDevices,
    sinkIdSupported,
  }
})