//! What the Android screen calls into. The Java side only draws what [`status`] says.

use std::ffi::c_void;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use jni::JNIEnv;
use jni::objects::{JClass, JString};
use jni::sys::jstring;
use ndk::audio::{
    AudioCallbackResult, AudioDirection, AudioError, AudioFormat, AudioInputPreset,
    AudioPerformanceMode, AudioStream, AudioStreamBuilder, AudioUsage,
};
use serde::Serialize;

use crate::client::{self, Step};
use crate::peer::Peer;
use crate::{FRAME, RATE};

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    /// `idle`, `connecting`, `waiting`, `measuring`, `done` or `talking`.
    phase: &'static str,
    key: String,
    /// Set in `done`, in milliseconds.
    delay: Option<i64>,
    detail: String,
    error: String,
}

struct State {
    /// Which test this belongs to, so an abandoned one can't change the screen.
    test: u64,
    status: Status,
    peer: Option<Peer>,
    /// Open microphone and speaker. Dropping them turns the microphone off.
    _streams: Vec<Stream>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);
static TESTS: AtomicU64 = AtomicU64::new(0);

struct Stream {
    _open: AudioStream,
}

// SAFETY: AAudio streams may be closed from any thread, and this only holds one until then.
unsafe impl Send for Stream {}

fn show(change: impl FnOnce(&mut State)) {
    let mut state = STATE.lock().unwrap_or_else(|e| e.into_inner());
    change(state.get_or_insert_with(|| State {
        test: 0,
        status: Status {
            phase: "idle",
            ..Status::default()
        },
        peer: None,
        _streams: Vec::new(),
    }));
}

fn text(env: &mut JNIEnv, value: &JString) -> String {
    env.get_string(value).map(Into::into).unwrap_or_default()
}

/// `start(server, key, device)`: runs one test in the background.
#[unsafe(no_mangle)]
extern "system" fn Java_com_bruisecord_voicetest_MainActivity_start(
    mut env: JNIEnv,
    _: JClass,
    server: JString,
    key: JString,
    device: JString,
) {
    let (server, key) = (text(&mut env, &server), text(&mut env, &key));
    let device = text(&mut env, &device);
    let test = TESTS.fetch_add(1, Ordering::Relaxed) + 1;
    show(|state| {
        state.test = test;
        state.status = Status {
            phase: "connecting",
            ..Status::default()
        };
    });
    std::thread::spawn(move || {
        let result = client::run(&server, &key, &device, |step| {
            show(|state| match step {
                _ if state.test != test => {}
                Step::Connecting => {}
                Step::Waiting(key) => {
                    state.status.phase = "waiting";
                    state.status.key = key;
                }
                Step::Measuring => state.status.phase = "measuring",
            });
        });
        show(|state| match result {
            _ if state.test != test => {}
            Ok(done) => {
                state.status.phase = "done";
                state.status.delay = Some(done.delay.median.round() as i64);
                state.status.detail = format!(
                    "Between {}. Half of the tests were {:.0}–{:.0} ms. Microphones and speakers add more.",
                    done.devices.join(" and "),
                    done.delay.low,
                    done.delay.high
                );
                state.peer = Some(done.peer);
            }
            Err(error) => {
                state.status = Status {
                    phase: "idle",
                    error,
                    ..Status::default()
                };
            }
        });
    });
}

/// `status()`: the current [`Status`] as JSON.
#[unsafe(no_mangle)]
extern "system" fn Java_com_bruisecord_voicetest_MainActivity_status(
    env: JNIEnv,
    _: JClass,
) -> jstring {
    let mut json = String::new();
    show(|state| json = serde_json::to_string(&state.status).unwrap_or_default());
    env.new_string(json)
        .map_or(std::ptr::null_mut(), |s| s.into_raw())
}

/// `talk()`: turns on the microphone and speaker. The permission must be granted already.
#[unsafe(no_mangle)]
extern "system" fn Java_com_bruisecord_voicetest_MainActivity_talk(_: JNIEnv, _: JClass) {
    show(|state| {
        let Some(peer) = state.peer.take() else {
            return;
        };
        match open(peer) {
            Ok(streams) => {
                state._streams = streams;
                state.status.phase = "talking";
            }
            Err(e) => {
                state.status = Status {
                    phase: "idle",
                    error: format!("The microphone or speaker didn't start: {e}"),
                    ..Status::default()
                };
            }
        }
    });
}

/// `finish()`: hangs up and turns the microphone off.
#[unsafe(no_mangle)]
extern "system" fn Java_com_bruisecord_voicetest_MainActivity_finishCall(_: JNIEnv, _: JClass) {
    // Dropped after unlocking, because hanging up takes a moment.
    let state = STATE.lock().unwrap_or_else(|e| e.into_inner()).take();
    std::thread::spawn(move || drop(state));
}

fn open(mut peer: Peer) -> Result<Vec<Stream>, AudioError> {
    let playback = peer.playback();
    let mut pending: Vec<f32> = Vec::new();
    let microphone = builder(AudioDirection::Input)?
        // Android's own echo cancellation, for people without headphones.
        .input_preset(AudioInputPreset::VoiceCommunication)
        .data_callback(Box::new(move |_, sound, frames| {
            // SAFETY: AAudio passes a buffer of this many mono float frames, as requested below.
            let sound = unsafe { std::slice::from_raw_parts(sound.cast::<f32>(), frames as usize) };
            pending.extend(sound);
            let (whole, rest) = pending.as_chunks::<FRAME>();
            for frame in whole {
                peer.send(frame);
            }
            pending = rest.to_vec();
            AudioCallbackResult::Continue
        }))
        .open_stream()?;
    let speaker = builder(AudioDirection::Output)?
        .usage(AudioUsage::VoiceCommunication)
        .data_callback(Box::new(move |_, sound: *mut c_void, frames| {
            // SAFETY: as above, and AAudio lets us write to it.
            let sound =
                unsafe { std::slice::from_raw_parts_mut(sound.cast::<f32>(), frames as usize) };
            playback.pull(sound);
            AudioCallbackResult::Continue
        }))
        .open_stream()?;
    // Two bursts is the least that plays without gaps. The default can be much more.
    let _ = speaker.set_buffer_size_in_frames(2 * speaker.frames_per_burst());
    speaker.request_start()?;
    microphone.request_start()?;
    Ok(vec![
        Stream { _open: microphone },
        Stream { _open: speaker },
    ])
}

fn builder(direction: AudioDirection) -> Result<AudioStreamBuilder, AudioError> {
    Ok(AudioStreamBuilder::new()?
        .direction(direction)
        .performance_mode(AudioPerformanceMode::LowLatency)
        .format(AudioFormat::PCM_Float)
        .channel_count(1)
        .sample_rate(RATE as i32))
}
