# Bruisecord comms: Rust voice service design

> Author: Claude Opus 5.6 (Senior Developer, Rust comms). Written 2026-12-25 22:25, updated for M1 2026-12-26 00:04.
> Brief: `docs/rust-comms-task.md`. Code: `src/bruisecord-comms/`.
> Status: M0 and M1 are implemented. Tests pass on Windows and Linux, and it works in Chromium. The CI job is in §8.

## 1. Summary

The service is a small audio-only **SFU**: each browser sends one encrypted Opus stream over WebRTC,
and the server forwards it to everyone else in the room without decoding it. It is one Rust process
with one HTTP port and one UDP port, and has no database.

- **It accepts the voice tokens the API already mints.** M0 needed no change to the API, the web client or LiveKit.
- **Nobody joining or leaving causes a renegotiation.** Browsers offer every audio line up front.
- **Audio latency is lower than LiveKit's, and joining is as fast.** On loopback, median latency was 61 ms against
  89 ms, and time to first audio was level (§3). About 11 ms of that gain is a client setting, not the server.
- **Calls survive network trouble.** Audio returned within 1.2 s of every simulated outage (§4).

### Decisions needed

| # | Question | Status |
|---|---|---|
| D1 | Bible ADR-015 and Q11 say v1 stays on LiveKit and a Rust SFU waits for a scale trigger. This project starts it now. Should the bible be amended? | **Resolved (bible v1.10):** amended — §1/§3.2/§3.3 aligned with revised ADR-015, Q11 closed |
| D2 | Phase 3 needs camera and screen share, and this service is audio-only. After cutover, does LiveKit stay for video, or does comms grow video? | **Resolved (bible v1.10):** coexist — comms is audio-only; LiveKit keeps video/screen share |
| D3 | M2 needs the token response to say which backend to use (§6). That changes a bible §6.3 contract. | **Resolved (bible v1.10):** additive — token + `voice.moved` gain `backend` (§6.3, §8.2) |
| D4 | In production, should comms have its own key and secret? Sharing LiveKit's means a token for one also works on the other. | **Resolved (bible v1.10):** yes — separate `Comms__ApiKey`/`Comms__ApiSecret`; dev/CI falls back to LiveKit keys (§12.4) |
| D5 | `// DECISION-NEEDED:` ADR-013 plans the desktop app as a WebView2 shell. Should it get a native sound engine, for about 12 ms of delay instead of 60 (§3)? | Only the `voice-test/` prototype exists |

## 2. Architecture

```
 Browser ── WebSocket :7890 ──▶ connection task ── join / mute / leave ──▶ ┌────────────┐
    │       (token, SDP, events)   (one each)  ◀──── room events ───────── │ media task │
    └────── UDP :7891 (ICE, DTLS, SRTP) ─────────────────────────────────▶ │  (single)  │
                                                                           └────────────┘
```

| Module | Responsibility |
|---|---|
| `server.rs` | HTTP, WebSocket, timeouts and rate limits |
| `auth.rs` | Token verification |
| `negotiate.rs` | SDP offer to answer |
| `engine.rs` | Rooms, slots and forwarding. No I/O and no clock |
| `rebase.rs` | Continuous RTP numbering per listener |
| `media.rs` | UDP sockets and timers around the engine |

**Slots.** The browser offers one `sendonly` line for its microphone and one `recvonly` line (a *slot*) for
each possible other participant: 19 for a 20-person room. The server assigns each speaker a slot per listener
and announces it as `mid`.

**Rebasing.** A slot is one long-lived RTP stream that carries different speakers over time. Sequence numbers
and timestamps are shifted so a new speaker, or an unmute, doesn't look like packet loss. Real loss stays
visible, because the browser's concealment and Opus FEC depend on seeing it.

**One media task.** All rooms share one task and there are no locks. If it stops, the process exits, so a
supervisor can restart it instead of leaving calls silent. Splitting by room is possible later if load needs it.

### Rejected alternatives

