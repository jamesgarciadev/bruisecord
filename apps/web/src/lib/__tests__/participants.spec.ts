import { describe, expect, it } from 'vitest'
import { Track } from 'livekit-client'
import type { Participant, TrackPublication } from 'livekit-client'
import { micIsMuted, speakerSids } from '../participants'

function fakeParticipant(pubs: Record<string, boolean> = {}): Participant {
  return {
    sid: 'PA_test',
    getTrackPublication: (source: Track.Source) => (source in pubs ? ({ isMuted: pubs[source] } as TrackPublication) : undefined),
  } as unknown as Participant
}

describe('micIsMuted', () => {
  it('is true when a mic track is published and muted', () => {
    expect(micIsMuted(fakeParticipant({ microphone: true }))).toBe(true)
  })

  it('is false when the mic track is unmuted', () => {
    expect(micIsMuted(fakeParticipant({ microphone: false }))).toBe(false)
  })

  it('is false when no mic track is published (permission denied / audio-only join)', () => {
    expect(micIsMuted(fakeParticipant())).toBe(false)
  })
})

describe('speakerSids', () => {
  it('maps active speakers to their sids', () => {
    const a = { sid: 'PA_a' } as Participant
    const b = { sid: 'PA_b' } as Participant
    expect(speakerSids(new Set([a, b]))).toEqual(new Set(['PA_a', 'PA_b']))
  })

  it('returns an empty set when nobody is speaking', () => {
    expect(speakerSids(new Set())).toEqual(new Set())
  })
})
