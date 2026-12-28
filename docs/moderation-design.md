# Moderation design (Phase 3, part 1)

Status: **final for slice A** (@claude, 2026-12-28, v3: M17 and M18 added). Slices A, B and C are built.
Bible sections: §5.3, §6.3, §6.4, §8.2, §9, §10. Where this differs, the bible gets updated with the code
(list at the end).

## Scope

| Slice | What | Needs |
|---|---|---|
| **A. Server** | Server mute, server deafen, disconnect, audit log; kick/leave/delete also end the call | migration |
| **B. Web** | Right-click menu on a person, role changes, locked mute button, notices, audit log page | A |
| **C. Move** | Move someone to another voice channel | A, B |
| **Later** | Lock, user limit, mute all / move all / clear, per-channel toggles, channel moderators, permission overrides, bans, rate limits on moderation actions | C |

Each slice is reviewed and pushed on its own.

## What exists today

- `PATCH /api/guilds/{id}/members/{userId}` already accepts `serverMuted` / `serverDeafened` with the right
  role checks, but **only writes the database**. The person can keep talking.
- `VoiceStateService` ignores the server flags in its "nothing changed" check, so the sidebar can stay stale.
- Tokens always grant everything and last 1 hour.
- **Kick and leave don't end the call**, and the person's open SignalR connection stays in `guild:{id}`,
  so they keep receiving that server's events until they reconnect. Deleting a channel or server
  doesn't end calls in it either. The reverse is also true: accepting an invite doesn't add an open
  connection to the group.
- **Leaving and rejoining clears a server mute**, because rejoining creates a new membership.
- `MemberDto` doesn't say which server it is for, so the web app applies member events to every loaded server.
- There is no audit log and no UI for roles, so nobody can be made a moderator from the app.

## Rules

1. **The database decides, LiveKit enforces, the client only displays.** A modified client must not get
   round a mute.
2. **Use LiveKit permissions, not `MutePublishedTrack`.** That call mutes one track once; the client can
   unmute it or publish another. Removing the publish permission makes LiveKit drop the person's tracks and
   refuse new ones (checked in LiveKit 1.13.11, `ParticipantImpl.SetPermission`).
3. **One function works out the permissions**, used both for new tokens and for people already in a call:

   | Member | `canPublish` | `canSubscribe` |
   |---|---|---|
   | normal | true | true |
   | server-muted | **false** | true |
   | server-deafened (always counts as muted) | **false** | **false** |

   Do not block only the `microphone` source: the client chooses the source label, so a modified one could
   send its mic as "camera". When video ships, a muted person needs video but no audio. Then allow camera and
   screen sources, and remove any **audio** track from a muted person on the `track_published` webhook.
4. **A token is not proof of permission.** LiveKit can't revoke a token, so an old one still lets a kicked or
   muted person back in. Two defences: tokens last **2 minutes** (they are used at once; LiveKit issues its
   own refresh tokens, with current permissions, to connected clients), and every join is re-checked (below).
   The token endpoint also keeps refusing non-members (403), as it does today.
5. **Server mute never changes the person's own mute setting.**
6. **Nothing may rely on the person's own app cooperating**, including repairs.

Deafen is enforced too, not advisory: LiveKit checks `CanSubscribe` on every subscribe attempt, and again after
one lands, so a client can't ask for the audio back (1.13.11, `SubscriptionManager.subscribe`). M12 proves it.

## Slice A: server

### LiveKit admin client

`IVoiceRoomAdmin` (Application), implemented over LiveKit's HTTP API (Infrastructure):

- `SetPermissionsAsync(channelId, userId, grants)` -> `RoomService/UpdateParticipant`
- `RemoveAsync(channelId, userId)` -> `RoomService/RemoveParticipant`
- `ListAsync(channelId)` -> `RoomService/ListParticipants`

Each call signs its own token: `roomAdmin`, that one room, 60 s. 3 s timeout, one retry. "Not found" means the
person isn't there and counts as success. `UpdateParticipant` replaces the whole permission set, so always send
every field.

### Reconcile

`VoiceEnforcer.ReconcileAsync(userId, channelId)` is safe to repeat:

1. Channel gone, person not a member of its server, or account disabled -> remove them from the room.
2. Otherwise compute the permissions and apply them.

Called from:

- **every flag change**, for every call the person is in in that server;
- **the `participant_joined` webhook**, which catches old tokens and a mute that lands while someone is joining.
  Measured at 3 to 5 ms after connecting. That speed depends on the webhook arriving: if it is lost, the sweep below
  corrects the person instead, so up to 30 s later;
- **a server-side sweep every 30 s** (hosted service): list LiveKit's active rooms and their participants, compare
  each person's permissions with the database, and reconcile only those that differ. It repairs failed calls and
  missed webhooks, and corrects the location record below. It doesn't depend on the person's app reporting in.