| Alternative | Why not |
|---|---|
| WebSocket + Opus relay | TCP stalls all audio behind one lost packet. We would also have to write our own jitter buffer, loss concealment and clock-drift handling |
| WebTransport | Avoids the TCP stall, but still needs our own jitter buffer and playout |
| Peer-to-peer mesh | Upload grows with every participant, and peers see each other's IP addresses (bible §3.1) |
| Server-side mixing (MCU) | Decoding and re-encoding adds delay and CPU, and loses per-user volume (bible §6.5) |
| `webrtc-rs` | A full async peer-connection stack. `str0m` does no I/O itself, which gives direct control over forwarding and makes the engine testable |
| `mediasoup` | Its core is a C++ worker, which the dev machine can't build |

## 3. Latency

Target: under 150 ms from microphone to speaker on a LAN.

| Hop | Budget (ms) | Basis |
|---|---|---|
| Capture and browser audio processing | 10-30 | Estimate |
| Opus framing (20 ms packets) and encoding | 20-25 | Packet length, plus estimated encoding time |
| Network, up and down | 1-4 | Estimate for LAN Wi-Fi |
| Server forwarding | < 1 with a few speakers | Estimate; see the load test below |
| Jitter buffer and decoding | 20-60 | Estimate; adapts to the network |
| Playback device | 10-30 | Estimate; Bluetooth adds 100 or more |
| **Total** | **about 60-150** | |

### Measured against LiveKit

`/dev/bench` runs this comparison, and the README explains how. Same machine, same browser (Chromium 156), loopback,
one talker and one listener, 20 connections per row, taking turns, on 2026-12-26. "Latency" runs from a sound entering
WebRTC to the same sound leaving the listener's decoder, so it covers framing, encoding, network, server and jitter
buffer. It leaves out the microphone and speaker.

| Median, with the middle half (ms) | Audio latency | Click to first sound |
|---|---|---|
| LiveKit | 89 (82-95) | 107 (106-113) |
| **Comms** | **61 (58-65)** | **108 (97-114)** |
| Comms, with the browser's default 20 ms packets | 72 (68-78) | 110 (105-116) |

- **Runs vary by about 10 ms.** Two earlier 20-connection runs gave LiveKit 82 and 82, and comms with 20 ms packets 70 and 64.
  The order never changed.
- **LiveKit ran in Docker and comms ran natively**, so part of the gap may be Docker's networking.
- **Join times leave out** the API token request and opening the microphone, which both backends share.
- This replaces M0's figures, which came from only two connections per backend and showed no clear difference.

**Client tuning.** The client asks for 10 ms packets instead of 20 ms. That costs about 20 kbit/s more per voice. With
simulated jitter of up to 40 ms and 3% loss on each hop, it concealed about as much audio as the default. Asking for a
minimal jitter buffer (`jitterBufferTarget = 0`) changed nothing measurable, so it isn't used.

**A bug the first comparison helped find:** every forwarded packet waited for the next timer tick, up to 15.6 ms on
Windows. `tests/engine.rs` now fails if forwarding ever depends on a timer.

Load test, 20 people all talking at once on one machine (about 19,000 packets per second out, release build):
median 1.4 ms, p95 2.6 ms from one test client's send to another's receive. All 20 clients send in bursts and share
the machine with the server, so this mostly measures queueing. With 10 ms packets (about 38,000 per second), p95 is about 4 ms.
On Linux with 20 ms packets, p95 is about 0.5 ms, even in a debug build limited to 2 CPU cores.

### What makes joining quick

1. The WebSocket opens while the browser prepares its offer, and joining takes one message each way.
2. The server is ICE-lite with known addresses, so there are no candidates to gather or trickle.
3. The microphone attaches when it is ready, so a slow device or permission prompt doesn't delay hearing others.
4. For M2: request the token when the user hovers over or focuses a channel, before they click.

### A native sound engine

Added 2026-12-26 11:07. The planned desktop app (ADR-013) is a WebView2 shell, so it should have the browser's delay.
`voice-test/` measures what a native engine would do instead: 5 ms Opus packets in low-delay mode, and a jitter buffer
that waits only as long as recent packets needed. The server needed no change.

One-way delay on loopback, as half of a round trip in which the far side plays every beep back. Same scope as the
table above: no microphone or speaker.

| Between | Median (ms) |
|---|---|
| Two browsers (Chromium) | 59 |
| Windows app and browser | 35 |
| Two Windows apps | 12 |

| Native engine, simulated network | Median (ms) | Sound made up |
|---|---|---|
| No trouble | 12.5 | 0% |
| Up to 5 ms jitter per hop | 22 | 0.9% |
| Up to 20 ms jitter per hop | 50 | 0.8% |
| 1% loss per hop | 12.5 | 2.3% |

