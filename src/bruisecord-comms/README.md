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

| Variable | Default | |
|---|---|---|
| `COMMS_API_KEY`, `COMMS_API_SECRET` | required | Verify voice tokens |
| `COMMS_HTTP_ADDR` | `127.0.0.1:7890` | Signaling and `/health` (TCP) |
| `COMMS_MEDIA_ADDRS` | `127.0.0.1:7891` | Media (UDP). Comma-separated; use `bind@advertised` behind NAT or Docker |
| `COMMS_MAX_PARTICIPANTS` | `20` | Per voice channel, 2-50 |
| `COMMS_DEV_PAGE` | `false` | Serve the `/dev` test page |
| `RUST_LOG` | `warn,bruisecord_comms=info,str0m::format=error` | Log filter |

For other devices on the LAN, add this machine's address:
`COMMS_MEDIA_ADDRS=127.0.0.1:7891,192.168.1.222:7891`. Browsers only allow a microphone on
`localhost` or HTTPS.

## Test

```powershell
cargo test
```

One test waits 15 seconds for a real network timeout.

### Windows without MinGW

If the build fails with `error calling dlltool`, use the wrapper in place of `cargo`:

```powershell
pwsh tools/windows-gnu/cargo.ps1 test
```
