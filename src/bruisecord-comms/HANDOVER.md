# Bruisecord comms: handover

> Written 2026-12-26 15:25 by Claude Opus 5.6 (Senior Developer, Rust comms), on top of commit `555d734`.
> Covers the voice server, the native voice engine, the Windows and Android apps, the latency tests and the uncommitted work.

## Where things stand

- **The Bruisecord product hasn't changed.** It is still a website that uses LiveKit. Nothing in the API or web app
  points at our voice server.
- **The voice server is ready for a trial** on a local network (M0 and M1 are done).
- **The 20 ms engine works, but only in a two-person test program.** The Windows and Android "apps" are that test
  program. The real Bruisecord Windows and Android apps haven't been started.
- **The Android work is finished and tested as a prototype, but isn't committed.**
- **Next:** the owner asked on 2026-12-26 to keep the 20 ms engine and put it in the app. Which app comes first is
  still open (see Decisions).

| Part | Status |
|---|---|
| Voice server | Done for local networks. Committed |
| Voice engine | Working prototype for two people. Partly uncommitted |
| Windows test app | Working. Its latest changes are uncommitted |
| Android test app | Working on the owner's phones. Uncommitted |
| Real Windows app (`.exe`, ADR-013) | Not started |
| Real Android app (ADR-014) | Not started |
| Voice server in the API and website (M2) | Not started, on hold |

## Voice server

An audio-only server in Rust that passes each person's sound to the others. Design: `docs/rust-comms-design.md`.

**Complete:** joining, forwarding, mute, permissions, limits, speaking indicators, reconnecting within 15 s, a test page
and a benchmark against LiveKit.

**Left:** M2 (API and website), M3 (internet use), M4 (moderation) and M5 (switching over). It only works over UDP, and
hasn't been tested over the internet, or in Firefox or Safari.

## Voice engine

In `voice-test/src/`. It sends 5 ms Opus packets and waits only as long as recent packets needed. Windows and Android
share everything except sound input and output: `devices.rs` (WASAPI) and `android.rs` (AAudio).

**Left before it can go in a real app:**

- **More than one other person.** It has one playback buffer, so it can't play several speakers at once.
- **Encrypted connections.** It accepts only `ws://`, so it can't join a server over HTTPS.
- **Reconnecting** after a dropped connection. The server supports this, but the engine doesn't.
- **Mute, volume per person, device choice and speaking indicators.**
- **Echo cancellation, noise reduction and volume levelling on Windows.** On Android it asks for the phone's own echo
  cancellation, and how well that works is unknown.
- **A library an app can call.** Today it is part of the test program.

## Windows test app

A console program, downloaded from the test page, that knows the server's address from its file name.

**Complete:** getting or entering a key, measuring, and talking. After its code was reorganised to share with Android,
two copies on one PC still measured 12 ms.

**Not tested:** talking with real microphones, a second PC, and Windows' warning about unsigned programs on another PC.

## Android test app

One screen that does the same. It needs Android 9 or later and a 64-bit phone. `build-apk.ps1` builds and signs it, and
the test page offers it for download.

**Complete:** building, downloading, installing and measuring. The owner measured 20 ms between two phones.

**Not reported or tested:** talking with the microphone, sound through Bluetooth, and staying connected in the
background. The phone models weren't recorded.

**Known problem:** one failed check with the test page ends the whole test with "Can't reach the test page". A short
Wi-Fi drop is enough. The cause is `Remote::wait` in `client.rs`, which should retry. The Windows app shares this code.

**Signing key:** `voice-test/android/test-key.jks` exists only on the development PC and is left out of git on purpose.
Losing it means uninstalling the app before installing a newer build. It is for testing only. A released app needs its
own key, kept somewhere safe.

## Latency tests

The full record is `docs/comms-latency-history.md`. All figures are one way and leave out the microphone and speaker.

| Between | Median (ms) | Where |
|---|---|---|
| Two Windows apps | 12 | One PC |
| **Two Android phones** | **20** | Home network, one run, reported by the owner |
| Windows app and browser | 35 | One PC |
| Two browsers | 59 | One PC |

A separate benchmark on one PC gave LiveKit 89 ms and our server 61 ms, both in a browser.

- **20 ms is not what people will hear.** Microphones and speakers add an estimated 20 to 30 ms on the development PC, and
  that has never been measured, on a PC or a phone.
- **The Android figure needs repeating**, including further from the router.
- **A poor network raises the delay.** With up to 20 ms of simulated jitter each way, the engine needed 50 ms.
- **A browser can't use this engine.** People on the website will stay near 60 ms.

## Uncommitted changes

`main` matches `origin/main`. Everything below is on the development PC only, and is ready to commit.

| Files | Change |
|---|---|
| `HANDOVER.md` | New: this record |
| `README.md` | How to build and install the Android app |
| `voice-test/src/client.rs` | New: the test steps both apps share |
| `voice-test/src/android.rs`, `voice-test/android/` | New: the Android app |
| `voice-test/build-apk.ps1` | New: builds and signs the APK |
| `voice-test/src/bin/app.rs` | Uses the shared steps |
| `voice-test/src/site.rs`, `src/page.html`, `src/bin/server.rs` | Windows and Android downloads on the page |
| `voice-test/src/lib.rs`, `Cargo.toml`, `Cargo.lock`, `.gitignore` | Android support |

**Don't commit** `voice-test/android/test-key.jks`, `voice-test/target/` (both already ignored) or `graphify-out/`, which
isn't part of this work and isn't ignored.

**Checked on 2026-12-26 with these changes:**

| Check | Windows | Linux (container) |
|---|---|---|
| Formatting and lint, both crates | Pass | Pass |
| Voice server tests | 36 pass | 36 pass |
| Voice test program tests | 12 pass, 1 skipped (needs sound hardware) | 12 pass |

The APK is newer than all of its source files, and its signature is valid. No automated test covers the Android screen
or its sound input and output.

**CI doesn't build or test any Rust code.** Its green runs say nothing about this work. The job to add is in §8 of the
design doc. It covers the voice server only, so `voice-test/` needs the same steps.

## Decisions needed

| # | Question | Recommendation |
|---|---|---|
| 1 | Which app gets the 20 ms engine first: Windows or Android? Or connect only the website for now, at about 60 ms? | **Windows.** It can reuse the website's screens, while Android's must be built from scratch |
| 2 | D5: should the desktop app have its own sound engine? This changes ADR-013. | **Yes.** The owner's request points this way, but it hasn't been recorded in the bible. The bible was waiting for a two-computer test, which hasn't been done |
| 3 | Should M2 start? It was on hold, but every option in question 1 needs it. | **Yes**, with LiveKit staying the default |
| 4 | Who changes the API and website for M2? They are outside the comms workspace. | The orchestrator should decide |
| 5 | ADR-014 plans the Android app in React Native with LiveKit's kit. Does our engine replace that for voice? | Decide before Android starts |

## Suggested order

1. Commit the changes above, and add the CI job for both crates.
2. Repeat the phone test, try talking on it, and test a second PC.
3. Record decisions 1 to 3.
4. Do M2, so the app can use our server.
5. Turn the engine into a library with the missing features above, then build it into the chosen app.
6. Do M3 before anyone uses it over the internet.

## Working on it

Build, run and test steps are in `README.md`.

- **The test server locks its own program file.** Stop it with Ctrl+C before rebuilding, then start it again to see changes.
- **The Android device `cm16` on the development PC is its CPU cooler's screen.** Never install on it. With `adb`, always
  name the phone with `-s`.
