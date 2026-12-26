//! Turns packets that arrive unevenly into steady sound, with as little waiting as possible.
//!
//! It measures how late packets have recently been and holds sound back just long enough for almost
//! all of them. When that changes, it shortens or stretches the sound by a few milliseconds.

use std::collections::{BTreeMap, VecDeque};
use std::time::Instant;

use crate::codec::{Decoder, packet_len};
use crate::{FRAME, RATE};

/// Recent packets that decide the delay: 10 s at 5 ms each.
const HISTORY: usize = 2000;
/// Share of packets to wait for. The rest are concealed.
const ON_TIME: f64 = 0.995;
/// Extra waiting on top, for timing noise on this computer.
const MARGIN_US: i64 = 500;
/// Reads to look at before changing the delay again.
const WINDOW: usize = 20;
/// How far off the delay may be before correcting it.
const TOLERANCE_US: i64 = 1500;
/// Shortest and longest piece removed or repeated at once, and the blend that hides the join.
const LAG: (usize, usize) = (48, 240);
const BLEND: usize = 120;
/// Past this much extra delay, after a stall, skip ahead instead of catching up gently.
const SKIP_US: i64 = 80_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    pub played: u64,
    /// Samples made up because a packet was lost or late.
    pub concealed: u64,
}

pub struct JitterBuffer {
    epoch: Instant,
    decoder: Decoder,
    packets: BTreeMap<i64, Vec<u8>>,
    /// Decoded but not yet played.
    pcm: VecDeque<f32>,
    /// Timestamp to decode next. `None` until the first packet.
    next: Option<i64>,
    frame: i64,
    /// Samples made up while nothing had arrived, not yet matched to a missing packet.
    ahead: i64,
    last_time: i64,
    /// Arrival time minus media time of recent packets, in microseconds.
    transits: VecDeque<i64>,
    since_update: usize,
    fastest: i64,
    wanted: i64,
    spare: VecDeque<i64>,
    stats: Stats,
}

impl JitterBuffer {
    pub fn new(epoch: Instant) -> Self {
        Self {
            epoch,
            decoder: Decoder::new(),
            packets: BTreeMap::new(),
            pcm: VecDeque::new(),
            next: None,
            frame: FRAME as i64,
            ahead: 0,
            last_time: 0,
            transits: VecDeque::new(),
            since_update: 0,
            fastest: 0,
            wanted: 0,
            spare: VecDeque::new(),
            stats: Stats::default(),
        }
    }

    pub fn stats(&self) -> Stats {
        self.stats
    }

    pub fn push(&mut self, timestamp: u32, packet: Vec<u8>, now: Instant) {
        let Some(len) = packet_len(&packet) else {
            return;
        };
        // Timestamps wrap every 24 hours or so.
        let time = if self.next.is_none() {
            i64::from(timestamp)
        } else {
            self.last_time + i64::from(timestamp.wrapping_sub(self.last_time as u32) as i32)
        };
        self.last_time = time;
        self.frame = len as i64;

        self.transits.push_back(self.micros(now) - to_micros(time));
        if self.transits.len() > HISTORY {
            self.transits.pop_front();
        }
        self.since_update += 1;
        if self.since_update >= 20 || self.transits.len() < 20 {
            self.since_update = 0;
            let mut sorted: Vec<_> = self.transits.iter().copied().collect();
            sorted.sort_unstable();
            self.fastest = sorted[0];
            let on_time = sorted[((sorted.len() - 1) as f64 * ON_TIME).round() as usize];
            self.wanted = on_time - self.fastest + MARGIN_US;
        }

        if time >= *self.next.get_or_insert(time) {
            self.packets.insert(time, packet);
        }
    }

