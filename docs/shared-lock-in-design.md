# Shared Lock In

Status: **final for the server part** (@claude, 2026-12-28, v2 with review findings from @cd and @hermes), from the owner's request. **All parts are built.**
Extends part F of `docs/room-mute-and-lock-in-design.md`, which is live and changes only the starter's own hearing.

## What the owner asked for

- The rest of the room can still hear the group. Unchanged.
- The people chosen are **notified**, and can join so the whole group shares one Lock In.
- A person is in **one** Lock In at a time: nobody plays two games at once.
- A room can hold **several** groups, one per game.
- **At most 10 people** in a group.

Decided here: the 10 includes the person who started it, and there is no separate limit on groups per room. Keep
the 10 as one named constant: the owner may have meant 10 besides the starter.

## How it works

1. Someone ticks people and clicks **Start**, as today. Their own Lock In begins at once: they hear the people they
   picked, everyone else is muted.
2. Each person picked gets a notice with a sound: "James wants to lock in with you: Ann, Bob." **Join** / **Not now**.
3. **Join**: they hear the group, and everyone else is muted for them. **Nobody's hearing changes without their own
   click**, so being picked can never silence the room for someone.
4. **Not now**: nothing changes for them. The group still hears them, marked "not joined", as with today's Lock In.
   They keep a **Join** button in case they change their mind, and the starter can remove them.
5. No answer: the invitation stays, because they may be in a full-screen game. The group already hears them.
6. The voice channel shows a lock and a group number beside everyone who has joined one, so others know that person
   may not be hearing them.

## Rules

- A group lists **people**, each `joined`, `invited` (no answer yet) or `declined`. A member hears all of them.
- At most 10 people in the list, whatever their state.
- Joining needs an invitation: only someone in the list can join.
- Someone who has **joined** a group can't be picked for another; they are greyed out with "In another Lock In".
- Being invited doesn't reserve anyone. Someone can be in several lists, but joining one takes them off all the
  others in the same step, and those groups are told "Bob joined another Lock In". They stop hearing him: the owner's
  rule is one group per person. To join a different group they leave the first.
- Any member can invite more people. Only the starter can remove someone. If the starter goes, the member who joined
  earliest takes over; during a 60 s drop (below) they are still the starter.
- **Leaving on purpose is said, not guessed.** When someone leaves or switches channel, is moved, or is removed by a
  moderator, their app calls `DELETE me` and they are out at once. Any other disappearance is a **drop**: they keep
  their place for 60 s. An app that says nothing is simply out after 60 s, so moderation code needs no change.
- A group ends when nobody has joined, or one person is alone in the list. That person is told and hears everyone
  again. A starter whose picks all declined still has a working Lock In.
- **Volumes stay private.** Each member has their own two bars, mutes and levels. Only who is in which group is shared.
- It is a listening aid, not a permission: LiveKit isn't involved, and moderator mutes and deafens work as before.

## Server

- One Redis hash, `voice:lockin`, with a field per voice channel:
  `{ channelId, guildId, groups: [{ id, starterId, people: [{ userId, state, joinedAt?, droppedAt? }] }] }`. Nothing in
  the database. The field is deleted with its last group. One hash instead of a record per channel plus an index, so
  that taking someone off lists in two channels is saved in one step, and the index can't disagree.
- **One lock for every Lock In change**, in memory: one API instance. Joining can touch groups in several channels, so
  a lock per channel could deadlock. The changes are tiny. Never hold it during a LiveKit call.
- "One Lock In at a time" covers all channels, because someone can be in two rooms with two tabs. Check it by reading
  the saved groups under that lock; there is no second record that could disagree.
- Everyone involved must be a member of the server **and in that channel**, according to LiveKit, not the client. Ask
  LiveKit before taking the lock; the sweep corrects anyone who left in between.

| Method | Path (under `/api/channels/{channelId}/lock-in`) | |
|---|---|---|
| POST | `/` `{ userIds }` | start a group and invite |
| POST | `/{groupId}/invites` `{ userIds }` | invite more (members) |
| POST | `/{groupId}/join` | accept |
| POST | `/{groupId}/decline` | "Not now" |
| DELETE | `/{groupId}/me` | leave the list |
| DELETE | `/{groupId}/people/{userId}` | remove (starter) |

- Someone picked who left or joined another group meanwhile is skipped and reported; the rest still go ahead. Start and
  invite answer `{ group, skipped: [{ userId, reason }] }` with `not_here`, `in_another` or `already_listed`. If nobody
  is left, `group` is null and there is no group.
- Leaving needs neither the call nor the server, so it also works after a move, a disconnect or a kick. Voice server
  unreachable: 503. Over 20 invitations a minute: 429, and none are sent.
- Events don't say *why* someone is gone. The app can tell: they now show as joined in another group, or not at all.
- Too many people is a 400. Joining while in another group is a 409.
- A place that is only being **held** (`droppedAt` set) doesn't count for "one Lock In at a time": they can be picked and
  join elsewhere, which gives it up. Everyone is sent `away` per person, so that the app doesn't grey them out.
- Events: `lockin.updated { channelId, groups }`, the full list each time, to the server's members, like voice states.
  `lockin.invited { channelId, groupId, fromUserId }` to the person. Both states are in `ready`, for a page reload.
- **Drops.** On any `participant_left`, ask LiveKit who is still in that channel, and set `droppedAt` on someone who
  isn't. Don't use `HandleLeftAsync`'s answer: it remembers one call per person. `participant_joined` in that channel
  clears it.
