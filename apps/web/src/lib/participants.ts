import { Track } from 'livekit-client'
import type { Participant } from 'livekit-client'

/**
 * Per-participant room-board state (speaking highlight + mic-mute icon).
 * Pure data on purpose — storing nominal LiveKit participant objects in a Vue
 * view-model trips vue-tsc's structural checking of the SDK's circular types.
 */
export interface ParticipantView {
  sid: string
  identity: string
  name: string
  isYou: boolean
  speaking: boolean
  micMuted: boolean
}

/** True when the participant has published a microphone track AND it is muted. */
export function micIsMuted(p: Pick<Participant, 'getTrackPublication'>): boolean {
  return p.getTrackPublication(Track.Source.Microphone)?.isMuted === true
}

/** LiveKit's ActiveSpeakersChanged payload (Set<Participant>) -> Set of sids. */
export function speakerSids(speakers: Iterable<Pick<Participant, 'sid'>>): Set<string> {
  return new Set(Array.from(speakers, (s) => s.sid))
}
