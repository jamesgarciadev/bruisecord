# Bruisecord Phase 2: architecture review and voice wiring plan for GuildView

> Author: Claude Opus 5.5 (solutions architect, delegation `deleg_0aac9a69`, 2026-12-06).
> Verified against repo: bug claims B1–B3 spot-checked by the orchestrating session
> (`voice.ts:125` join() has no prior-disconnect; `voice.ts:142` forgetParticipantVolume on
> ParticipantDisconnected; `auth.ts` contains zero voice references).
> Scope: review/plan only — no files were modified for this document.

I read the bible (§0.2, §6.3–6.5, §11, §13, §15, §16), `stores/voice.ts`, `stores/audio.ts`, `stores/guilds.ts`, `lib/{livekit,mic,participants}.ts`, `GuildView.vue`, `AppShell.vue`, `SettingsOverlay.vue`, the three backend voice files, and `reference/legacy-voice/` (HomeView, AudioSettingsPanel, debugging notes). I changed no files.

**Verdict:** the store mostly ports the proven legacy code cleanly. Before any UI is wired to it, though, it has two real bugs: a race between leaving and joining, and a session that keeps running after logout. Both need small store fixes first (§0 below).

---

## 0. Store bugs to fix before wiring (they block the wiring)

| # | Problem | Fix |
|---|---------|-----|
| **B1 (critical)** | `join()` never leaves the current room. Bible §6.3 step 2 requires it. The `Disconnected` handler also resets store-wide state, not state tied to its own room. Switching channels starts a new join; then the old room's `Disconnected` fires late and sets `status='idle'`, `room=null` and `channelId=null`. It also runs `stopMic()` on the module-global `active`, which kills the **new** room's mic. | At the top of `join()`: if `room.value` exists, take a reference to it, set `room.value=null`, and `await old.disconnect()`. In the `Disconnected` handler, return early unless `room.value === r` (stale-room guard). Ignore `join()` while `status==='connecting'`, which also stops double-clicks. |
| **B2** | Logging out doesn't leave voice. `auth.logout()` and `SettingsOverlay.signOut` only disconnect the gateway, so the LiveKit room stays live with no UI. Bible §6.3 lists logout as a leave trigger. | Call `useVoiceStore().leave()` in `SettingsOverlay.signOut()` and the account disable/delete paths. Don't put it in `auth.ts`: that would make the auth store depend on the voice store. |
| **B3** | `ParticipantDisconnected → audio.forgetParticipantVolume(identity)` deletes the saved per-user volume. That made sense in legacy, where identities were random. Now identity is the stable userId, and bible §6.5 says per-user volume is "persisted per `userId`". | Delete that one line. |
| B4 (minor regression) | Legacy cleared `soundLocked` on the `playing` event. The port doesn't. | Restore the `soundLocked=false` in the `playing` listener. |

---

## 1. Decisions on the two DECISION-NEEDED markers

### D1: Show names instead of GUIDs → map names in the client from the guild member list

**Decision:** resolve names inside the `participants` computed, using the voice channel's guild:

```
voiceGuildId = guilds.channels.find(c => c.id === channelId)?.guildId
member       = guilds.membersWithPresence(voiceGuildId).find(m => m.userId === p.identity)
name         = member ? guilds.displayName(member)
             : isYou ? (auth.user.displayName ?? auth.user.username)
             : 'Unknown member'      // never render the GUID
```

Work out the guild from `channelId` rather than taking it as a new `join()` argument. That keeps the `join(id)` signature unchanged. It also stays correct when the user is viewing guild B while connected to voice in guild A. Don't use the route's `guildId`.

