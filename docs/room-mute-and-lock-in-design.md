# Room Mute, moderation log channel and Lock In

Status: from the owner's request (@claude, 2026-12-28). **Parts F, D and E are built.**
Builds on `docs/moderation-design.md`; its rules (database decides, LiveKit enforces, per-person lock) apply here too.

## Who can silence whom

| Layer | Who sets it | Who stops hearing the person | Can they undo it themselves? |
|---|---|---|---|
| **Own mute** | the person | everyone | yes |
| **Room Mute** (new) | Moderator+ | everyone in that voice channel | no |
| **Server Mute** (exists) | Moderator+ | everyone in every voice channel of the server | no |
| **Personal volume/mute** | any listener | only that listener | not affected, and not told |
| **Lock In** (new) | any listener | only that listener | not affected, and not told |

The layers are independent. Someone is heard only if no layer silences them, and lifting one never changes another.
So when a moderator lifts a mute, the mic comes back only if the person hadn't muted themselves.

## Part D: Room Mute

- New table `ChannelRestriction { ChannelId, UserId, CreatedAt }`, key `(ChannelId, UserId)`; a row means muted. Deleted
  with the channel or the account. Not tied to membership, so leaving the server doesn't clear it.
- Lasts until a moderator lifts it, including after leaving the room and coming back.
- `VoiceGrants.For(serverMuted || roomMuted, serverDeafened)`, still the only place that decides. Both
  `FindVoiceAccessAsync` and `VoiceService.MintTokenAsync` must read the new table, so tokens, joins and the 30 s
  sweep all follow it.
- `PUT /api/guilds/{id}/channels/{channelId}/members/{userId}/room-mute { muted }`, Moderator+, same rank rules and
  same `applied` answer as Server Mute. Repeating it retries LiveKit and adds no log entry.
- **Known limit:** the menu's tick comes from the person's voice state, which covers one channel. For someone in two
  channels at once, the other one shows as not muted; muting there still works, lifting needs them to be there alone.
- Works under the person's lock and touches **only that room**. A person's calls in other rooms are left alone.
- Moving someone doesn't carry a Room Mute along. The new room's own rules apply on arrival.
- `VoiceStateDto` gets `RoomMute`, next to `ServerMute`, and the "nothing changed" check must include it.
  `ServerMute` keeps meaning the server-wide one only.
- Log actions: `member.room_mute` and `member.room_unmute`, with the channel.
- Menu: **Room Mute** and **Server Mute**, each with its own tick. Room Mute is offered only for someone in voice.
- The locked mic button says which: "Muted in this room by a moderator" or "Muted in this server by a moderator".
  If one is lifted and the other remains, say so. Whether the button is locked still comes from LiveKit's permissions.

### Tests, failing first

- **M25** Room-muted in A: silent in A, can talk in B on the same server, both when switching and with two tabs.
- **M26** Room and Server Mute together: lifting either one leaves the person muted; lifting both restores them.
- **M27** Leave and rejoin the room, and leave and rejoin the server: still room-muted. The new token says so.
- **M28** A token from before the Room Mute is corrected on joining, and the sweep repairs a failed call.
- **M29** Rank rules for every role pair. A channel from another server is refused.
- **M30** The person's own mute is unchanged by a Room Mute and its lifting.

- **M31** Room-muted in A, then switching to B where they can talk: "Your microphone is on in this channel." once the
  mic is live, exactly as for a Server Mute. Room-muted in both: no second message, and the button stays locked.
- Browser harness: M11 repeated with a Room Mute.

There is deliberately no Room Deafen: only a mute was asked for.

## Part E: moderation log channel

- A read-only **mod-log** entry at the top of the server's channel list, shown only to Moderator and above. It opens
  the log in the main area. The Moderation Log tab in Server Settings goes away, so there is one place for it.
- It is a view of the audit log, **not a stored text channel**. Nobody can write in it, rename it, delete it or edit
  an entry, and the server refuses anyone below Moderator, whatever their app shows.
- It records Server Mute, Room Mute, deafen, disconnect, move, kick and role changes: who, to whom, where, when, why.
- **Moderators now see every entry.** Today they see only voice actions and their own. The owner asked for a log open
  to "moderator and up". This replaces M9.
- New entries appear live: `audit.entry.created`, sent to the people who are Moderator+ at that moment (looked up in
  the database when sending, not a SignalR group, so a demoted moderator stops getting them at once).
- Kept 90 days, as now.

