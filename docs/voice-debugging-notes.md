# Voice debugging notes (LiveKit) — Dec 4 session 2: mute fix verified; camera controls + mobile audio unlock implemented, awaiting retest

## RESOLVED (Dec 4, session 2)

- Mute button / duplicate mic track: FIXED in commit 21e81ab. Verified server-side via lkdiag —
  both devices now publish exactly ONE MICROPHONE-tagged audio track each; mute state is
  reflected correctly on the server.
- Speaking indicator: works BOTH directions per James ("back and forth indicators work").
  ActiveSpeakersChanged DOES include local participants (his own name lights up when he speaks).

## IMPLEMENTED, AWAITING RETEST (Dec 4 session 2)

- Mobile can't hear web: server-side evidence shows his mic reaches the room (VAD fires from
  the phone's perspective), so this is a mobile PLAYBACK issue — almost certainly iOS/Android
  autoplay policy blocking play() on fresh sessions (desktop works because user activation /
  media-engagement has accumulated over long use). Fix in HomeView:
    * unlockAudio() runs during the Join click (user gesture) — resumes an AudioContext.
    * TrackSubscribed now calls el.play() explicitly; NotAllowedError -> soundLocked banner
      "Tap to enable sound" -> enableSound() retries play() on all attached tracks inside the
      tap's activation window (play() inside a user gesture always succeeds).