**Why this option:**
- **Rule 6 (smallest choice):** no backend change, no new contract. It reuses exactly the name logic the member list uses (`nickname || displayName || username`), so the voice board and member list can't disagree.
- **Name changes:** the guilds store already applies `guild.member.updated`, so the computed updates live. A name in the token is fixed at mint time for the whole session (up to 1 hour). It also can't show **per-guild nicknames** unless the server looks up the member, which is the same data the client already has.
- **Lazy loading:** you can only join a voice channel by clicking it in the active guild's sidebar, and `selectGuild` has already started `listMembers`. The computed reacts when that finishes, so the board briefly shows "Unknown member" and then fills in. Two gaps remain: a brand-new member who joins voice while you're viewing a different guild, and a failed `listMembers`. Both fall back to "Unknown member" and never a GUID. That is acceptable for a friend group.
- **Side effect:** keeping `identity` as the userId is what makes per-user volume persist by userId (B3).

**Contract drift to report:** bible §6.3 step 3 says the token carries `metadata { displayName, avatarUrl }`. `LiveKitTokenProvider` sets neither and writes `name = userId`. Under rule 4 this is a documented-contract deviation. Recommendation: keep the client mapping as the primary source. Later, as a small separate backend change, add the metadata (and `name`) when minting so non-web clients (desktop/mobile in Phases 5+) and LiveKit diagnostic tools (`lkdiag`/`lklisten`) show names. Or amend §6.3. Either way, log it in §15/§17.

Replace the marker with: `// DECISION: identity→name resolved client-side from guild members (live nickname updates, no token change). Server metadata per §6.3 tracked separately.`

### D2: Changing input device loses live gain → pass `audioContext: unlockCtx`

**Decision:** pass `audioContext: unlockCtx` in the device-change `startMic` call. The intent is that changing devices behaves exactly like joining.

**Why:**
- `mic.ts` was built for this. It prefers the caller's context and marks it `ownsCtx=false`, so `stopMic()` won't close the shared context. That makes repeated rebuilds safe.
- Without it, `startMic` creates a fresh `AudioContext` after an `await`, outside the gesture window. On mobile (iOS Safari, Android Chrome) that context can stay `suspended`, which silently drops to the SDK path. Gain then stays fixed at 1 and the live slider does nothing until rejoin. This is the exact mobile failure class recorded in `voice-debugging-notes.md`.
- No downside: if `unlockCtx` is null or suspended, `mic.ts` behaves exactly as it does today. The legacy omission looks like an oversight, not a deliberate choice; the join path in the same file passes the context.
- **Expected desktop behaviour:** desktop Chrome/Edge usually resume a fresh context fine, so the bug mainly shows on mobile/Safari. A desktop-only test may pass even without the fix.

**Runtime test that confirms it** (part of R6 below):
1. Set input gain to 150% and join on the phone.
2. In the Voice & Video settings, switch the input device.
3. Check which path is live: `room.localParticipant.getTrackPublication('microphone').track.mediaStreamTrack.label`. The custom gain path reports a `MediaStreamAudioDestinationNode`-style label; the SDK path reports the device name. Also confirm the console has **no** `[mic] AudioContext not running` warning.
4. Move the gain slider. In `lklisten`, the phone's RMS should change **live** with no rejoin.
5. `lkdiag` should show exactly **one** MICROPHONE-tagged audio track.
6. If you were muted before the switch, you should still be muted afterwards.

Running the same steps without the fix should show the device label and a flat RMS. That A/B confirms the cause.

Replace the marker with a `// DECISION:` comment pointing to this test.

---

## 2. GuildView wiring plan

Three small commits, in order. Each keeps `vue-tsc` and the existing specs green.