- **Sound hardware adds to this.** On the development PC, Windows hands over sound every 10 ms, and its driver offers
  nothing shorter in shared mode. That suggests 20 to 30 ms more for microphone and speaker together (estimate).
- **It costs bandwidth:** about 160 kbit/s per voice at 5 ms packets, mostly packet headers (estimate).
- **Missing compared with a browser:** echo cancellation, noise reduction and volume levelling.
- **Not tested:** conversation quality with real microphones, a second computer, and calls over the internet.
- **Android uses the same engine** (added 2026-12-26 12:38): only sound input and output (AAudio), and one
  screen, are Android code. In the owner's first test
  on 2026-12-26, two Android phones measured 20 ms over the home network (one run, reported by the owner).
- `// DECISION-NEEDED:` (D5) Should the desktop app get a native sound engine? That changes ADR-013.

## 4. Protocol

`GET /v1/voice` upgrades to a WebSocket carrying JSON text messages. `protocol.rs` tests pin the format.

**Client to server**

| Message | Notes |
|---|---|
| `{"type":"join","token":"…","sdp":"…","muted":false}` | First message, within 10 s. `muted` is optional |
| `{"type":"mute","muted":true}` | The server also stops forwarding the audio |
| `{"type":"leave"}` | Closing the socket normally does the same. Losing it doesn't: see Reconnecting |

**Server to client**

| Message | Notes |
|---|---|
| `{"type":"joined","room":"…","id":"…","sdp":"…","participants":[…]}` | Reply to `join`; `sdp` is the answer |
| `{"type":"participant.joined","participant":{…}}` | |
| `{"type":"participant.updated","id":"…","muted":true}` | |
| `{"type":"participant.left","id":"…"}` | |
| `{"type":"error","code":"…","message":"…"}` | Always last; the socket then closes |

A participant is `{"id":"<userId>","muted":false,"mid":"3"}`. `mid` is the *receiving* browser's line that
carries that person, or `null` if the receiver may not subscribe. Clients resolve names from ids, as they do now.

Error codes: `bad_request`, `bad_offer`, `unauthorized`, `forbidden`, `room_full`, `rate_limited`,
`join_timeout`, `replaced`, `media_lost`, `internal`.

`GET /health` returns `{"status":"ok","maxParticipants":20,"rooms":1,"participants":2}`.

**Media.** Opus only, over SRTP. The offer needs exactly one sending audio line and at least
`maxParticipants - 1` receive-only lines.

**Reconnecting.** To reconnect, a client joins again with a new peer connection. There is no separate resume message.

- **The server holds the seat for 15 s** after signaling drops without a goodbye (no `leave`, and no close code 1000,
  1001 or 1005). Audio keeps flowing meanwhile if the network allows. Dead media is also given up after 15 s.
- **Joining the same room takes over the seat.** Others get no message, unless the mute state changed, and hear the
  new connection on the same line. The old connection, if still open, gets `replaced`.
- **The client reconnects** when the WebSocket closes or the peer connection reports `disconnected` or `failed`. It
  keeps the old connection playing until the new one is ready, and goes back to it if it recovers first. It gives up
  after 30 s (bible §6.3).
- **Errors that end the call:** `bad_request`, `bad_offer`, `unauthorized`, `forbidden`, `room_full`, `rate_limited` and
  `replaced`. Retrying on `replaced` would make two tabs fight over the seat. The rest are retried.
- **Each attempt needs a valid token.** M2 should cache one and renew it before it expires, so reconnecting
  doesn't wait for the API.

**Speaking indicators** need no messages. The server passes on the loudness each browser attaches to its packets, and
listeners read it with `getSynchronizationSources()`, in step with playback. The user's own ring stays local (bible §6.5).

`src/dev/client.js` is the reference client for all of this. M2 ports it to the web app.

## 5. Authentication

1. The browser calls `POST /api/voice/{channelId}/token`, as today. The API checks membership.
2. The browser sends that token in `join`, never in the URL, so it stays out of access logs.
3. Comms checks the HS256 signature, issuer (`LiveKit:ApiKey`), `exp` and `nbf` with 30 s leeway, and `roomJoin`.
4. `video.room` is the channel, `sub` is the user, and `canPublish` and `canSubscribe` are enforced. Missing grants count as denied.

