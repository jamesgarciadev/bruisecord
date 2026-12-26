//! Safe wrappers for the parts of Opus used here: mono, 48 kHz, tuned for low delay.

use std::ptr::NonNull;

use unsafe_libopus as unsafe_opus;

use crate::RATE;

/// Generous for speech. At 5 ms packets the packet headers use more than this anyway.
const BITRATE: i32 = 64_000;
const MAX_PACKET: usize = 1275;

pub struct Encoder(NonNull<unsafe_opus::OpusEncoder>);

// SAFETY: the state is plain memory with a single owner, and is only reachable through `&mut self`.
unsafe impl Send for Encoder {}

impl Encoder {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        let mut error = 0;
        // SAFETY: the arguments are valid constants, and `error` outlives the call.
        let state = unsafe {
            unsafe_opus::opus_encoder_create(
                RATE as i32,
                1,
                unsafe_opus::OPUS_APPLICATION_RESTRICTED_LOWDELAY,
                &mut error,
            )
        };
        let state = NonNull::new(state).expect("Opus accepts these settings");
        // SAFETY: `state` was just created, and this request takes one integer.
        unsafe {
            unsafe_opus::opus_encoder_ctl!(
                state.as_ptr(),
                unsafe_opus::OPUS_SET_BITRATE_REQUEST,
                BITRATE
            );
        }
        Self(state)
    }

    /// `pcm` must be a length Opus supports, such as 240 samples.
    pub fn encode(&mut self, pcm: &[f32]) -> Vec<u8> {
        let mut packet = vec![0; MAX_PACKET];
        // SAFETY: both buffers are valid for the lengths passed.
        let len = unsafe {
            unsafe_opus::opus_encode_float(
                self.0.as_ptr(),
                pcm.as_ptr(),
                pcm.len() as i32,
                packet.as_mut_ptr(),
                MAX_PACKET as i32,
            )
        };
        assert!(len > 0, "Opus can't encode {} samples: {len}", pcm.len());
        packet.truncate(len as usize);
        packet
    }
}

impl Drop for Encoder {
    fn drop(&mut self) {
        // SAFETY: created in `new` and destroyed only here.
        unsafe { unsafe_opus::opus_encoder_destroy(self.0.as_ptr()) }
    }
}

pub struct Decoder(NonNull<unsafe_opus::OpusDecoder>);

// SAFETY: as for `Encoder`.
unsafe impl Send for Decoder {}

impl Decoder {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        let mut error = 0;
        // SAFETY: the arguments are valid constants, and `error` outlives the call.
        let state = unsafe { unsafe_opus::opus_decoder_create(RATE as i32, 1, &mut error) };
        Self(NonNull::new(state).expect("Opus accepts these settings"))
    }

    /// Decodes a packet, or returns `None` if it isn't valid Opus.
    pub fn decode(&mut self, packet: &[u8]) -> Option<Vec<f32>> {
        self.run(packet, packet_len(packet)?)
    }

    /// Makes up `len` samples in place of a missing packet.
    pub fn conceal(&mut self, len: usize) -> Vec<f32> {
        self.run(&[], len).unwrap_or_else(|| vec![0.0; len])
    }

    fn run(&mut self, packet: &[u8], len: usize) -> Option<Vec<f32>> {
        let mut pcm = vec![0.0; len];
        let data = if packet.is_empty() {
            std::ptr::null()
        } else {
            packet.as_ptr()
        };
        // SAFETY: both buffers are valid for the lengths passed; null means "missing packet".
        let got = unsafe {
            unsafe_opus::opus_decode_float(
                self.0.as_ptr(),
                data,
                packet.len() as i32,
                pcm.as_mut_ptr(),
                len as i32,
                0,
            )
        };
        (got == len as i32).then_some(pcm)
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: created in `new` and destroyed only here.
        unsafe { unsafe_opus::opus_decoder_destroy(self.0.as_ptr()) }
    }
}

/// How many samples a packet decodes to.
pub fn packet_len(packet: &[u8]) -> Option<usize> {
    if packet.is_empty() {
        return None; // Opus reads the first byte without checking.
    }
    // SAFETY: the packet isn't empty and the length is its own.
    let len = unsafe {
        unsafe_opus::opus_packet_get_nb_samples(packet.as_ptr(), packet.len() as i32, RATE as i32)
    };
    usize::try_from(len).ok().filter(|len| *len > 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::FRAME;

    #[test]
    fn sound_survives_with_the_low_delay_modes_2_5_ms_lag() {
        let (mut encoder, mut decoder) = (Encoder::new(), Decoder::new());
        let start = 10 * FRAME;
        let input: Vec<f32> = (0..40 * FRAME)
            .map(|i| {
                if i < start {
                    0.0
                } else {
                    0.5 * (i as f32 * 0.06).sin()
                }
            })
            .collect();
        let output: Vec<f32> = input
            .chunks(FRAME)
            .flat_map(|frame| decoder.decode(&encoder.encode(frame)).unwrap())
            .collect();
        let onset = output.iter().position(|s| s.abs() > 0.1).unwrap();
        let lag = onset as i64 - start as i64;
        assert!((96..=160).contains(&lag), "lag was {lag} samples");
    }

    #[test]
    fn garbage_is_rejected() {
        assert!(Decoder::new().decode(&[]).is_none());
        assert!(packet_len(&[0xff]).is_none());
    }
}