### Tests, failing first

- **L1** Member: no entry in the channel list, 403 from the API, no live event.
- **L2** Moderator, Admin and Owner see every entry, live and after a reload, without duplicates.
- **L3** A moderator who is demoted loses the channel and the live events without reloading.

## Part F: Lock In

For playing in a small group inside a busy room: pick the people you want to hear, and turn everyone else down or off
without changing channel.

**It only changes what you hear.** Nothing is sent to the server and nobody is told. Everyone in the room can still
hear you. For a group to hear only each other, each of them turns Lock In on.

### How it works

1. **Lock In** button in the voice channel view. Tick the people to focus on, then **Start**. At least one is needed.
2. Two volume bars appear, always in view while it is on:

   ```
   Locked in (3)     [speaker] 100  ==============o
   Everyone else (5) [muted]    30  ====o----------
   ```

3. Each bar: speaker icon (click to mute or unmute), the number, then the slider, as in the owner's picture.
4. Starts with the chosen people at 100 and everyone else **muted**, with their bar at 30, so unmuting gives quiet
   background rather than full volume. Moving the slider of a muted bar unmutes it.
5. People can be added or removed while it is on. The participant list shows the two groups.
6. A status next to the mic button ("Lock In: 3") shows it is on, also in the phone's bottom bar. One click ends it.

### Rules

- What you hear from someone = output volume x their own volume x their group's volume. Zero if you are deafened, or
  if they or their group are muted. Ending Lock In puts everything back, because it never edits the other settings.
- **Someone who joins later is in "Everyone else".**
- Picks are kept by user id, so someone who drops out and returns is still chosen. If none of them are left in the
  room, Lock In stays on and says "None of your people are here".
- It ends when you leave or switch channel, so nobody is silently missing in the next call. An automatic reconnect
  keeps it. The picks and bar levels are remembered for next time; whether it was on is not.
- When video and soundboard arrive, sound from a person's stream or clips follows their group.

### Building it

- `src/stores/lockIn.ts` holds the state; `effectiveVolume` in `stores/audio.ts` stays the one place that works out
  volume, and the existing watcher in `stores/voice.ts` re-applies it to everyone.
- One `VolumeBar.vue` (icon, number, slider) for both groups **and** for each person's existing slider. That gives
  everyone the personal mute button too. A mute keeps the slider's level.
- **Mute with `el.muted`, not only `volume = 0`.** iPhone browsers are known to ignore `volume` on audio elements. If
  so, sliders do nothing there and today's Deafen wouldn't silence anything either. Check on a real iPhone; use
  `muted` for deafen as well.
- **LiveKit can undo that.** Its `startAudio()` sets `muted = false` on every audio element, when an iPhone user comes
  back to the page and when the SDK starts the mic. So each element listens for `volumechange` and is muted again,
  written only when wrong. iPhone check: also switch to another app and come back.
- Range stays 0-100. The spec's 200% needs Web Audio and is a separate job.

### Tests, failing first

- **F1** Starting: chosen heard, others silent. Ending: every volume and personal mute exactly as before.
- **F2** Each group's slider and mute affects only that group, and multiplies with a person's own volume.
- **F3** Someone new joins while it is on: silent from their first sound, not after a moment.
- **F4** Deafen wins; undeafening returns to the Lock In mix.
- **F5** A chosen person drops out and returns: still chosen. A reconnect keeps it. Leaving or switching ends it.
- **F6** Chosen but silenced by another layer: still silent, and the list shows which one: muted by you (personal mute),
  muted themselves, or muted by a moderator.
- **F7** Nothing about Lock In is sent to the API or to LiveKit.
- **F8** Something else unmutes a person in "Everyone else": muted again, and the chosen people aren't touched.
- **F9** The same while deafened: everyone goes back to muted.
- **F10** LiveKit gives a leaver's audio element to the next person who arrives. Only the guard of its current owner may
  write to it: two guards that disagree fire each other's `volumechange` forever and freeze the page.

## Order

Part C is pushed first. Then F (web only, no database change), then D, then E. Each is reviewed and pushed on its own.

## Spec changes to make with the code

- §6.4: Room Mute row; the five layers. §6.5: Lock In and personal mute. §7: `VolumeBar`, mod-log entry.
- §8.2 `RoomMute`, `audit.entry.created`. §9 new endpoint. §10.2 Moderators see the whole log. §10.7 new actions.
- Glossary: Room Mute, Lock In.
