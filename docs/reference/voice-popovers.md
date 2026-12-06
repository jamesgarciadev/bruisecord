# Voice popover references (external pattern references)

Saved 2026-12-06 from owner-provided screenshots (14:42 MPT). These are layout/UX
pattern references for Bruisecord's input/output quick-settings popovers
(`src/bruisecord-web/src/components/voice/VoiceDeviceMenu.vue`).

- `input-reference.png` — Input popover, top to bottom:
  1. **Input Device** row — bold white label, gray current-device value ("PD200X Podcast Microphone"), right chevron
  2. **Input Profile** row — bold white label, gray value ("Voice Isolation"), right chevron
  3. divider
  4. **Input Volume** — bold label + slider (indigo fill, round thumb, **no numeric readout**)
  5. **Input Level** — bold label + a row of ~30 thin vertical segment bars (**no numeric readout**)
  6. divider
  7. gear + **Voice Settings**
- `output-reference.png` — Output popover, three rows separated by thin dividers:
  1. **Output Device** — bold label, gray value ("Windows Default"), right chevron
  2. **Output Volume** — slider, indigo fill, round thumb ~70–75%, no numeric readout, no meter
  3. gear + **Voice Settings**

## Rules

- **Bible rule 7:** these images are pattern references only. Never copy assets,
  icons, fonts, or branding from them into the product — Bruisecord uses its own
  assets and WebAudio-synthesized cues.
- Documented implementation deviations (decisions, not drift):
  - "Input Profile" ships as **browser noise suppression** (Standard / Raw toggle),
    not ML "Voice Isolation" — no browser API exposes the latter; livekit-client's
    experimental `voiceIsolation` deferred pending browser support.
    `// DECISION-NEEDED:` is marked in `VoiceDeviceMenu.vue`.
  - Meter: 30 segments, green lit (`status-online`) up to ~87%, red (`danger`) above;
    unlit segments use the `composer` token.