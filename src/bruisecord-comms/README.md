# Bruisecord comms

Audio-only voice server (WebRTC SFU) for Bruisecord. The design, protocol and milestones are in
[docs/rust-comms-design.md](../../docs/rust-comms-design.md).

## Run

It needs no database, Redis or Docker service. In PowerShell, from this folder:

```powershell
$env:COMMS_API_KEY = 'devkey'; $env:COMMS_API_SECRET = 'secret'; $env:COMMS_DEV_PAGE = 'true'
cargo run --release
```

The key and secret must match the API's `LiveKit:ApiKey` and `LiveKit:ApiSecret`; those above are
the public LiveKit dev values.

To try it, open <http://127.0.0.1:7890/dev> in two tabs and join each with its own token:

```powershell
cargo run --release -- token test-room ann
```

Choose "test tone" to run without a microphone.

To compare latency and join time with LiveKit, start LiveKit from `deploy/compose.dev.yml`, install the web
client's packages, and open <http://127.0.0.1:7890/dev/bench>. A run takes about two minutes. It needs
`COMMS_DEV_PAGE=true` and the server started from this folder.

| Variable | Default | |
|---|---|---|
| `COMMS_API_KEY`, `COMMS_API_SECRET` | required | Verify voice tokens |
| `COMMS_HTTP_ADDR` | `127.0.0.1:7890` | Signaling and `/health` (TCP) |
| `COMMS_MEDIA_ADDRS` | `127.0.0.1:7891` | Media (UDP). Comma-separated; use `bind@advertised` behind NAT or Docker |
| `COMMS_MAX_PARTICIPANTS` | `20` | Per voice channel, 2-50 |
| `COMMS_DEV_PAGE` | `false` | Serve the `/dev` test page and `/dev/bench` |
| `RUST_LOG` | `warn,bruisecord_comms=info,str0m::format=error` | Log filter |

For other devices on the LAN, add this machine's address:
`COMMS_MEDIA_ADDRS=127.0.0.1:7891,192.168.1.222:7891`. Browsers only allow a microphone on
`localhost` or HTTPS.

## Voice delay test

`voice-test/` is a separate small program for measuring voice delay between two people. One gets a 6-character
key, the other enters it, and both see the delay. It has its own voice server, so nothing else needs to run.

```powershell
cd voice-test
cargo build --release
cargo run --release
```

Open the address it prints on both devices. Both must be on the same network as this computer, and Windows may ask
to allow the program through the firewall. The page also offers the Windows app, which has much less delay than a
browser. The app is unsigned, so Windows may warn before running it.

To offer the Android app as well, build it once with PowerShell 7. It needs `JAVA_HOME`, `ANDROID_HOME` with an NDK,
and `rustup target add aarch64-linux-android`:

```powershell
./build-apk.ps1
```

On the phone, download it from the page, allow the browser to install apps, then go back to the page and tap "open the
app", which fills in the server's address. It needs Android 9 or later and a 64-bit phone.

- `cargo run --release -- --local` serves this computer only.
- `cargo run --release -- bench` measures the app's sound engine by itself, in about 75 seconds.
- In a phone's browser the measurement works, but the microphone doesn't, because browsers only allow that on HTTPS.
  The Android app has no such limit.
- `cargo test -- --ignored` checks the default microphone and speakers without recording.

## Test

```powershell
cargo test
```

One test waits 15 seconds for a real network timeout.

### Windows setup

The `windows-gnu` Rust toolchain needs MinGW-w64 on `PATH`. Without it, builds fail with
`error calling dlltool`. Install it once, then open a new terminal:

```powershell
scoop install mingw
```