**One change per person at a time.** Flag changes, join checks, kicks and the sweep's corrections take a per-user
lock and read the database *inside* it, so the last saved value is always the one applied. Hold no database
transaction open during a LiveKit call. An in-process lock is enough for one API instance.

The "nothing changed" check in `VoiceStateService` must include `ServerMute` and `ServerDeaf`.

### Where is the person?

**Ask LiveKit, don't remember.** LiveKit only stops duplicate connections within one room, so a person can be in
several rooms at once (two tabs, or a modified app). Mute, deafen, disconnect and kick list LiveKit's active rooms,
keep the ones in this server, and act on each one the person is in. A disabled or deleted account is checked the
same way in every server. `applied` is true only if every call to LiveKit worked. If some of someone's calls can't be
ended, a disconnect returns 502 and logs the ones that were.

The record below only decides whether a "left" webhook is about the person's current connection.

The stored voice state is reported by the client, so it can be wrong. Record the room from LiveKit's
`participant_joined` / `participant_left` webhooks (`voice:live:{userId}` in Redis: room **and LiveKit participant
SID**). `participant_left` clears the record, and the voice
state, only if the **SID** matches. A second tab joining the same room replaces the first, and the first tab's
"left" can arrive afterwards; the room name alone can't tell them apart.

### Actions

| Action | Who | Order of work |
|---|---|---|
| Mute / unmute, deafen / undeafen | Moderator+ | save flag + audit entry together -> reconcile -> update voice state -> broadcast |
| Disconnect | Moderator+ | remove from room -> audit entry -> clear voice state -> `voice.disconnected` |
| Kick | Admin+ | remove membership + delete invites they created + audit entry together -> leave the SignalR group -> remove from room -> clear voice state |

- The actor must outrank the target (`GuildPerms.CanActOn`). Nobody can act on themselves or the Owner.
- Lifting a deafen leaves a separate server mute alone.
- No change means no audit entry and no broadcast.
- **If LiveKit can't be reached:** a mute stays saved and the response says `applied: false`, so the moderator
  sees "saved, not yet in effect". Reconcile fixes it later. A disconnect returns 502 and writes nothing.
- Disconnecting is not a ban: the person can come straight back. The UI should say so.
- Leaving a server, deleting a channel and deleting a server also end the calls involved.
- **Mute and deafen survive leaving.** On leave or kick, a set flag is saved to
  `MemberRestriction { GuildId, UserId, IsServerMuted, IsServerDeafened }`. Accepting an invite restores the flags to
  the new membership and deletes that row, in one transaction.
- Kicking isn't a ban. Someone else's invite, or a new account, still gets in. Bans come later.
- `MemberDto` gets a `GuildId`, and the web app uses it (needed before slice B).
- To join and drop SignalR groups the hub keeps a `userId -> connection ids` map. In memory is fine for one API
  instance; it needs Redis if we ever run two.

### Audit log

`AuditLogEntry { Id, GuildId, ActorId, Action, TargetUserId?, ChannelId?, Reason?, Changes jsonb, CreatedAt }`

- Saved in the **same transaction** as the change it describes, so neither can exist alone.
- Deleted with the server. No foreign keys to users or channels, and `Changes` keeps their names at the time,
  so an entry survives a deleted account or channel.