- Camera OFF by default + independent controls (James's explicit request): join publishes mic
  only; new "Turn camera on/off" button uses setTrackEnabled(Track.Source.Camera, ...); mute is
  fully independent — setMicrophoneEnabled(false) = complete silence to others.

## NEXT STEPS

1. James: refresh BOTH devices and rejoin. On the phone: if a speaker-off banner appears, tap
   it; also check the phone's media volume. Then test web -> mobile audio.
2. Verify mute + camera toggle on both devices (lkdiag shows track state: muted flag / CAMERA
   track presence).
3. If mobile still silent after unlock: check phone output device/volume; next suspect would be
   codec negotiation — but lkdiag shows both sides on audio/red, so unlikely.

---

## History — session 1 (Dec 3-4, ~02:35 UTC)

Symptoms originally reported by James while testing web + mobile in room "BruiseMaker's Crib":
1. Mobile can't hear anything from the web device.
2. Mute button "not working" on both devices.
3. Green speaking indicator "not working to say the least" (his own name never lights up;
   remote highlighting DID work earlier — "i can see who's talking").

Working: mobile -> web audio (after the TrackSubscribed attach() fix, commit 9581624).

## CONFIRMED root cause: mute button + duplicate mic track

Evidence (LiveKit Cloud REST ListParticipants via tools/lkdiag):
- user-702 published at join (+1s): one audio track with NO source tag (proto UNDEFINED)
  and one video camera track.
- ~89s later (after his mute/unmute test): a SECOND audio track, explicitly
  source=MICROPHONE — spawned by the unmute press.

Chain:
- apps/web/src/lib/livekit.ts publishLocalTracks() publishes raw MediaStreamTracks via
  participant.publishTrack(track) -> server records them with source=UNDEFINED (verified).
- HomeView toggleMic() calls setMicrophoneEnabled(!muted), which looks up the publication
  by source=MICROPHONE -> finds nothing:
    * mute press = no-op ("mute button not working")
    * unmute press = createTracks({audio:true}) + publishTrack = duplicate mic track.

Fix (NOT YET APPLIED): replace manual getUserMedia+publishTrack in publishLocalTracks()
with the SDK-managed path that tags sources correctly:
  await participant.setMicrophoneEnabled(true)   // acquires + publishes, source=MICROPHONE
  try { await participant.setCameraEnabled(true) } catch { /* camera denied -> audio-only */ }

## CONFIRMED (same root cause): mute icons never show

participants.ts micIsMuted() checks getTrackPublication(Track.Source.Microphone)?.isMuted —
never matches because our mics publish as UNDEFINED. Fixed automatically by the fix above.

## OPEN questions

- Green indicator / ActiveSpeakersChanged: does the event include the LOCAL participant?
  Remote highlighting worked before, self-highlight never did. Test when both devices are in:
  device A speaks -> does B see A highlighted? Does A see itself highlighted?
  (LiveKit server source check was interrupted — repo layout fetch failed; retry or use docs.)
- Mobile can't hear web: if lkdiag shows the mic published+unmuted and audio is flowing,
  suspect mobile browser autoplay policy (play() rejected on TrackSubscribed without a user
  gesture). Fix would be: retry track.play() on any user interaction + "tap to enable sound"
  hint in HomeView.

## Tools / environment notes

- tools/lkdiag — read-only LiveKit Cloud inspector (rooms, participants, tracks):
    cd tools/lkdiag && dotnet run -- [roomName]
  Reads key/secret from apps/api/appsettings.Local.json (gitignored). No secrets in-repo.
- This LiveKit Cloud instance REJECTS Basic auth on REST ("Must start with Bearer") and also
  rejects plain `Bearer base64(key:secret)`; hand-rolled JWTs get "permissions denied"
  (admin claim format unknown, SDK v1.2.7 has no AdminGrants). The .NET SDK's
  RoomServiceClient handles auth internally — use it.
- Node 26 here has NO WebRTC globals -> livekit-client cannot run in plain node
  (isBrowserSupported() gate fails). A headless browser or the Python `livekit` package
  would be needed for a live event listener; REST polling via lkdiag is the working substitute.

## Next steps (in order)

1. Apply publishLocalTracks fix (setMicrophoneEnabled/setCameraEnabled), rebuild web, retest:
   mute button on both devices; verify exactly ONE mic track per device via lkdiag.
2. Two-device green-indicator test (see OPEN above); determine self-inclusion behavior.
3. If mobile RX still silent -> autoplay-policy fix in HomeView.

## 2026-12-04 session: audio settings suite + mobile mic fix (committed)

Built and committed this session:
- /settings page + in-room AudioSettingsPanel: input/output device mapping, input gain (0-200%),
  master volume, per-participant volumes. Persisted PER BROWSER in localStorage
  (key bruisecord.audioSettings.v1). Changes apply live while in a room (no rejoin needed).
- /mic-test standalone input-device tester for digital-silence mics.
- lib/mic.ts: default = SDK capture path; gain != 1 routes through a WebAudio GainNode using the
  gesture-unlocked AudioContext passed from HomeView (unlockCtx); if no running context is
  available it falls back to SDK capture instead of publishing silence (mobile autoplay policy).
- tools/lklisten: Python room listener, per-participant RMS/peak + ACTIVE-SPEAKERS lines.

Verified in live two-device test rounds (listener-measured):
- Web TX: healthy continuous speech (RMS 0.01-0.05) - OK all rounds.
- Mobile TX: dead silence with peak pinned at 1.0 before fix; after full phone reload + settings
  reset, strong continuous speech (RMS up to 0.125, clipping hot - lower phone input gain if it
  sounds distorted) - FIXED.
- Web -> Mobile RX: works after phone full-reload + Main volume check - FIXED.

OPEN on resume (one remaining direction):
- Mobile -> Desktop RX was silent in the last round while Mobile TX measured strong. Prime suspect:
  desktop browser's persisted Main volume = 0. The test tone has a gain floor of 0.05 so it stays
  audible at master 0 - that is why "tone works" kept misleading us; a UI note was added under the
  slider. Per-participant volume for identity "Mobile" also persists and could be 0.
- Resume step: on desktop, Audio settings -> Main volume to ~100%, per-participant slider next to
  "Mobile" in room view to full (both apply live), talk from phone, confirm audio. If still silent:
  the N/M tracks-playing counter in the room header distinguishes paused element (autoplay) vs
  playing-at-zero-volume; route remote elements through the unlocked AudioContext via
  createMediaElementSource as the next fix candidate.

Procedures + pitfalls for this class of bug: skill `livekit-audio-debug`.
