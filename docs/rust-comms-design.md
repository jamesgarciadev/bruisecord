# Bruisecord comms: Rust voice service design

> Author: Claude Opus 5.6 (Senior Developer, Rust comms). Written 2026-12-25 22:25.
> Brief: `docs/rust-comms-task.md`. Code: `src/bruisecord-comms/`.
> Status: M0 is implemented and tested on Windows and in Chromium. It has not been built on Linux yet.

## 1. Summary

The service is a small audio-only **SFU**: each browser sends one encrypted Opus stream over WebRTC,
and the server forwards it to everyone else in the room without decoding it. It is one Rust process
with one HTTP port and one UDP port, and has no database.

- **It accepts the voice tokens the API already mints.** M0 needed no change to the API, the web client or LiveKit.
- **Nobody joining or leaving causes a renegotiation.** Browsers offer every audio line up front.
- **M0 is as fast as LiveKit, not faster.** On loopback I could measure no real difference in latency or in
  time to first audio (§3). Most of the delay is inside the browser, so changing the server alone won't make
  voice feel faster. The remaining gains are in the client.

### Decisions needed

| # | Question | Until decided |
|---|---|---|
| D1 | `// DECISION-NEEDED:` Bible ADR-015 and Q11 say v1 stays on LiveKit and a Rust SFU waits for a scale trigger. This project starts it now. Should the bible be amended? | Built alongside LiveKit; nothing depends on it |
| D2 | `// DECISION-NEEDED:` Phase 3 needs camera and screen share, and this service is audio-only. After cutover, does LiveKit stay for video, or does comms grow video? | Audio-only; LiveKit keeps video |
| D3 | `// DECISION-NEEDED:` M2 needs the token response to say which backend to use (§6). That changes a bible §6.3 contract. | Not changed |
| D4 | `// DECISION-NEEDED:` In production, should comms have its own key and secret? Sharing LiveKit's means a token for one also works on the other. | Shared, so existing tokens work |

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

Same machine, same browser (Chromium 156), loopback, one talker and one listener, on 2026-12-25. "Latency" runs
from the sample entering WebRTC to the same sample leaving the listener's decoder, so it covers framing,
encoding, network, server and jitter buffer. It leaves out the microphone and speaker.

| Median (ms) | LiveKit | Comms M0 | Comms, 10 ms packets and minimal jitter buffer requested |
|---|---|---|---|
| Latency, run 1, LiveKit first (24 pulses) | 75 | 64 | 69 |
| Latency, run 2, comms first (24 pulses) | 66 | 78 | - |
| Join to first audible sample, run 1 (8 joins) | 115 | 117 | 109 |
| Join to first audible sample, run 2 (8 joins) | 105 | 108 | - |

- **Treat these as equal.** Each latency figure comes from a single connection. Both backends land between 64
  and 78 ms depending on the connection, and which one came out ahead changed between runs.
- **LiveKit ran in Docker and comms ran natively**, so this is not a pure server comparison.
- **Join times leave out** the API token request and opening the microphone, which both backends share.
- The benchmark page was temporary and isn't in the repo. M1 adds a permanent one.

**A bug this comparison helped find:** the first M0 build measured 78 and 83 ms. Every forwarded packet waited for the
next timer tick, up to 15.6 ms on Windows. `tests/engine.rs` now fails if forwarding ever depends on a timer.

Load test, 20 people all talking at once on one machine (about 19,000 packets per second out, release build):
median 1.4 ms, p95 2.6 ms from one test client's send to another's receive. All 20 clients send in bursts and share
the machine with the server, so this mostly measures queueing.

### What makes joining quick

1. The WebSocket opens while the browser prepares its offer, and joining takes one message each way.
2. The server is ICE-lite with known addresses, so there are no candidates to gather or trickle.
3. The microphone attaches when it is ready, so a slow device or permission prompt doesn't delay hearing others.
4. For M2: request the token when the user hovers over or focuses a channel, before they click.

## 4. Protocol

`GET /v1/voice` upgrades to a WebSocket carrying JSON text messages. `protocol.rs` tests pin the format.

**Client to server**

| Message | Notes |
|---|---|
| `{"type":"join","token":"…","sdp":"…","muted":false}` | First message, within 10 s. `muted` is optional |
| `{"type":"mute","muted":true}` | The server also stops forwarding the audio |
| `{"type":"leave"}` | Closing the socket does the same |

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
| **M1** | Repo benchmark against LiveKit; client latency tuning; speaking indicators; reconnect within a grace period; tests with packet loss and jitter; CI job | Median latency and first audio no worse than LiveKit over 20 or more connections; audio returns within 2 s of a network drop |
| **M2** | Web client and API support behind configuration (D3) | Existing voice features work on both backends; LiveKit remains the default |
| **M3** | Internet use: container image, Caddy route, TURN or ICE over TCP, 30-minute soak | 5 people for 30 minutes, including one on a network that blocks UDP |
| **M4** | Server mute and disconnect, called by the API; leave notifications to the API | Moderation takes effect within 1 s; no ghost participants after 30 s |
| **M5** | Cutover, needing D1 and D2 | A week of daily use with no reason to roll back |

Test commands: `cargo test` for every milestone, plus the benchmark from M1 and `pnpm run test:unit` from M2.

## 8. Testing

- **Unit tests** cover configuration, tokens (including the exact shape the API mints), message formats and rebasing.
- **`tests/voice.rs`** runs the real service with clients that use real WebSockets, UDP, ICE, DTLS and SRTP. It covers
  slot assignment and reuse, mute enforcement, room isolation, grants, rejected joins, full rooms, replacement,
  message floods, a dead network path, and a 20-person room.
- **`tests/engine.rs`** drives the engine in virtual time, to prove audio is forwarded without waiting for a timer.
- **Browser test:** open `/dev` in two tabs with "test tone" selected, so no microphone is needed.
  `window.bruisecordTest.heard()` returns each participant's mute state and received level, and `.timings()` returns join timings.

Run commands, ports and settings are in `src/bruisecord-comms/README.md`. No compose services are needed.

## 9. Known limits in M0

- **Losing the WebSocket ends the call**, even if media still works. Reconnecting is M1.
- **A dead network path takes about 15 s to detect**, within the 30 s in bible §6.3.
- **UDP only.** Networks that block UDP can't connect until M3.
- **Firefox and Safari are untested.** Firefox may refuse loopback media; use the LAN address there.
- **Crypto differs by platform:** Windows' own API in development, `aws-lc-rs` on Linux. The dev machine has no
  C compiler, which `aws-lc-rs` needs. CI must therefore run the full tests on Linux.