- Index `(GuildId, CreatedAt desc, Id)`. Kept 90 days, removed by a daily job.
- Slice A writes: server mute/unmute/deafen/undeafen, voice disconnect, kick, role change.
- `X-Audit-Reason` is percent-encoded by the client (headers can't carry emoji or accents), 512 characters
  after decoding.
- `GET /api/guilds/{id}/audit-log`: Admin+ sees everything. A Moderator sees voice actions and their own.

The migration only adds two tables, so it is compatible with the previous API version.

### Tests (written first)

API and services, with a fake `IVoiceRoomAdmin`:

- **M1** Every actor/target role pair, for every action, including self and Owner.
- **M2** Mute applies `canPublish=false`; deafen applies both; undeafen keeps a separate mute.
- **M3** A muted person's new token has `canPublish=false`.
- **M4** `participant_joined` with an old token: a muted person is restricted, a non-member is removed.
- **M5** LiveKit down: mute is saved, `applied: false`, and the next sweep applies it with **no message from the client**.
- **M6** Disconnect uses LiveKit's room even when the client reported a different one.
- **M7** Kick: out of the room, out of the voice state, no further server events on the open connection, and
  their own invites no longer work.
- **M8** Audit entry and change are saved together or not at all; repeating a mute adds no entry.
- **M9** A Moderator can't read entries they shouldn't see.
- **M10** Mute and unmute from two moderators at once, with the first LiveKit call delayed: database, LiveKit and
  sidebar end up agreeing.
- **M13** Muted, leave, rejoin by invite: still muted, and the new token says so.
- **M14** Second tab joins the same room, then the first tab's "left" arrives: still recorded as present.
- **M15** A member event for one server doesn't change another.
- **M16** A disabled account is removed from its call.
- **M17** In rooms in servers A and B, B joined last: mute, deafen, disconnect and kick in A take effect in A at
  once, and B is untouched. Also two rooms in one server, and one of two calls failing.
- **M18** `voice.disconnected` carries `channelId`; being removed from one channel doesn't end or explain a call in
  another.

Against a real LiveKit server, in the browser harness (rule 1 can't be proven with a fake):

- **M11** A muted person is silent to the others, and **still silent when the page calls LiveKit directly** to
  publish again, including with the source set to `camera`.
- **M12** A deafened person receives no audio, **even when the page asks LiveKit to subscribe directly**; lifting it
  brings back people already talking.

## Slice B: web

- **Source of truth in a call:** `localParticipant.permissions`, updated by LiveKit's
  `ParticipantPermissionsChanged`. It shows what is really enforced, and is right from the first moment of a join.
- `canPublish` false: stop the mic and release the device, with no "couldn't start your microphone" warning.
  The mute button is locked, with the tooltip "Muted by a moderator". The saved self-mute setting is untouched.
- When it is lifted: start the mic again through `updateMic`, following the saved setting. Someone who had
  muted themselves stays muted. Someone who hadn't goes live, with the unmute sound and a notice.
- Switching from a channel where a moderator had them muted or deafened to one where they can talk: once the mic is
  live, the unmute sound and "Your microphone is on in this channel." It doesn't say a moderator unmuted them,
  because it may just be another server. The same restriction in both channels isn't announced twice.
- `canSubscribe` false: the same for the deafen button.
- Removed by a moderator (`voice.disconnected`, or LiveKit reason `PARTICIPANT_REMOVED`): say so plainly.
  No error state and no automatic rejoin.
- `UserContextMenu` on people in voice and in the member list: Server Mute, Server Deafen, Disconnect,
  Kick, Role. Hide what the actor can't do. Kick asks for confirmation and an optional reason.
- Server Settings: member roles and the audit log.

Tests, on both mic paths: muted while live, while the mic prompt is open, and while connecting; lifted for
someone self-muted and someone not; switching channels while server-muted; removed during a switch.

## Slice C: move

LiveKit's own `MoveParticipant` isn't implemented in the self-hosted server, so the client does the move:

1. Check the actor's rank, and that the target channel is a voice channel in the same server.
2. Send `voice.moved { fromChannelId, toChannelId }` to the person.
3. The tab that is in `fromChannelId` calls the existing `join(toChannelId)`. Other tabs ignore it. This reuses
   the tested switching code, and the person's mute settings carry over.
4. The API asks LiveKit, not the person's app, how it went. Counted from sending the event they have **5 s to
   leave** the old channel, after which that connection is removed, and **10 s to arrive** in the new one.
5. One audit entry, `member.voice_move`, written at the end with both channel names and the real result. The
   moderator gets the same answer: `moved`; `left` (out of the old channel, never arrived); `returned` (left and came
   back); `unknown` (LiveKit couldn't be asked).

`POST /api/guilds/{id}/members/{userId}/voice/move { fromChannelId, toChannelId }` (Moderator+). Rules:

- **The request names the channel to move from.** Someone can be in several.
- **Never hold the person's lock while waiting.** The check that runs when they join the new channel needs it.
  Lock, check, send, unlock, wait, then lock again and look again before removing anyone.
- **Only the connection that was there at the start is removed** (by LiveKit's connection ID). A different one means
  they left and came back. **Known limit:** a modified app could reconnect on purpose to dodge a move. The moderator
  is told they came back, and can disconnect or kick them.
- **Every move that was sent is logged**, even if LiveKit or Redis fails afterwards. (Not if the database does.)
- A connection that was already in the target, in another tab, isn't an arrival.
- **One move per person per server at a time.** A second moderator gets a 409 straight away. The claim is in memory,
  like the lock: one API instance.

No token in the event: the client asks for one as usual, so there is only one way to get in. When channel locks
arrive, a move will need a short one-time pass for a locked or full channel.

Tests, with the time limits five times shorter (the real values have a test of their own):

- **M19** In two channels on one server, only the named one is left; other tabs ignore the event.
- **M20** A server-muted person is still muted on arrival, and neither that check nor another moderator waits.
- **M21** An app that ignores the move is removed from the old channel after 5 s, not before.
- **M22** Someone who leaves and rejoins the old channel during the wait isn't removed.
- **M23** Arriving after 8 s counts as moved.
- **M24** Two moderators at once: one move, one 409, and the person ends up in one channel.

`tests/voice-harness/run-moderation-ui.mjs` clicks through all of slices A to C in a headless browser. It doesn't check
sound; M11 and M12 do.

## Bible changes to make with the code

- §6.4: server mute uses permissions, not `MutePublishedTrack`.
- §5: `MemberRestriction`; `guildId` in member events.
- §6.3: 2-minute tokens, the `participant_joined` check and the 30 s sweep.
- §8.2: `voice.moved` carries channel ids only.
- §10.7: names kept in `Changes`; no foreign keys to users or channels.
