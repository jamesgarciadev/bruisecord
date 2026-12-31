// Words and colours that more than one part of the page shows.
import type { useVoiceStore } from '@/stores/voice'

type Voice = ReturnType<typeof useVoiceStore>

export const micLabel = (voice: Voice): string =>
  voice.micLock || (voice.micMuted ? 'Unmute' : voice.micStarting ? 'Microphone is starting. Click to mute' : 'Mute')

export const deafenLabel = (voice: Voice): string =>
  voice.serverDeafened ? 'Deafened by a moderator' : voice.deafened ? 'Undeafen' : 'Deafen'

/** The colour of the dot. The API sends 'Online', 'DoNotDisturb', ... */
export function presenceClass(presence: string): string {
  switch (presence.toLowerCase()) {
    case 'online': return 'bg-status-online'
    case 'idle': return 'bg-status-idle'
    case 'donotdisturb': return 'bg-status-dnd'
    default: return 'bg-status-offline'
  }
}
