// Words and colours that more than one part of the page shows.
import type { useVoiceStore } from '@/stores/voice'

type Voice = ReturnType<typeof useVoiceStore>

export const micLabel = (voice: Voice): string =>
  voice.micLock || (voice.micMuted ? 'Unmute' : voice.micStarting ? 'Microphone is starting. Click to mute' : 'Mute')

export const deafenLabel = (voice: Voice): string =>
  voice.serverDeafened ? 'Deafened by a moderator' : voice.deafened ? 'Undeafen' : 'Deafen'

/** A green ring around the icon of someone in your call, for as long as their microphone is heard. */
export const speakingRing = (voice: Voice, userId: string): string =>
  voice.participants.some((p) => p.identity === userId && p.speaking) ? 'ring-2 ring-status-online' : ''

/** The colour of the dot. The API sends 'Online', 'DoNotDisturb', ... */
export function presenceClass(presence: string): string {
  switch (presence.toLowerCase()) {
    case 'online': return 'bg-status-online'
    case 'idle': return 'bg-status-idle'
    case 'donotdisturb': return 'bg-status-dnd'
    default: return 'bg-status-offline'
  }
}