### PR-1: Join/leave, connection panel, participants, mute
1. **Store prep:** B1–B4, D1, D2. Optionally add `RoomEvent.Reconnecting`/`Reconnected` → `status='reconnecting'`, two handlers, to match the bible §11.1 state machine. Keep `'error'` as the bible's Failed state.
2. **Channel click:** for `c.type==='voice'`, set `selectedChannelId=c.id`, and if `voice.channelId !== c.id`, call `voice.join(c.id)`. Call it synchronously inside the click handler so the gesture still counts for `unlockAudio()`; don't `await` anything before it. Apply this to both the categorised and the orphaned channel lists. Clicking a text channel doesn't touch voice.
3. **Participants in the sidebar:** under the voice channel row where `c.id === voice.channelId`, render `voice.participants` as indented rows: avatar initials, resolved name, `ring-2 ring-status-online` when `speaking`, and a `MicOff` icon when `micMuted`. Other voice channels stay empty until the `voice.state.updated` gateway work lands. Say this in the PR so nobody reads the empty rows as a bug.
4. **Connection panel:** add one presentational `<slot name="voice-panel" />` to `AppShell` above the user panel. This is bible §6.3 "Connection panel (above user panel)"; also update `AppShell.spec.ts`. Fill it in GuildView with `v-if="voice.inRoom"`. Contents:
   - Status text: `Voice Connected` / `Connecting…` / `Reconnecting`, plus the error message.
   - Channel name and guild name.
   - A Disconnect button with a tooltip that calls `voice.leave()`.
   - **No** camera, screen-share or soundboard buttons (Phase 3/4). Ping is optional; skip it in PR-1.
5. **Main pane:** when the active channel is the connected voice channel, show the voice board ported from legacy HomeView lines 437–489:
   - the `warnMsg` line;
   - the **soundLocked banner** with a "Tap to enable sound" button calling `voice.enableSound()`; banner copy: "Your browser blocked Bruisecord's audio.";
   - `audioState` as small diagnostic text;
   - the participant list with a per-user volume slider (`participantVolPct`/`setParticipantVol`).

   Don't port the video tiles. When a voice channel is selected but you aren't connected, show a "Join Voice" button.
6. **Mute button (user panel, lines ~253–269):** when `voice.inRoom`, the button calls `voice.toggleMic()` and its state reflects `voice.micMuted`; otherwise it keeps toggling the persisted `bruisecord.muted` preference. Also honour the saved self-mute when joining (bible §6.3 step 5): after `startMic`, if the preference is set, apply `setMicrophoneEnabled(false)` and `micMuted=true`. That is a small store option, e.g. `join(id, { startMuted })`.
7. **Cleanup watchers in GuildView:**
   - If `voice.channelId` stops appearing in `guilds.channels` (channel or guild deleted, or the user was kicked), call `voice.leave()`.
   - On unmount: `onUnmounted` → `voice.leave()`. Add `// DECISION-NEEDED:` here: it's the smallest choice because HomeView has no voice panel, so voice would otherwise keep running with no visible control. Discord keeps voice across views, so revisit once a global panel exists.
   - Tab close is covered by livekit-client's default `disconnectOnPageLeave`.
8. **Strings:** use "Bruisecord" anywhere the product is named. Change the store's `warnMsg` to "Bruisecord couldn't start your microphone — check browser permissions and the selected input device."

### PR-2: Device selection, input/output volume
1. Port legacy `AudioSettingsPanel.vue` to `components/settings/VoiceSettingsPane.vue`, binding to `useAudioStore()` (setters `setInputDevice`/`setOutputDevice`/`setInputGain`/`setMasterVolume`, plus `listInput/OutputDevices` and `sinkIdSupported`). Keep the "grant access" button, the input preview with level meter and dead-zero detection, and the note that the master volume floor misled earlier tests.
2. In `SettingsOverlay.vue`, line 120, remove the `voice` entry from `soonNote` and render the pane when `active==='voice'`.
3. GuildView chevrons (lines ~535 and ~552): enable both. Smallest option: both open `SettingsOverlay` on the voice pane. A Discord-style quick dropdown can come later. Tooltips: "Input device", "Output device".
4. Where `setSinkId` isn't supported, hide the output picker and show a note (bible §6.5, Firefox/Safari).

### PR-3: Deafen (still in Phase 2)
Add `deafened` to the voice store: every element's volume goes to 0, mute is forced on, and undeafen restores the previous mute state (bible §6.4 invariant). Wire the headphones button the same way as mute. Until this lands, **disable or hide deafen while in voice** so it doesn't look like it works when it doesn't.