- **The 30 s sweep goes through the saved groups**, not the active calls, so an emptied room is cleaned up too. For each
  person, against a fresh LiveKit list: present -> clear `droppedAt`; absent without one -> set it; absent for more
  than 60 s -> take them out. **If LiveKit can't be reached, change nothing.** The time is saved, so a restart is safe.
- Limit invitations: 20 per person per minute. Someone who declined, was removed and is picked again within 5 minutes
  is added as `declined`, without a new notice.

## Web

- `stores/lockIn.ts` keeps `on`, the bars and `gainFor`. While on, `picks` comes from the server's group instead of
  the local list. `effectiveVolume` and `applyOutputTo` don't change.
- Only the tab that is in that channel follows the group.
- If the API can't be reached, Lock In still starts for the starter alone, with "Couldn't invite the others".
- Call `DELETE me` when the user leaves or switches, on a moderator's move, and on `PARTICIPANT_REMOVED`. Not when the
  connection fails or the page reloads. After a reload and rejoin within 60 s, a member returns to their group.
- Remembered picks pre-tick the list, as now. Nobody is invited until **Start** is clicked.
- A 409 because the server still has them in another group (a crash it hasn't noticed yet, or another tab) says "You're
  still in another Lock In", with **Leave it and continue**.
- Known limit: after a page reload an invitation names the starter, even if another member sent it.
- An invitation is a banner that stays until answered, not a notice that fades. A desktop notification, for people in
  a full-screen game, is a later step: the browser has to ask permission for it.

## Tests, failing first

- **G1** Start: picked people are invited, and what **they** hear doesn't change until they join.
- **G2** Join: hears the group, others muted. Leave: every volume and mute exactly as before.
- **G3** Three groups in one room at once. Each person hears only their own.
- **G4** Two groups, one person: joining both at the same moment gives one success and one 409, also across two rooms.
- **G4b** Joining one group takes the person off every other list, also in another channel, in the same step. Two people
  who are in each other's groups joining at once both finish (no deadlock).
- **G5** The 11th person is refused, also when two members invite at the same moment.
- **G6** Leaves, switches, is moved or removed: out at once. Drops and returns within 60 s: still in, still the starter.
  After 60 s: out. Also across an API restart, and with a second tab in another room.
- **G7** Starter leaves: the earliest member takes over. One person left: it ends, and they hear everyone.
- **G8** Someone outside the channel or the server can't start, join, invite or be invited. Joining without being in the
  list is refused.
- **G9** Volumes, levels and personal mutes are never sent. This replaces F7.
- **G10** A lost "left" webhook is cleaned up by the sweep, also when the whole room emptied. A lost "joined" one doesn't
  cost anyone their place. LiveKit unreachable: nobody is removed.
- **G13** A held place doesn't stop them from being picked, joining or starting elsewhere, and doing so takes them off the
  old list. Only asked elsewhere and going back: still in the old group. Really in two rooms: still one group.
- **G12** "Not now": the group still hears them, their own sound doesn't change, and they can still join later.
- **G11** A second tab in another channel isn't affected.
- Click-through with four people in two groups, checking each page's real audio elements.

## Boost to 150

From the owner: the same bar, but it can go up to a 50% boost for a quiet group. Web only, and its own commit before the
server part, because it also improves today's Lock In.

- Both Lock In bars go to 150, with a mark at 100. Each person's own bar and the output volume stay at 100.
- What you hear is still output x person x group. Only a result **above 100%** needs a boost, because an audio element
  can't go louder than 1.
- **Up to 100%: exactly today's path.** Above it: play that person through a Web Audio gain with a limiter after it, so
  loud moments don't crackle, and mute their audio element. Switch back when the result is 100% or less.
- Measured in Edge: up to about 65% of full scale a voice comes out exactly 1.5 times as loud. Above that the limiter
  holds it just under full scale, so someone already at the maximum stays practically as loud as at 100.
- Boosted sound has its own audio context, so choosing its output device doesn't move the chimes. One source per track.
- Never both at once (doubled sound), and never neither: the new path starts before the old one stops. If the audio context isn't running, or can't use the chosen
  output device, stay on the element at 100%.
- The `volumechange` guard (F8, F9) must also expect `muted` while someone is boosted. Deafen and every mute silence the
  boosted path too.
- The audio engine sleeps when nobody has been boosted for 5 s, to save battery on phones. Going to sleep or a speaker
  that can't be used doesn't wake it.
- Next call with real people: unplug the headset while someone is boosted. If a browser doesn't report that, they could
  go silent.
- Browsers may not cancel echo from boosted sound as well. Check with two real people on speakers.

Tests, failing first:

- **B1** Group at 150: gain 1.5 and the element muted. At 100 or less: the element only.
- **B2** Group 150 with a person at 50 gives 75%: no boost used.
- **B3** Deafen, bar mute and personal mute silence a boosted person. LiveKit's `startAudio()` doesn't double them.
- **B4** Context suspended, or output device not supported: still heard, at 100%.
- **B5** Leaving, ending Lock In or the person leaving removes their gain and leaves nothing playing.
- **B6** A saved level above 100 survives a reload. The bar shows it.
- **B7** Crossing 100 in either direction, with a `volumechange` in the middle of the switch: never a moment without
  sound, and the guard doesn't undo it. One saved state per person drives both.

## Order

Three parts, each reviewed and pushed on its own: server, then web, then the click-through additions.
