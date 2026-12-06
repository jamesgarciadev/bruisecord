#!/usr/bin/env python3
"""lklisten — join a LiveKit room as a silent third participant ("DIAG-EAR") and measure
the ACTUAL audio levels arriving from each remote mic. This objectively answers "is device X
transmitting voice energy?" (TX side) without depending on any other device's speakers.

Usage: python3 listen.py [roomName] [--config <path to appsettings.Local.json>]

Log line prefixes (for grep/notify): LISTENER-CONNECTED, PARTICIPANT, AUDIO-SUB,
AUDIO-UNSUB, MUTE, UNMUTE, ACTIVE-SPEAKERS, SPEECH, LEVELS, LISTENER-END.
"""
import asyncio
import json
import math
import struct
import sys
import time
import uuid
from collections import deque
from pathlib import Path

import jwt
import livekit.rtc as rtc

DEFAULT_CFG = "/workspace/portfolio/bruisecord/apps/api/appsettings.Local.json"
SPEECH_RMS = 0.01  # avg RMS over the window above which we call it "speaking"


def log(msg: str) -> None:
    print(f"{time.strftime('%H:%M:%S')} {msg}", flush=True)


async def main() -> int:
    room_name = "BruiseMaker's Crib"
    cfg_path = DEFAULT_CFG
    args, i = sys.argv[1:], 0
    while i < len(args):
        if args[i] == "--config":
            cfg_path = args[i + 1]
            i += 2
        else:
            room_name = args[i]
            i += 1

    cfg = json.loads(Path(cfg_path).read_text())["LiveKit"]
    now = int(time.time())
    token = jwt.encode(
        {
            "iss": cfg["ApiKey"],
            "sub": "diag-listener",
            "exp": now + 3600,
            "nbf": now - 5,
            "jti": str(uuid.uuid4()),
            "video": {"room": room_name, "roomJoin": True, "name": "DIAG-EAR"},
        },
        cfg["ApiSecret"],
        algorithm="HS256",
    )

    # identity -> (AudioStream, deque[(t, rms)], peak)
    meters: dict[str, tuple] = {}
    tasks: list[asyncio.Task] = []

    def on_participant_connected(p) -> None:
        log(f"PARTICIPANT joined identity={p.identity} name='{p.name}'")

    def on_participant_disconnected(p) -> None:
        meters.pop(p.identity, None)
        log(f"PARTICIPANT left identity={p.identity}")

    SOURCE_NAMES = {0: "DEFAULT", 1: "UNDEFINED", 2: "CAMERA_OR_MIC_OLDNUM", 3: "MICROPHONE_NEWNUM"}

    def on_track_subscribed(track, publication, participant) -> None:
        src_raw = getattr(publication, "source", "?")
        src = f"{src_raw}({SOURCE_NAMES.get(src_raw if isinstance(src_raw, int) else -1, '?')})" 
        if track.kind == rtc.TrackKind.KIND_AUDIO:
            log(f"AUDIO-SUB identity={participant.identity} source={src}")
            stream = rtc.AudioStream.from_track(track=track, sample_rate=48000, num_channels=1)
            meters[participant.identity] = [stream, deque(maxlen=500), 0.0]
            tasks.append(asyncio.create_task(meter(participant.identity)))
        else:
            log(f"VIDEO-SUB identity={participant.identity} source={src}")

    def on_track_unsubscribed(track, publication, participant) -> None:
        meters.pop(participant.identity, None)
        log(f"AUDIO-UNSUB identity={participant.identity}")

    def on_muted(p, pub) -> None:
        log(f"MUTE identity={p.identity} source={getattr(pub, 'source', '?')}")

    def on_unmuted(p, pub) -> None:
        log(f"UNMUTE identity={p.identity} source={getattr(pub, 'source', '?')}")

    async def meter(identity: str) -> None:
        entry = meters.get(identity)
        if not entry:
            return
        stream, window, _peak = entry
        try:
            async for ev in stream:
                frame = ev.frame
                if frame is None or not frame.data:
                    continue
                data = bytes(frame.data)
                n = len(data) // 2
                if n == 0:
                    continue
                samples = struct.unpack(f"<{n}h", data)
                rms = math.sqrt(sum(s * s for s in samples) / n) / 32768.0
                peak = max(abs(s) for s in samples) / 32768.0
                window.append((time.time(), rms))
                entry[2] = max(entry[2], peak)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # stream closed (track unsubscribed, room left)
            log(f"METER-STOP identity={identity} err={e!r}")

    async def summarizer() -> None:
        while True:
            await asyncio.sleep(5)
            now_t = time.time()
            for identity in list(meters):
                entry = meters.get(identity)
                if not entry:
                    continue
                _stream, window, peak = entry
                recent = [r for t, r in window if now_t - t < 5]
                if not recent:
                    log(f"LEVELS identity={identity} avg_rms=0.000 (no frames yet) peak={peak:.3f}")
                    continue
                avg = sum(recent) / len(recent)
                tag = "SPEECH" if avg > SPEECH_RMS else "quiet"
                log(f"{tag} identity={identity} avg_rms={avg:.4f} peak_5s={peak:.3f}")

    room = rtc.Room()
    room.on("participant_connected", on_participant_connected)
    room.on("participant_disconnected", on_participant_disconnected)
    room.on("track_subscribed", on_track_subscribed)
    room.on("track_unsubscribed", on_track_unsubscribed)
    room.on("track_muted", on_muted)
    room.on("track_unmuted", on_unmuted)
    room.on(
        "active_speakers_changed",
        lambda sp: log(f"ACTIVE-SPEAKERS {[p.identity for p in sp]}"),
    )

    await room.connect(cfg["ServerUrl"], token)
    log(f"LISTENER-CONNECTED room='{room_name}' identity=diag-listener")

    tasks.append(asyncio.create_task(summarizer()))
    deadline = time.time() + 30 * 60
    while room.isconnected and time.time() < deadline:
        await asyncio.sleep(2)
    for t in tasks:
        t.cancel()
    try:
        await room.disconnect()
    except Exception:
        pass
    log("LISTENER-END")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