    /// Fills `out` with the sound to play at `now`.
    pub fn pull(&mut self, out: &mut [f32], now: Instant) {
        if self.next.is_none() {
            out.fill(0.0);
            return;
        }
        while self.pcm.len() < out.len() {
            self.decode_next();
        }
        self.adjust(out.len(), now);
        let reading = out.len();
        for (sample, played) in out.iter_mut().zip(self.pcm.drain(..reading)) {
            *sample = played;
        }
        self.stats.played += out.len() as u64;
    }

    fn decode_next(&mut self) {
        let next = self.next.expect("only called once playing");
        if let Some(sound) = self.decode_ready() {
            self.ahead = 0;
            self.pcm.extend(sound);
            return;
        }
        if let Some((&first, _)) = self.packets.first_key_value() {
            // Lost, or overtaken. Time already covered by made-up sound isn't covered twice.
            let missing = first - next;
            if missing > RATE as i64 {
                self.next = Some(first); // The speaker's clock jumped.
                return;
            }
            let covered = self.ahead.min(missing);
            if covered > 0 {
                self.ahead -= covered;
                self.next = Some(next + covered);
                return;
            }
            let len = self.frame.min(missing);
            self.next = Some(next + len);
            self.conceal(len);
        } else {
            self.ahead += self.frame;
            self.conceal(self.frame);
        }
    }

    /// Decodes the next packet if it is here.
    fn decode_ready(&mut self) -> Option<Vec<f32>> {
        let next = self.next?;
        let packet = self.packets.remove(&next)?;
        let sound = self.decoder.decode(&packet)?;
        self.next = Some(next + sound.len() as i64);
        Some(sound)
    }

    fn conceal(&mut self, len: i64) {
        // Opus only makes up multiples of 2.5 ms.
        let len = (len as usize).next_multiple_of(RATE / 400);
        self.pcm.extend(self.decoder.conceal(len));
        self.stats.concealed += len as u64;
    }

    /// Moves the delay towards what recent packets need.
    fn adjust(&mut self, reading: usize, now: Instant) {
        let next = self.next.expect("only called once playing");
        // The newest packet this read depends on, and how long ago a prompt one would have come.
        let end = next - self.pcm.len() as i64 + reading as i64 - 1;
        let packet = next - (next - end + self.frame - 1) / self.frame * self.frame;
        self.spare
            .push_back(self.micros(now) - self.fastest - to_micros(packet));
        if self.spare.len() < WINDOW {
            return;
        }
        let extra = self.spare.iter().min().expect("not empty") - self.wanted;
        self.spare.pop_front();
        if extra > SKIP_US {
            let behind = (extra * RATE as i64 / 1_000_000) / self.frame * self.frame;
            let target = next + behind;
            self.packets.retain(|time, _| *time >= target);
            self.next = Some(target);
            self.spare.clear();
        } else if extra.abs() > TOLERANCE_US {
            let most = (extra.unsigned_abs() as usize * RATE / 1_000_000).min(LAG.1);
            if self.splice(most, extra > 0, reading) {
                self.spare.clear();
            }
        }
    }

    /// Removes or repeats up to `most` samples, where the sound matches itself best.
    fn splice(&mut self, most: usize, shorten: bool, reading: usize) -> bool {
        while self.pcm.len() < most + BLEND + reading {
            match self.decode_ready() {
                Some(sound) => self.pcm.extend(sound),
                None => return false,
            }
        }
        let sound = self.pcm.make_contiguous();
        let likeness = |lag: usize| {
            let (a, b) = (&sound[..BLEND], &sound[lag..lag + BLEND]);
            let dot: f32 = a.iter().zip(b).map(|(a, b)| a * b).sum();
            let power: f32 = a.iter().chain(b).map(|s| s * s).sum();
            dot / (power + 1e-9)
        };
        let lag = (LAG.0..=most)
            .max_by(|a, b| likeness(*a).total_cmp(&likeness(*b)))
            .expect("the tolerance is above the shortest piece");
        let blend = |from: usize, to: usize| -> Vec<f32> {
            (0..BLEND)
                .map(|i| {
                    let mix = i as f32 / BLEND as f32;
                    sound[from + i] * (1.0 - mix) + sound[to + i] * mix
                })
                .collect()
        };
        let joined: Vec<f32> = if shorten {
            let middle = blend(0, lag);
            middle
                .into_iter()
                .chain(sound[lag + BLEND..].iter().copied())
                .collect()
        } else {
            let middle = blend(lag, 0);
            let (start, rest) = (sound[..lag].to_vec(), sound[BLEND..].to_vec());
            start.into_iter().chain(middle).chain(rest).collect()
        };
        self.pcm = joined.into();
        true
    }