The API's own login JWT is not accepted, because it says who someone is but not which channels they may enter.
A token is only checked at join, so removing someone mid-call needs M4.

**One voice channel per user** (bible §6.3): a second join by the same user replaces the first, in any room.

## 6. Running alongside LiveKit

1. **M0-M1:** separate ports, and nothing in the product points at comms.
2. **M2:** the API returns a backend and URL with the token, chosen by configuration that defaults to LiveKit
   (D3). The web client gets a comms implementation behind the interface the voice store uses. **Everyone in a
   channel must use the same backend**, or they won't hear each other, so the choice belongs on the server.
3. **M5:** comms becomes the default. Rolling back is a configuration change, and LiveKit stays deployed.

## 7. Milestones

| | Scope | Accepted when |
|---|---|---|
| **M0** (done) | Join, forward, mute, leave, auth, limits, test page | `cargo test` passes; two browser tabs hear each other |
| **M1** (done, except running CI) | Repo benchmark against LiveKit; client latency tuning; speaking indicators; reconnect within a grace period; tests with packet loss and jitter; CI job | Median latency and first audio no worse than LiveKit over 20 or more connections; audio returns within 2 s of a network drop |
| **M2** | Web client and API support behind configuration (D3) | Existing voice features work on both backends; LiveKit remains the default |
| **M3** | Internet use: container image, Caddy route, TURN or ICE over TCP, 30-minute soak | 5 people for 30 minutes, including one on a network that blocks UDP |
| **M4** | Server mute and disconnect, called by the API; leave notifications to the API | Moderation takes effect within 1 s; no ghost participants after 30 s |
| **M5** | Cutover, needing D1 and D2 | A week of daily use with no reason to roll back |

Test commands: `cargo test` for every milestone, plus the benchmark from M1 and `pnpm run test:unit` from M2.

## 8. Testing

- **Unit tests** cover configuration, tokens (including the exact shape the API mints), message formats and rebasing.
- **`tests/voice.rs`** runs the real service with clients that use real WebSockets, UDP, ICE, DTLS and SRTP. It covers
  slot assignment and reuse, mute enforcement, room isolation, grants, rejected joins, full rooms, replacement,
  message floods, a dead network path, and a 20-person room. For M1 it adds taking over a seat, losing signaling, a
  4-second outage, and 5% loss with 30 ms jitter in each direction (`tests/common/network.rs` simulates the network).
- **`tests/engine.rs`** drives the engine in virtual time, to prove audio is forwarded without waiting for a timer
  and that a lost seat is held for the grace period and no longer.
- **Browser test:** open `/dev` in two tabs with "test tone" selected, so no microphone is needed.
  `window.bruisecordTest.people()` returns each participant's mute state and whether they are speaking, `.state()` the
  call state, and `.timings()` the join timings.
- **Checked by hand in Chromium for M1:** a cut WebSocket, outages of 3, 10 and 20 s, and a server restart. Audio returned
  0.1 to 1.2 s after the network did.

Run commands, ports and settings are in `src/bruisecord-comms/README.md`. No compose services are needed,
except LiveKit for the benchmark.

**CI job**, for the orchestrator to add to `.github/workflows/ci.yml`:

```yaml
  comms:
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: src/bruisecord-comms
    steps:
      - uses: actions/checkout@v4
      - run: rustup toolchain install stable --profile minimal --component rustfmt,clippy
      - run: cargo fmt --check
      - run: cargo clippy --locked --all-targets -- -D warnings
      - run: cargo test --locked
```

## 9. Known limits

- **An outage longer than 15 s shows as leaving and joining** to everyone else. The call itself still comes back.
- **A dead network path takes about 15 s to detect**, within the 30 s in bible §6.3.
- **UDP only.** Networks that block UDP can't connect until M3.
- **Firefox and Safari are untested.** Firefox may refuse loopback media; use the LAN address there.
- **Crypto differs by platform:** Windows' own API in development, `aws-lc-rs` on Linux. Passing on
  one doesn't prove the other works, so CI must run the full tests on Linux. They last passed there on 2026-12-26
  (Debian 12, Rust 1.100.1), run in a container.
