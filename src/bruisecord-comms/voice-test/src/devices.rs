//! Microphone and speakers through WASAPI, in its low-delay shared mode where the driver allows it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::thread::JoinHandle;

use wasapi::{
    AudioClient, DeviceEnumerator, Direction, Handle, SampleType, StreamMode, TimingMode,
    WasapiError, WaveFormat,
};

use crate::peer::Peer;
use crate::{FRAME, RATE};

const EVENT_TIMEOUT_MS: u32 = 1000;

struct Stream {
    client: AudioClient,
    event: Handle,
    channels: usize,
    period: usize,
}

impl Stream {
    fn open(direction: Direction) -> Result<Self, WasapiError> {
        let device = DeviceEnumerator::new()?.get_default_device(direction)?;
        let mut client = device.get_iaudioclient()?;
        let native = client.get_mixformat()?;
        let ours = native.get_samplespersec() as usize == RATE
            && native.get_bitspersample() == 32
            && matches!(native.get_subformat(), Ok(SampleType::Float));
        let fast = if ours {
            client.get_shared_mode_engine_period(&native).ok()
        } else {
            None
        };
        let (channels, period) = if let Some(fast) = fast {
            client.initialize_shared_audio_stream(&native, TimingMode::Events, fast.min)?;
            (native.get_nchannels() as usize, fast.min as usize)
        } else {
            // Older drivers, and devices that don't run at 48 kHz. Windows converts for us.
            let format = WaveFormat::new(32, 32, SampleType::Float, RATE, 2, None);
            let (period, _) = client.get_device_period()?;
            let mode = StreamMode::EventsShared {
                autoconvert: true,
                buffer_duration_hns: 2 * period,
            };
            client.initialize_client(&format, direction, mode, None)?;
            (2, period as usize * RATE / 10_000_000)
        };
        let event = client.set_get_eventhandle()?;
        Ok(Self {
            client,
            event,
            channels,
            period,
        })
    }

    /// How often sound is handed over, in milliseconds.
    fn period(&self) -> f64 {
        self.period as f64 * 1000.0 / RATE as f64
    }

    fn record(&self, peer: &mut Peer, stop: &AtomicBool) -> Result<(), WasapiError> {
        let capture = self.client.get_audiocaptureclient()?;
        let mut bytes = vec![0; self.client.get_buffer_size()? as usize * self.channels * 4];
        let mut pending: Vec<f32> = Vec::new();
        self.client.start_stream()?;
        while !stop.load(Ordering::Relaxed) && peer.is_alive() {
            self.event.wait_for_event(EVENT_TIMEOUT_MS)?;
            while capture.get_next_packet_size()?.unwrap_or(0) > 0 {
                let (frames, _) = capture.read_from_device(&mut bytes)?;
                let used = &bytes[..frames as usize * self.channels * 4];
                pending.extend(used.chunks_exact(self.channels * 4).map(|frame| {
                    let samples = frame.as_chunks::<4>().0.iter();
                    samples.map(|b| f32::from_le_bytes(*b)).sum::<f32>() / self.channels as f32
                }));
            }
            let (whole, rest) = pending.as_chunks::<FRAME>();
            for frame in whole {
                peer.send(frame);
            }
            pending = rest.to_vec();
        }
        self.client.stop_stream()
    }

    fn play(&self, mut fill: impl FnMut(&mut [f32]), stop: &AtomicBool) -> Result<(), WasapiError> {
        let render = self.client.get_audiorenderclient()?;
        let buffer = self.client.get_buffer_size()? as usize;
        // Keeping one period ready besides the one being played. More would only add delay.
        let ready = (2 * self.period).min(buffer);
        render.write_to_device(&vec![0; ready * self.channels * 4], None)?;
        self.client.start_stream()?;
        while !stop.load(Ordering::Relaxed) {
            self.event.wait_for_event(EVENT_TIMEOUT_MS)?;
            let queued = self.client.get_current_padding()? as usize;
            let mut sound = vec![0.0; ready.saturating_sub(queued)];
            if sound.is_empty() {
                continue;
            }
            fill(&mut sound);
            let bytes: Vec<u8> = sound
                .iter()
                .flat_map(|s| s.to_le_bytes().repeat(self.channels))
                .collect();
            render.write_to_device(&bytes, None)?;
        }
        self.client.stop_stream()
    }
}

/// A running conversation. Dropping it turns the microphone off.
pub struct Talk {
    stop: Arc<AtomicBool>,
    threads: Vec<JoinHandle<()>>,
}

impl Drop for Talk {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

/// Opens the default microphone and speakers. Returns how often each hands over
/// sound, in milliseconds.
pub fn talk(mut peer: Peer) -> Result<(Talk, f64, f64), String> {
    let stop = Arc::new(AtomicBool::new(false));
    let playback = peer.playback();
    let mut talk = Talk {
        stop: stop.clone(),
        threads: Vec::new(),
    };
    let stopping = stop.clone();
    let (thread, microphone) = run(Direction::Capture, move |stream| {
        stream.record(&mut peer, &stopping)
    });
    talk.threads.push(thread);
    let microphone = microphone.map_err(|e| format!("The microphone didn't start: {e}"))?;
    let (thread, speakers) = run(Direction::Render, move |stream| {
        stream.play(|sound| playback.pull(sound), &stop)
    });
    talk.threads.push(thread);
    let speakers = speakers.map_err(|e| format!("The speakers didn't start: {e}"))?;
    Ok((talk, microphone, speakers))
}

/// Windows audio objects must stay on the thread that made them.
fn run(
    direction: Direction,
    work: impl FnOnce(&Stream) -> Result<(), WasapiError> + Send + 'static,
) -> (JoinHandle<()>, Result<f64, String>) {
    let (opened, on_opened) = mpsc::channel();
    let thread = std::thread::spawn(move || {
        crate::prioritize_thread();
        let _ = wasapi::initialize_mta();
        match Stream::open(direction) {
            Ok(stream) => {
                let _ = opened.send(Ok(stream.period()));
                if let Err(e) = work(&stream) {
                    println!("Sound stopped: {e}");
                }
            }
            Err(e) => drop(opened.send(Err(e.to_string()))),
        }
    });
    let result = on_opened
        .recv()
        .unwrap_or_else(|_| Err("it closed unexpectedly".into()));
    (thread, result)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs real sound hardware: `cargo test -- --ignored --nocapture`. Opens the microphone's
    /// settings but never records, and plays only silence.
    #[test]
    #[ignore = "needs sound hardware"]
    fn default_devices_open_and_playback_keeps_time() {
        let _ = wasapi::initialize_mta();
        let microphone = Stream::open(Direction::Capture).unwrap();
        println!("microphone: {} ms", microphone.period());
        let speakers = Stream::open(Direction::Render).unwrap();
        println!("speakers: {} ms", speakers.period());
        let stop = AtomicBool::new(false);
        let seconds = 2;
        std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(std::time::Duration::from_secs(seconds));
                stop.store(true, Ordering::Relaxed);
            });
            speakers.play(|sound| sound.fill(0.0), &stop).unwrap();
        });
        let played = speakers.client.get_audioclock().unwrap();
        let (position, _) = played.get_position().unwrap();
        let heard = position as f64 / played.get_frequency().unwrap() as f64;
        println!("played {heard:.3} s in {seconds} s");
        assert!((heard - seconds as f64).abs() < 0.1);
    }
}