    fn micros(&self, now: Instant) -> i64 {
        now.saturating_duration_since(self.epoch).as_micros() as i64
    }
}

fn to_micros(samples: i64) -> i64 {
    samples * 1_000_000 / RATE as i64
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::codec::Encoder;

    /// Plays `seconds` of a tone through the buffer in virtual time. `fate` gives each packet's
    /// network delay in microseconds, or `None` to lose it. Returns the stats and the spare time
    /// the buffer ended up keeping, in microseconds.
    fn play(seconds: usize, fate: impl Fn(usize) -> Option<u64>) -> (Stats, i64) {
        let epoch = Instant::now();
        let mut encoder = Encoder::new();
        let mut buffer = JitterBuffer::new(epoch);
        let frames = seconds * RATE / FRAME;
        let mut arrivals: Vec<(u64, u32, Vec<u8>)> = (0..frames)
            .filter_map(|n| {
                let tone: Vec<f32> = (0..FRAME)
                    .map(|i| 0.5 * ((n * FRAME + i) as f32 * 0.05).sin())
                    .collect();
                let packet = encoder.encode(&tone);
                let at = (n as u64 + 1) * 5000 + fate(n)?;
                // Starts near the wrap, which must go unnoticed.
                Some((
                    at,
                    (u32::MAX - 5000).wrapping_add((n * FRAME) as u32),
                    packet,
                ))
            })
            .collect();
        arrivals.sort_by_key(|(at, ..)| *at);
        let mut arrivals = arrivals.into_iter().peekable();
        let mut out = [0.0; FRAME];
        for n in 0..frames as u64 {
            let now = n * 5000 + 2300;
            while let Some((at, time, packet)) = arrivals.next_if(|(at, ..)| *at <= now) {
                buffer.push(time, packet, epoch + Duration::from_micros(at));
            }
            buffer.pull(&mut out, epoch + Duration::from_micros(now));
        }
        (buffer.stats(), *buffer.spare.iter().min().unwrap())
    }

    #[test]
    fn a_perfect_network_needs_no_concealment_and_little_delay() {
        let (stats, spare) = play(5, |_| Some(1000));
        assert!(stats.concealed <= 2 * FRAME as u64, "{stats:?}");
        assert!(spare < 5000, "kept {spare} us");
    }

    #[test]
    fn uneven_arrival_is_absorbed() {
        let (stats, spare) = play(20, |n| Some(1000 + (n as u64 * 7919) % 15_000));
        assert!(stats.concealed * 50 < stats.played, "{stats:?}");
        assert!((12_000..25_000).contains(&spare), "kept {spare} us");
    }

    #[test]
    fn only_lost_packets_are_made_up() {
        let (stats, _) = play(10, |n| (n % 50 != 7).then_some(1000));
        let lost = 10 * RATE as u64 / 50;
        assert!(stats.concealed >= lost * 9 / 10, "{stats:?}");
        assert!(stats.concealed <= lost + 4 * FRAME as u64, "{stats:?}");
    }

    #[test]
    fn delay_recovers_after_a_stall() {
        // Everything from second 2 to 2.5 arrives at once.
        let (_, spare) = play(16, |n| match n {
            400..500 => Some(1000 + (500 - n as u64) * 5000),
            _ => Some(1000),
        });
        assert!(spare < 8000, "kept {spare} us");
    }
}
