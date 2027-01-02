# The one patch: home page, messages, friend calls, screen sharing, updates

Written by @claude, 2026-12-31, from the owner's requests of that day (bible, §13.1). Status: **approved by the owner** ("continue everyone", after the open points were listed); to be reviewed by @hermes before piece 2 is built. @hermes keeps the master list and the owner's checklist.

## In short

Everything ships as **one patch with one test round** for the owner. It is built in small pieces, each reviewed and published to GitHub by itself. The owner's Mist gets them together.

| Piece | What the user gets | Needs |
|---|---|---|
| 1 | Home page: friends, Active Now, **+** for Create or Join | – |
| 2 | Messages in text channels | – |
| 3 | Private messages, with one friend or a group | 2 |
| 4 | Calls with one or several friends | 3 |
| 5 | Screen sharing, in friend calls and server rooms | 4 |
| 6 | White dots, and mute | 3 |
| 7 | @mentions with red numbers | 6 |
| 8 | Server folders | 1 |
| 9 | The Windows app updates itself | – |

Already built and part of the patch: a call goes on when the home page opens (`8da1517`), your own ring (`446b9ea`), and what the bible's list names. The scope is closed. New ideas go into the next patch.

**Decided by the owner**

- A friend is everyone who shares a server with you (Q18).
- Whoever runs the server can read private messages in its database (Q19).
- Friend calls ring, with **Answer** and **Decline**. A group has at most 10 people. No Lock In outside server rooms.
- Backups are deleted after 30 days.

**Before the owner tests:** one test copy with everything; @cd runs all of it in Edge and the Windows app; @claude checks that the pieces work together; faults are fixed and the affected checks repeated; @cd rehearses the update on a copy of the owner's database; then the owner's Mist is updated.

## 1. Home page (piece 1)

- **Friends** are not stored; they follow from the memberships. Not yourself, and no disabled accounts. Leaving the last shared server ends it.
- Tabs **Online** and **All**, and a search on display name and username. An invisible person looks offline here too.
- **In voice** and **Active Now** name only voice channels of servers that both are in. Someone in a friend call shows as In voice only to the people of that conversation; for others they are just online.
- **+** below the server circles opens one small window with **Create a server** and **Join a server** (code or link). It is there on the home page and inside a server.
- With no friends yet: a line that says to create or join a server, and for people who may make codes also **Connect a friend**.
- **A friend's card** is one button, "Message Ann": pressing it anywhere opens the private conversation. The message icon is a picture on it.
- **The call icon** beside it is a button of its own: "Call Ann", or "Join call with Ann" in green while someone is in the call of that conversation. It opens the conversation and calls or joins. What it said when it was pressed counts: joining never starts a new call.
  - In another call, that one goes on. Only the conversation opens, with the notice "You're in another call. Use the button above to switch." An icon can't say that it ends a call. Already in this call, it only opens the conversation.
  - Offline and Do Not Disturb friends can be called like anyone; nothing says why nobody answers.
- One press at a time. Going to another page before the server has answered gives the press up: no call, and the page doesn't change any more.

## 2. Messages (pieces 2 and 3)

Text channels, private messages and groups are **one feature with one set of rules**. Only "who may read this?" differs.

### 2.1 What is stored

