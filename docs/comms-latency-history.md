# Bruisecord comms latency — test history

> The permanent, tagged record of Bruisecord voice-latency testing across **browser, Windows app and
> Android**. Git tag: `comms-latency-tests`. Full design context is in `docs/rust-comms-design.md` §3;
> the test program is in `src/bruisecord-comms/voice-test/`; run/build steps are in
> `src/bruisecord-comms/README.md`.
> Last updated: 2026-12-26.

## What is measured

`voice-test/` measures one-way voice delay between two people using a native sound engine: 5 ms Opus
packets in low-delay mode and a jitter buffer that waits only as long as recent packets needed. Three
clients have been measured against it:

| Client | Audio path |
|---|---|
| Browser (Chromium) | WebRTC + the browser audio stack |
| Windows app | native engine (WASAPI) |
| Android app | native engine (AAudio) |

Method: one-way delay is half of a round trip in which the far side plays every beep back. Loopback
unless stated. These figures **exclude microphone and speaker** (see caveats).

## Results

### One-way delay (median)

| Between | Delay (ms) | Conditions |
|---|---|---|
| Two browsers (Chromium) | 59 | loopback |
| Windows app and browser | 35 | loopback |
| Two Windows apps | 12 | loopback |
| Two Android phones | 20 | home network, owner's test 2026-12-26 (one run) |

### Native engine under a simulated network

| Condition | Delay (ms) | Sound made up |
|---|---|---|
| No trouble | 12.5 | 0% |
| Up to 5 ms jitter per hop | 22 | 0.9% |
| Up to 20 ms jitter per hop | 50 | 0.8% |
| 1% loss per hop | 12.5 | 2.3% |

### Context — comms SFU against LiveKit (M1 benchmark, `/dev/bench`)

Same machine, Chromium 156, loopback, one talker and one listener, 20 connections per row, taken
2026-12-26. "Latency" runs from a sound entering WebRTC to the same sound leaving the listener's
decoder, so it covers framing, encoding, network, server and jitter buffer — not the microphone or
speaker.

| Median, with the middle half (ms) | Audio latency | Click to first sound |
|---|---|---|
| LiveKit | 89 (82–95) | 107 (106–113) |
| **Comms** | **61 (58–65)** | 108 (97–114) |

## Caveats

- **Sound hardware adds delay.** On the development PC Windows hands over sound every 10 ms (shared
  mode; the driver offers nothing shorter). That suggests **20–30 ms more** for microphone and speaker
  together (estimate), so real mouth-to-ear is roughly **30–45 ms** app-to-app and higher for a browser.
- **Bandwidth:** about **160 kbit/s per voice** at 5 ms packets, mostly packet headers (estimate).
- **Missing compared with a browser:** echo cancellation, noise reduction and volume levelling.
- **Not tested:** conversation quality with real microphones, a second computer, and calls over the
  internet.
- **The Android figure is a single run** (owner, 2026-12-26, two phones, home network). It needs
  repeating before it is treated as settled.

## Where each piece lives

| Artifact | Location | Committed |
|---|---|---|
| `voice-test/` prototype (engine, web page, 6-char keys, Windows app) | `src/bruisecord-comms/voice-test/` | `2bbc14f` |
| Latency findings (§3: 59 / 35 / 12 ms + jitter and loss) | `docs/rust-comms-design.md` | `2bbc14f` |
| Android result (20 ms, two phones) | `docs/rust-comms-design.md` §3 | `5c7ba7d` |
| Android port (AAudio engine, JNI bridge, APK build) | `voice-test/android/`, `src/android.rs`, `src/client.rs`, `build-apk.ps1` | **uncommitted** — senior developer's track |
| Run and build steps (Windows app, Android APK) | `src/bruisecord-comms/README.md` | being updated |

## Open decision

- **D5** (`// DECISION-NEEDED:` in `docs/rust-comms-design.md`): should the desktop app (ADR-013, a
  WebView2 shell) get a native sound engine — about 12 ms of delay instead of about 60? The figures
  above are the case for it. **Blocked on** the owner's two-computer and phone measurements. Deciding
  it changes ADR-013.

## How to reproduce

```powershell
cd src/bruisecord-comms/voice-test
cargo build --release
cargo run --release          # prints an address; open it on both devices (same network)
cargo run --release -- bench # measures the sound engine alone, about 75 seconds
cargo test -- --ignored      # checks the default microphone and speakers without recording
./build-apk.ps1              # Android APK: needs JAVA_HOME, ANDROID_HOME with an NDK,
                             # and rustup target add aarch64-linux-android
```

A phone's browser can run the measurement but **not** the microphone (browsers only allow that on
HTTPS). The Android app has no such limit.