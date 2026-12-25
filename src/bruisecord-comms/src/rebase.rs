//! Keeps each listener's RTP stream continuous while the speaker behind it changes.
//!
//! A listener's slot is one long-lived RTP stream, but over time it carries different speakers, and
//! a speaker's packets stop while they are muted. Forwarding original numbering would look like
//! massive packet loss, so sequence numbers and timestamps are shifted to carry on from the last
//! packet sent. Gaps *within* one speaker's stream are kept: those are real loss, and the
//! browser's concealment and FEC need to see them.

use std::time::Instant;

/// Opus always uses a 48 kHz RTP clock.
const CLOCK_RATE: u128 = 48_000;
/// Smallest timestamp step across a splice: one 20 ms Opus frame.
const MIN_STEP: u32 = 960;
/// SRTP can't tell a new receiver about earlier rollovers, so a stream must start below 65536.
const FIRST_SEQ: u64 = 1;

#[derive(Debug, Default)]
pub struct Rebaser {
    /// Input position that the current source was spliced in at, and where that lands in the output.
    splice: Option<Splice>,
    last: Option<Sent>,
}

#[derive(Debug, Clone, Copy)]
struct Splice {
    in_seq: u64,
    in_time: u32,
    out_seq: u64,
    out_time: u32,
}

#[derive(Debug, Clone, Copy)]
struct Sent {
    seq: u64,
    time: u32,
    at: Instant,
}

impl Rebaser {
    /// The next packet starts a new run: different speaker, or the same one after a mute.
    pub fn restart(&mut self) {
        self.splice = None;
    }

    /// Maps an incoming (extended sequence number, timestamp) to the outgoing pair.
    ///
    /// Returns `None` for a late packet from before the splice, which has no place in the output.
    pub fn map(&mut self, seq: u64, time: u32, now: Instant) -> Option<(u64, u32)> {
        let last = self.last;
        let splice = *self.splice.get_or_insert_with(|| {
            let (out_seq, out_time) = match last {
                None => (FIRST_SEQ, 0),
                Some(last) => {
                    let elapsed = now.saturating_duration_since(last.at).as_micros();
                    let step = (elapsed * CLOCK_RATE / 1_000_000) as u32;
                    (last.seq + 1, last.time.wrapping_add(step.max(MIN_STEP)))
                }
            };
            Splice {
                in_seq: seq,
                in_time: time,
                out_seq,
                out_time,
            }
        });

        let out_seq = splice.out_seq + seq.checked_sub(splice.in_seq)?;
        let out_time = splice
            .out_time
            .wrapping_add(time.wrapping_sub(splice.in_time));
        if last.is_none_or(|last| out_seq > last.seq) {
            self.last = Some(Sent {
                seq: out_seq,
                time: out_time,
                at: now,
            });
        }
        Some((out_seq, out_time))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn starts_low_whatever_the_source_numbering() {
        let mut r = Rebaser::default();
        // An extended sequence number past several rollovers, as from a long-connected speaker.
        assert_eq!(r.map(500_000, 123, Instant::now()), Some((1, 0)));
    }

    #[test]
    fn keeps_real_loss_and_reordering_visible() {
        let (mut r, now) = (Rebaser::default(), Instant::now());
        r.map(100, 0, now);
        assert_eq!(r.map(103, 2880, now), Some((4, 2880)));
        assert_eq!(r.map(102, 1920, now), Some((3, 1920)));
        assert_eq!(r.map(104, 3840, now), Some((5, 3840)));
    }

    #[test]
    fn new_speaker_continues_without_a_sequence_gap() {
        let (mut r, now) = (Rebaser::default(), Instant::now());
        r.map(100, 0, now);
        r.map(101, 960, now);
        r.restart();
        let later = now + Duration::from_secs(1);
        assert_eq!(r.map(7, 4_000_000_000, later), Some((3, 960 + 48_000)));
        assert_eq!(
            r.map(8, 4_000_000_960, later),
            Some((4, 960 + 48_000 + 960))
        );
    }

    #[test]
    fn time_always_moves_forward_across_a_splice() {
        let (mut r, now) = (Rebaser::default(), Instant::now());
        r.map(1, 0, now);
        r.restart();
        assert_eq!(r.map(1, 0, now), Some((2, MIN_STEP)));
    }

    #[test]
    fn drops_packets_from_before_the_splice() {
        let mut r = Rebaser::default();
        r.map(100, 960, Instant::now());
        assert_eq!(r.map(99, 0, Instant::now()), None);
    }

    #[test]
    fn source_timestamp_wraparound_is_seamless() {
        let (mut r, now) = (Rebaser::default(), Instant::now());
        r.map(1, u32::MAX - 959, now);
        assert_eq!(r.map(2, 0, now), Some((2, 960)));
    }
}