### Not in these PRs (other Phase 2 steps, or later phases)
- `voice.state.update` gateway, Redis `VoiceState`, participant lists for every voice channel in the sidebar: separate backend + gateway step.
- Join/leave sounds, ping, hotkeys.
- Camera, screen share, tiling (Phase 3); PTT/VAD/mic test (Phase 4).
- `setCamera` stays unused in `livekit.ts`. Don't touch it.

---

## 3. Risks

| Risk | Mitigation |
|------|------------|
| Leave/join race (B1) | Stale-room guard plus awaiting the old disconnect. Test R3. |
| Module-global `active` in `mic.ts` is shared by every caller | Only the voice store may call `startMic`. The PR-2 preview must keep its own stream and context, as legacy did. |
| Two rapid device changes can interleave two rebuilds and publish two mic tracks | Serialise the device watcher: queue a single pending rebuild, or skip if one is running. Verify with `lkdiag` that there's one track. |
| Mobile autoplay | Tap-to-enable banner (B4); `join()` kept synchronous inside the click. |
| Names show "Unknown member" when members failed to load | Accepted. Optionally retry `api.listMembers(voiceGuildId)` once if not loaded. |
| Token expiry (1 h) | Only affects new connections. LiveKit refreshes tokens on reconnect. Rejoin after 1 h mints a new token. |
| Server-side enforcement (kick/ban mid-call) | Not enforced in LiveKit until Phase 3 server-mute/disconnect tools. The client leaves on member removal (PR-1 step 7). |
| Spec drift | Bible §6.5 still says `hearth.audio.v1` (real key is `bruisecord.audioSettings.v1`) and 0–200% for master/per-user volume (code clamps 0–1). §6.3 token metadata (D1). Update the bible, don't change the code. |

## 4. Runtime test procedure (bible §16)

Prerequisites: API restarted on :5080 with `LiveKit:ApiKey/ApiSecret` set; LiveKit running on :7880/7881/7882; Vite on :5173. Use the dev accounts admin, mod and james, all in one guild with one voice channel.

- **R0 Endpoint:** curl the token endpoint as a member (200, JWT has `room`=channelId, `sub`=userId), as a non-member (403), with a text channel id (400), with an unknown id (404).
- **R1 Single join:** Chrome (james). Click the voice channel: panel goes Connecting → Voice Connected; your own row shows your **name**, not a GUID. `lkdiag`: one MICROPHONE track. Leave: panel disappears; `lkdiag` shows the room empty.
- **R2 Two users:** Chrome (james) and Firefox/Edge (admin). Each sees the other's name. Audio flows both ways. Speaking ring lights for remote and self. Muting shows the `MicOff` icon on the other side and the `lkdiag` muted flag. The per-user slider changes loudness live and **survives a rejoin** (checks B3).
- **R3 Switching/race:** in a guild with two voice channels, quickly switch A → B → A. Expected: one room, panel shows the right channel, mic live, `lkdiag` shows the participant in exactly one room.
- **R4 Cleanup:** while connected, log out (participant leaves within a few seconds), close the tab, delete the channel as admin, kick the user. No ghost participant in `lkdiag` within 30 s.
- **R5 Autoplay:** fresh incognito window or a phone. Join; if the banner appears, tap it; `audioState` shows N/N playing.
- **R6 Device change + gain (D2):** the procedure in §1 D2, on phone and desktop, plus output-device switching on Chrome.
- **R7 Names:** rename your nickname or display name while in voice; the board updates live with no rejoin.
- **R8 Phase 2 goal:** 5 people talk smoothly for 30 minutes. This last criterion can't be signed off until the `voice.state` gateway lands ("sidebar always accurate").

Check every user-facing string added by PR-1/PR-2 against rule 9 (Bruisecord), and confirm icon buttons have tooltips and hover/disabled states.