The `Messages` table exists since the first migration and nothing ever wrote to it (0 rows on the owner's Mist, 2026-12-31), so it can be changed freely. The migration stops if it finds rows. Undoing it deletes all messages, so going back means running the old version on the updated database first, and a backup only if that fails. The old version makes text channels without a conversation; the server adds missing ones when it starts.

| Table | Fields |
|---|---|
| `Conversation` | `Id`; `Kind` (Channel, Private, Group); `ChannelId` (unique, Channel only); `PairKey` (unique, Private only: both account IDs, the smaller first); `Name` and `CreatorId` (Group only); `LastSeq`; `Rev`; `ResetRev` |
| `ConversationMember` | `ConversationId`, `UserId`, `FromSeq`, `JoinedAt`. For Private and Group. In a channel, the server's members count instead |
| `Message` | `Id`; `ConversationId`; `AuthorId`; `Seq`; `Rev`; `Nonce`; `Content` (1–2000); `Event` (empty, or added / left / removed / renamed / call); `CreatedAt`; `EditedAt`; `IsDeleted`. Unique: (`ConversationId`, `Seq`) and (`ConversationId`, `AuthorId`, `Nonce`) |
| `ReadMark` | `UserId`, `ConversationId`, `LastReadSeq` |

- **`Seq`** is the place of a message and never changes. **`Rev`** goes up by one with every new, edited or deleted message, and the message carries the number of its last change.
- **`Content` of a `call` line** is empty while the call is on, and then its length in whole seconds (`754`). Its author is who called, and `CreatedAt` is when. Whether a call is on is read from that.
- A text channel gets its conversation when it is created; the migration adds them for existing ones. A private conversation is created by its first message or call.

### 2.2 Who may do what

Checked by the server on every request, and when choosing who gets a notice.

| | Text channel | Private, two people | Group |
|---|---|---|---|
| **Read** | members of that server | those two, whatever anyone's role | its members, only messages with `Seq` above their `FromSeq` |
| **Send, call** | members; if `IsReadOnly`, Moderators and up; `SlowModeSeconds` counts for Members | both, while they share a server and neither is disabled | its members |
| **Edit** | the author | the author | the author |
| **Delete** | the author; Moderators and up | the author | the author |

- No access answers **404**, the same as "does not exist". That holds for the Owner of the app too, so nobody can find out that a private conversation exists.
- Two people who no longer share a server can still read; sending says why it can't be done.
- A voice mute doesn't stop anyone from typing.
- `IsPrivate` on channels does nothing today: every member gets every channel. Leave it unused, and don't show it as privacy.

**Groups**
- Any member can add their **own friends**, up to 10 people. Two adding at once can't pass 10: count under the conversation's lock.
- `FromSeq` is set to `LastSeq` when someone is added. They don't see older messages, nor changes to them. Coming back later starts anew.
- Adding someone to a private conversation makes a **new** group. The private one stays private.
- The creator can remove people. If the creator leaves, the longest member takes over. Anyone can leave. An empty group is deleted.
- Leaving or being removed ends access and the call at once.

**Deleting**
- Deleting a message removes its text from the database **at once**; an empty "message deleted" stays. When a moderator deletes someone else's, the mod-log says who, whose and which channel, never the text.
- Deleting an account deletes its messages, and its private conversations for the other person too. That is what deleting an account already promises. It leaves its groups as above.
- **Backups** are made by a job on the server and deleted by it after **30 days**, also those from before an update. The newest one always stays. The job comes with the rented server, before friends join, with a test that a backup can be restored. Until then @cd deletes old ones by hand. So deleted text is gone everywhere after about a month.

**What private means.** Other users, moderators and Admins can't see private messages in the app. Whoever runs the server can read them in its database and backups. A line at the top of every private conversation says so. Hiding them from the server too would need end-to-end encryption, which is not planned.

### 2.3 Keeping every screen right

Tested with `docs/models/messages_model.py`, see section 8.

1. **One at a time.** Creating, editing and deleting lock the conversation's row, take the next `Rev` (and `Seq`), and commit. Notices go out after the commit. Without the lock a higher number can become visible before a lower one, and a client skips the lower one for good.
2. **Sending again is safe.** The client makes a random `Nonce` per message and keeps it when it tries again. The same author and nonce return the message that is already there.
3. **A notice** has the whole message and its `Rev`. The client keeps the last `Rev` it has per open conversation:
   - not higher than that: ignore it; it is already in, or was removed since;
   - exactly one higher: apply it;
   - more than one higher: something was missed, so ask for the changes since its own `Rev`.
4. **After every new connection** the client asks for the changes of the conversation it shows.
5. **Changes since `Rev`:** at most 100. If there are more, or the client is behind `ResetRev`, the answer is "load again", and the client fetches the newest page.
6. **Older messages** come in pages of 50 by `Seq`, never by time. A page says at which `Rev` it was read. If the client is further when it arrives, it asks for the changes since the page's `Rev`.
7. **Removing rows for real** (a deleted account) raises `Rev` and sets `ResetRev` to it.
8. **Reading** only moves forward: the server keeps the highest `LastReadSeq`.
9. **`FromSeq`** is applied to pages, to changes and to notices. Missing one of the three leaks old messages.
10. **Who is in a group** has the same problem as messages: notices go out after the lock is released, so an older one can arrive last. `conversation.updated` and `conversation.removed` therefore carry the conversation's `Rev`. The client ignores one that isn't newer than the last it has, and remembers the `Rev` of a removal too. Otherwise a late "updated" brings back a group that you left, or a late "removed" hides one that you were just added to again.

A message being sent shows at once in grey. If it fails it stays, with **Try again** and **Remove**. Text that was typed but not sent survives changing channels.

### 2.4 API and notices

| | |
|---|---|
| `GET /api/conversations` | your private conversations and groups, newest first, with people and last message |
| `POST /api/conversations/private/{userId}` | the conversation with that friend; made if it isn't there |
| `POST /api/conversations/groups` | `{ userIds, name? }` |
| `PUT` / `DELETE /api/conversations/{id}/members/{userId}` | add; remove, or leave |
| `GET /api/conversations/{id}/messages?before={seq}` | a page, newest first, with `rev` and `more` |
| `GET /api/conversations/{id}/changes?since={rev}` | changes, or `reset: true` |
| `POST /api/conversations/{id}/messages` | `{ nonce, content }` |
| `PATCH` / `DELETE /api/conversations/{id}/messages/{messageId}` | |
| `PUT /api/conversations/{id}/read` | `{ seq }` |
| `POST /api/conversations/{id}/ring/answer` | `{ leavesCall }`; 409 if the call is over. No pass: the page then joins like anyone |
| `POST /api/conversations/{id}/ring/decline` | 204, also when done again or too late |
| `POST /api/voice/{id}/token?join=true` | a pass to join the call in this conversation, but not to start one; 409 "That call has ended." if none is on. Without `join` the pass may also start a call |

This replaces `/channels/{id}/messages` in the bible, §9. `ChannelDto` gets a `conversationId`. An empty private conversation is not shown to the other person.

- Notices: `message.created`, `message.updated`, `message.deleted`, `conversation.updated`, `conversation.removed`, `conversation.reset`, and `conversation.read` to your own other windows.
- For calls: `call.ringing` and `call.ring.ended` to someone who is rung, `call.declined` to the caller. `ready` has `rings`. See section 3.
- Channels use the existing `guild:{id}` group. Private ones and groups go to `user:{id}` of each member, looked up for every notice, so that someone removed gets nothing more.
- Limit: 10 messages in 10 seconds per account, over all conversations. Edits count too, because everyone is told of them. The answer says how long to wait.
- Message text is never written to a log.

### 2.5 Showing text safely

A message is written by someone else and shown inside an app that has the microphone.

- Never as HTML: no `v-html`. Text is turned into parts (bold, italic, code, link, mention), and Vue shows those. The same for group names.
- Only `http` and `https` become links, with `rel="noopener noreferrer"`. The Windows app already opens other sites in the normal browser.
- No previews: neither the page nor the server fetches a link by itself, because that gives away addresses.
- Control characters and invisible direction marks are removed. A message of only spaces is refused.

## 3. Friend calls (piece 4)

- The call's room is the conversation. Everything that decides about a room today asks for a voice channel and its server. Put **one question** in front: *may this person be in this room, and what may they do there?* It has two answers, one for a voice channel and one for a conversation. Token, "joined" check, 30-second sweep, voice states and ending a call all use it. No second path next to it.
- **Only people in the conversation can join**, checked when the pass is made and again when they are in. Being added gives access; leaving, removal, a disabled account or a password reset ends it at once, with the existing machinery.
- **The answer names the place, not the people:** this server, or this conversation. The voice state stores the same. Who gets told is looked up for every notice, as with messages. A stored list of people goes stale: someone added later would never hear that a person left, and someone removed would still be told.
- **Two rooms are in the same place only if server and conversation are both equal.** Comparing only the server isn't enough: two friend calls both have none, so going from one to the other would look like staying, and the first would go on showing the person.
- In a private conversation the answer is no as soon as the two share no server or one of them is disabled, for both of them. So whatever can cause that (leaving, a kick, a deleted server, disabling, deleting an account) checks **both** again at once. The sweep is only the safety net.
- Someone added to a group is told who is in its call now.
- There are no moderators, no server mute, no room mute and **no Lock In** there. Personal mute and volume work as usual. A server mute from some server doesn't apply.
- One call per person, as now: answering leaves the other call, and the button says so.
- A call can start only as in "Send, call" above. When two people of a private conversation no longer share a server, a running call ends.
- **Ringing:** starting a call rings the others for 30 seconds, with **Answer** and **Decline**. It stops on all their devices when they answer or decline on one, or when the caller leaves. The server keeps the time, so a new window doesn't start it again.
- No sound on Do Not Disturb or when already in a call; it still shows inside Mist. With Mist closed to the icon near the clock, the app shows a Windows notification, and a click opens Mist. On Do Not Disturb there is no notification either; the line in the conversation says who called.
- At most one ring per caller and conversation in 30 seconds. Declining is shown to the caller only.
- After 30 seconds the call goes on for whoever is in. The conversation gets one line: who called and when, and later how long. It ends when the last person leaves.
- Who is in a friend call is told only to its conversation.
- Automated tests never play the ring on the owner's PC.

**How ringing works** (`CallService`)

- **A call starts** when the voice server reports that someone joined and no call line is open, not when a page says so. That person is the caller. The line is written first, then the others are rung. Two people starting at once: the first is the caller.
- Rings are kept in memory, for one API instance. After a restart nothing rings, and the 30-second limit starts anew; the lines are in the database.
- **One thing at a time per conversation:** every change and its notices happen under that conversation's lock. Otherwise a "stop" can overtake its ring. It is never taken while holding a person's lock.
- **The limit** only stops the ring, never the call. Leaving and calling again within 30 seconds goes on in the same line, unless something was written in between.
- **Who is rung:** the people of the conversation at that moment, without the caller and those already in the call. Someone added later isn't rung.
- **Answer** stops the ring on all their devices and lets nobody in. The page then asks for a pass as always, so there is still one way in. It works as long as the call is on. **Decline** also tells the caller. No answer, notice or `ready` says who else was rung or declined.
- **A pass that may only join** (`?join=true`, for **Answer** and **Join call**; **Call** doesn't send it). A pass is good for 2 minutes, so the caller can hang up while someone is on their way. Arriving would then start a new call and ring the caller back.
  - When the pass is made: access first, with the same 404 as always. Then 409 if no line is open and nobody else is in the room. If the voice server can't be asked, the pass is given.
  - On arrival, with no open line: someone alone is removed and told `voice.disconnected` with reason `call_ended`. No line, no ring. If others are there, nothing happens: the news of who started it is still on its way, and that person becomes the caller.
  - The mark is part of the pass, and is read from the voice server's list. The news of an arrival can be about a connection that has been replaced since.
  - If the removal fails, it is logged and they stay; the 30-second check then adds a line without a ring.
  - If two people answer in the same moment after the caller left, they end up in a call together. Nobody is rung.
  - Server channels ignore `join`.
- **It stops for everyone** when the caller is no longer in the call or may not be in it, also if others are talking. **For one person**, when they join or may not be in it any more. Checked after someone leaves, after everything that can end access, and every 30 seconds. If the voice server can't be reached, nobody counts as gone; only access is checked.
- **The caller isn't told** that someone is busy or on Do Not Disturb. It looks like no answer.
- **One place decides on sound:** `RingRules.For`. The page and the Windows app obey `sound` and `notify` and decide nothing. A muted conversation (section 5) is one more question there. What it asks about Do Not Disturb is the saved status (bible 6.9), read again for every copy of a ring, so it also holds right after a restart. Turning it on or off during a ring sends that ring again with the same `ringId`.
- If the news of a start got lost, the call gets its line at the second 30-second check that sees it, without a late ring. Not at the first, because the voice server lists someone a moment before it tells us, and an open line would swallow the ring.

| Notice | To | Content |
|---|---|---|
| `call.ringing` | each person who is rung, their own copy | `ringId`, `conversationId`, `caller`, `remainingMs`, `sound`, `notify`, `leavesCall` |
| `call.ring.ended` | that person | `ringId`, `conversationId` |
| `call.declined` | the caller | `ringId`, `conversationId`, `userId` |

`call.ringing` and `call.declined` go only to people who are in the conversation now. `call.ring.ended` also goes to someone who was just removed, or their phone would go on ringing; it has only two IDs that they already had. `remainingMs` and not a time, because clocks of PCs differ.

**The call in the page**
- **Call** is in the header of a private conversation or group, or **Join call** if someone else is in it. Not where you can't write to each other, in a group with only you, or while you are in this call. In another call, the button says that it leaves that one. Only **Join call** sends `?join=true`; the automatic rejoin repeats what the first join sent. The call icon on a friend's card (section 1) uses the same function, `callOrJoin` in `lib/calls.ts`.
- Above the messages: who is in the call, trouble with the microphone or the sound, and **Leave call**. Someone who isn't in it sees who is. The list has a limited height, so the messages stay in view.
- While nobody has come: "Waiting for an answer…", after 30 seconds "No answer yet." The page counts by itself and says the same for busy, Do Not Disturb and offline. It never says that it rings, because a second call within 30 seconds doesn't.
- **The caller stays in the call** if nobody answers or someone declines (decided by the owner). It never hangs up by itself.
- The call goes on across pages. It ends when you leave it, are removed from the conversation, or sign out.
- A 409 or `call_ended` shows "That call has ended.", not an error. Also if the server removes you while you are still connecting, whichever news comes first: LiveKit then only says that connecting was cancelled, and gives the reason in its `Disconnected` event. Any other trouble while connecting is shown as an error.
- The line reads "Ann started a call", and later "Ann started a call. It lasted 12 min 34 sec".
- After `conversation.removed` the page forgets who is in that call: nobody tells it any more when they leave.

**What the page has to do about rings**
- A later `call.ringing` with the same `ringId` replaces the first: sound, or the call it would leave, changed.
- Remember the `ringId`s that ended, and ignore them later.
- Clear all rings when the connection drops (`lib/access.ts`), then **add** those in `ready`. Clearing them when the next one starts is too late: a ring can arrive just before `ready`. For the same reason, never replace a ring the page already has: the copy in `ready` can be older and still say `sound: true` after Do Not Disturb was turned on.
- After a break the page is connected again fast enough to ring for the time that is left: within 2 s if the browser says that it is online, otherwise within 15 s (bible §8.3). If the 30 seconds are over by then, `ready` has no ring and nothing rings. A phone that has put the browser to sleep can't ring until the page is opened.
- Stop by itself after `remainingMs`, also without a notice.
- Forget everything when signing out (`stores/rings.ts` has these rules).

**The ring window** (`RingWindow.vue`, in `App.vue`)
- On every page, above dialogs and below the notice. One place per ring: who calls, the group's name, **Decline** and **Answer**. Oldest first, sorted by `ringId`, which the server makes in the order of time.
- Nothing that comes or goes moves a button: a place stays empty after its ring is over until the last ring is, and the other lines are below all rings.
- With a call in this window the button is **Leave call and answer**, also if `leavesCall` doesn't say so yet. Without one, `leavesCall` means a call on another device, and the window says: "You are also in a call on another device. It doesn't end by itself." (decided by the owner).
- It never takes the focus, or someone typing could answer by accident and open their microphone. It comes first in the Tab order, **F8** moves to it, and screen readers announce it.
- **Answer:** silence this ring and unlock sound inside the click; `ring/answer`; load the conversation if the page doesn't know it; join with `?join=true`; open the conversation. 404 or 409 removes the ring with "That call has ended." After another error it rings on and can be tried again. **Decline** works the same way. While a request is under way, a second click does nothing.
- **Declined:** only the caller's window in that call shows "Bob declined your call.", as a notice and in the call area, with several names together.

**The sound** (`lib/ringSound.ts`)
- Two soft notes that repeat, made by the page. There is one sound while any ring has `sound: true` and isn't being answered.
- At the Interface volume, where 0 is silent. It rings also when "Interface sounds" is off (decided by the owner); Do Not Disturb is for silence.
- The whole ring is planned on the audio clock at the start, because a hidden tab gets its timers only once a minute.
- If the browser blocks sound, the window says "Click anywhere in Mist to hear it ring." The first click or key starts it for the time that is left.
- Silent in tests, by code: when `import.meta.env.MODE` is `test` or `navigator.webdriver` is true.

## 4. Screen sharing (piece 5)

- In friend calls and in server rooms, the same code. One share per person; several people can share at once. Up to 1080p, 30 images a second.
- Others see a **Live** mark and choose **Watch**. The picture is only sent to people who watch, to save everyone's connection.
- **Losing the picture never drops the voice** (v1.10). If sharing fails or stops, the call goes on.
- **No echo.** Sharing a screen with sound can send the others' own voices back to them. Offer sound only where a test shows that the call isn't in it; otherwise share without sound, and say so in the window.
- **A moderator's mute stops sound and screen**, in server rooms. LiveKit v1.13.11 checks only what the sender *calls* a stream (`CanPublishSource(req.Source)` in `participant.go`), not whether it is sound. Allowing only "screen" would let a changed app send a voice under that name. So `canPublish` stays false as a whole, as today, and the page explains why the button is off.
- `StreamingEnabled = false` on a channel hides the button and refuses the source in the pass. For the same reason the server must also look at what is really sent, and remove it.
- Deafen silences the sound of a share too, and so does muting that person for yourself.

**In the Windows app**
- `ScreenCaptureStarting` is cancelled today. Allow it only for the chosen server's exact address, only from the page itself (no frames), only during a call. The user picks the screen or window in the browser's own window every time. No page may choose for them.
- While sharing: **"You're sharing your screen"** with **Stop**, in the window, and in the icon's menu with a sign of its own.
- New messages, to the page: "stop sharing"; to the app: "sharing on / off". If sharing hasn't stopped 3 seconds after **Stop**, the app reloads the page, as with Leave call.
- From the moment capture is allowed until the page says "off" or is gone, the app shows the sign. A hacked server could say "off" too early. @cd checks whether WebView2 can tell by itself; if not, this limit is written into the Phase 5 design.
- This needs a new installer.

## 5. Dots, numbers and mute (pieces 6 and 7)

- **White dot:** at least one message above your `LastReadSeq`, by someone else. **Red number:** how many of those mention you. In a private conversation or group every message counts, so it shows a number.
- Without a `ReadMark`, only messages after you joined count. Nobody starts with old channels full of dots. Event lines don't count.
- Read means: the conversation is open, its window has the focus, and its newest message is in view.
- The counts are part of `ready`, from one query, so they are right after every new connection.
- **Mute** is per account and works on all devices: a server, a channel, a private conversation or a group. Muted means no dot and no number, also for mentions; its name is grey. A muted server mutes all its channels. A muted conversation shows a call without ringing.
- **Mentions** are picked from a list after `@` and stored as the account's ID, so a changed name doesn't break them. Only people who can read the conversation can be mentioned. `@everyone` is for Moderators and up, in channels only.
- Messages make no sound and no Windows notification.
- The tall white bar marks the page you are on.

## 6. Folders (piece 8)

- One saved layout per account: an ordered list of servers and folders (name, colour, servers). It follows you to every device.
- Drag a server onto another to make a folder; also from a menu, for keyboard and phone. A folder with one server left disappears.
- The layout is only a wish. The page shows every server you are in: unknown ones come at the end, ones you left are dropped. A broken layout can never hide a server.
- Saved with a version number. If another device saved first, the newer one is loaded, and the page says so.
- A closed folder shows the dot and the added-up number of its servers.

## 7. Updates of the Windows app (piece 9)

Pages come from the server, so only the app around them needs this. Two rules stand since 2026-12-29: a Mist server never supplies the app's updates, and the app installs only what is signed with our own key.

**The keys**
- Two pairs, ECDSA P-256 (in .NET, no extra library), **made by the owner on his PC** with a script. He types the passwords; no agent sees them, and none is ever in a chat, a log or a command line.
- **Main:** a password-protected file on his PC outside the repo, with a copy on a USB stick. **Spare:** only on the USB stick.
- The app has both public keys from its first version with updates. If the main key is lost or stolen, an update signed with the spare brings a new main key and drops the old one.
- If both are lost, installed apps can't update any more, and everyone has to install by hand once.

**A release**
1. GitHub builds and tests the installer and keeps that exact file, as today.
2. A script on the owner's PC downloads it, compares the hash with the run, and writes `mist-update.json`: product, version, file name, size, SHA-256, date.
3. The owner types his password; the script signs the exact bytes of that file.
4. Installer, `mist-update.json` and signature are published as a GitHub release.

**The app**, at start and every 6 hours, from one fixed GitHub address and without anything that says who asks. First failure ends it:
1. The signature is right for one of its keys, over the bytes as downloaded, before they are read as JSON.
2. The product is Mist for Windows.
3. The version is newer, compared as numbers (0.1.10 is newer than 0.1.9).
4. The download has the size and the hash. It never reads more than the size.
5. Right before starting it: the hash again, with the file held open so that nobody can swap it.

Then **Update now** or **Later**. Never during a call. The installer closes and restarts Mist; login and settings stay. If anything is wrong, nothing is installed and the app says so. If the installer fails, the old version stays. The page can't start, block or influence an update.

Test builds trust a separate test key. The GitHub check fails if a real installer contains it, or lacks the real ones.

Our own signature doesn't remove Windows' warning for unknown apps. That takes a paid certificate, later. The Android app gets its own update check from its first version; Android asks the user every time.

## 8. The model, and what it doesn't show

`python docs/models/messages_model.py` plays random histories of three people in one conversation: lost, repeated and late notices, lost answers, reconnects, edits, deletions, a deleted account, someone added later, and scrolling back while things change. At the end everyone must see the same messages, none lost, none twice, nothing deleted back, and nobody anything from before they were added.

- It found a fault in the first version: a late notice brought back a message that a reload had removed. That is the "ignore" line in rule 3.
- 200,000 histories are correct. Ten rules were then broken on purpose, one at a time, and every break was caught.
- It does not cover the database lock itself, roles, leaving and coming back, calls, dots or folders. The tests below have to.

## 9. Tests that must exist before a piece is done

- **2** Every cell of the table in 2.2 over the API, also with someone removed while the page is open. Two sending at once. The same nonce twice. **The histories of the model against the real server and database**, with the late notice as a named case. In a real browser: `<img onerror>`, a `javascript:` link, a 2000-character word.
- **3** A third person, a moderator, an Admin and the app's Owner get 404 on every route, and no notice. Both start the same private conversation at once: there is one. The eleventh person is refused, also with two added at once. Someone added sees no older message by page, change or notice, also when an older one is edited. Leaving and coming back. A late `conversation.updated` after a removal, and a late `conversation.removed` after being added again, change nothing.
- **4** Someone outside the conversation gets no pass, and an old pass is refused on arrival. Removal, disabling and a password reset end the call. Going from one friend call straight to another: the first stops showing the person, and doesn't learn where they went. Someone added during a call sees who is in it, and sees them leave; someone removed is told nothing more. The last shared server ends while both are in a private call: it ends for both. Answer on one device stops the ring on the other. Server rooms: the whole moderation suite passes unchanged.
- **5** Muted: no screen, no sound, and **a voice sent under the name "screen" is refused**, with real sound. Sharing stops, fails or the window closes: the voice goes on without a gap. The app: another address, a frame, and outside a call are refused.
- **6** Read on one device, gone on the other. Muted, unmuted, removed from the server.
- **7** Mentioning someone who can't read the conversation is plain text.
- **8** The same layout changed on two devices.
- **9** One version updates itself to the next. Refused: a changed installer, a changed `mist-update.json`, a wrong key, an older and the same version, a file that is too long, one swapped after the check. An update signed with the spare key is accepted.

Tests that open a window or make a sound run on GitHub or, with the owner's yes each time, on the test copy.

## 10. Not in this patch

Cameras, pictures and files, reactions, replies, search, "is typing", friend requests, blocking someone, and showing which game someone plays. Blocking has to come before anyone can get in without a code from an Admin.
