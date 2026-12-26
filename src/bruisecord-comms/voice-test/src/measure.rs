//! Measures delay by sending beeps that the other side plays straight back.
//!
//! Timing the round trip on one computer needs no synchronized clocks. Half of it is the average of
//! the two directions. It covers encoding, network, server, jitter buffer and decoding both ways,
//! but not microphones and speakers.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::RATE;
use crate::peer::Peer;

/// Must match the page. The gap has to be longer than any round trip worth measuring.
const BEEP_EVERY: usize = RATE / 2;
const BEEP_LENGTH: usize = RATE * 60 / 1000;
pub const BEEPS: usize = 20;
/// Beeps before counting starts, while the delay is still settling.
const WARM_UP: usize = 4;
/// Fewer echoes than this isn't a result.
const ENOUGH: usize = 8;
const LOUD: f32 = 0.03;
const QUIET: usize = RATE * 80 / 1000;

/// One-way voice delay in milliseconds: the median, with the middle half.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Delay {
    pub median: f64,
    pub low: f64,
    pub high: f64,
}

impl Delay {
    pub fn from_round_trips(mut trips: Vec<f64>) -> Option<Self> {
        if trips.len() < ENOUGH {
            return None;
        }
        trips.sort_by(f64::total_cmp);
        let at = |q: f64| trips[((trips.len() - 1) as f64 * q).round() as usize] / 2.0;
        Some(Self {
            median: at(0.5),
            low: at(0.25),
            high: at(0.75),
        })
    }
}

/// Finds where sound starts after silence.
#[derive(Default)]
struct Onsets {
    position: usize,
    last_loud: Option<usize>,
    found: Vec<usize>,
}

impl Onsets {
    fn listen(&mut self, sound: &[f32]) {
        for sample in sound {
            if sample.abs() >= LOUD {
                if self.last_loud.is_none_or(|at| self.position - at > QUIET) {
                    self.found.push(self.position);
                }
                self.last_loud = Some(self.position);
            }
            self.position += 1;
        }
    }
}

fn beep(position: usize) -> f32 {
    if position % BEEP_EVERY < BEEP_LENGTH {
        0.5 * (position as f32 * std::f32::consts::TAU * 440.0 / RATE as f32).sin()
    } else {
        0.0
    }
}

/// Runs `step` once per frame, at the pace of a sound card, until it returns `false`.
fn pace(frame: usize, mut step: impl FnMut() -> bool) {
    crate::prioritize_thread();
    let start = Instant::now();
    let mut frames = 0u32;
    let length = Duration::from_secs(1) * frame as u32 / RATE as u32;
    while step() {
        frames += 1;
        std::thread::sleep((start + length * frames).saturating_duration_since(Instant::now()));
    }
}

/// Sends `count` beeps and times their echoes. Returns round trips in milliseconds.
pub fn beeps(peer: &mut Peer, frame: usize, count: usize) -> Vec<f64> {
    let playback = peer.playback();
    let (mut sent, mut heard) = (Onsets::default(), Onsets::default());
    let (mut recorded, mut played) = (vec![0.0; frame], vec![0.0; frame]);
    pace(frame, || {
        // Like a sound card: this frame of the recording has just ended, and the next frame of
        // playback is about to start.
        let from = sent.position;
        for (i, sample) in recorded.iter_mut().enumerate() {
            *sample = beep(from + i);
        }
        sent.listen(&recorded);
        peer.send(&recorded);
        playback.pull(&mut played);
        heard.listen(&played);
        peer.is_alive() && sent.position < (WARM_UP + count) * BEEP_EVERY
    });
    // `played` starts where `recorded` ends, one frame later on the same clock.
    let heard: Vec<_> = heard.found.iter().map(|at| at + frame).collect();
    sent.found
        .iter()
        .skip(WARM_UP)
        .filter_map(|sent| {
            let echo = heard.iter().find(|at| *at > sent)?;
            let trip = echo - sent;
            (trip < BEEP_EVERY * 9 / 10).then_some(trip as f64 * 1000.0 / RATE as f64)
        })
        .collect()
}

/// Plays back everything heard, until `done`.
pub fn echo(peer: &mut Peer, frame: usize, mut done: impl FnMut() -> bool) {
    let playback = peer.playback();
    let mut sound = vec![0.0; frame];
    pace(frame, || {
        // What started playing a frame ago has now been fully "recorded".
        peer.send(&sound);
        playback.pull(&mut sound);
        peer.is_alive() && !done()
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FRAME;

    #[test]
    fn onsets_are_exact_and_ignore_gaps_inside_a_beep() {
        let mut onsets = Onsets::default();
        let sound: Vec<f32> = (0..2 * BEEP_EVERY).map(beep).collect();
        for part in sound.chunks(FRAME) {
            onsets.listen(part);
        }
        assert_eq!(onsets.found, [2, BEEP_EVERY + 2]);
    }

    #[test]
    fn delay_is_half_the_round_trip_and_needs_enough_echoes() {
        assert_eq!(Delay::from_round_trips(vec![50.0; 7]), None);
        let delay = Delay::from_round_trips((0..=20).map(|n| 40.0 + f64::from(n)).collect());
        assert_eq!((delay.unwrap().median, delay.unwrap().low), (25.0, 22.5));
    }
}
