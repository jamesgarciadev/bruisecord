//! Rooms, participants and packet forwarding.
//!
//! The engine does no I/O and never reads the clock: callers feed it datagrams, commands and the
//! current time, and send whatever it leaves in the transmit queue. `media.rs` is the socket loop.

use std::collections::{HashMap, VecDeque};
use std::net::SocketAddr;
use std::time::{Duration, Instant};

use str0m::media::{Mid, Pt};
use str0m::net::{Protocol, Receive, Transmit};
use str0m::rtp::{ExtensionValues, RtpPacket, RtpWrite};
use str0m::{Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::mpsc;

use crate::auth::Access;
use crate::negotiate::NegotiatedPeer;
use crate::protocol::{ErrorCode, Participant, ServerMessage};
use crate::rebase::Rebaser;

/// How long a new participant gets to bring up ICE and DTLS.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// How long someone keeps their seat after losing signaling. str0m gives up on dead media after
/// about as long, so a lost network and a lost WebSocket get the same time to come back.
pub const RECONNECT_GRACE: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PeerId(u64);

pub struct JoinRequest {
    pub access: Access,
    pub peer: NegotiatedPeer,
    pub muted: bool,
    /// Room events for this participant. Dropped by the engine when they are removed.
    pub events: mpsc::Sender<ServerMessage>,
}

#[derive(Debug)]
pub struct Joined {
    pub id: PeerId,
    pub answer: String,
    /// Everyone who was already in the room.
    pub participants: Vec<Participant>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub rooms: usize,
    pub participants: usize,
}

struct Peer {
    user_id: String,
    room: String,
    can_publish: bool,
    can_subscribe: bool,
    muted: bool,
    rtc: Rtc,
    opus: Pt,
    slots: Vec<Slot>,
    events: mpsc::Sender<ServerMessage>,
    joined_at: Instant,
    connected: bool,
    /// When signaling was lost. Audio carries on meanwhile, if it still works.
    detached_at: Option<Instant>,
    wake_at: Instant,
}

/// One outgoing audio line, and whose voice it currently carries.
struct Slot {
    mid: Mid,
    speaker: Option<PeerId>,
    rebaser: Rebaser,
}

pub struct Engine {
    max_participants: usize,
    next_id: u64,
    peers: HashMap<PeerId, Peer>,
    rooms: HashMap<String, Vec<PeerId>>,
    /// Last peer seen at each remote address, so media skips the scan over all peers.
    routes: HashMap<SocketAddr, PeerId>,
    /// Received audio waiting to be forwarded. Always empty between public calls.
    inbox: VecDeque<(PeerId, RtpPacket)>,
    /// Peers to remove, and what to tell them. Always empty between public calls.
    doomed: Vec<(PeerId, ErrorCode, &'static str)>,
    transmits: VecDeque<Transmit>,
}

impl Engine {
    pub fn new(max_participants: usize) -> Self {
        Self {
            max_participants,
            next_id: 0,
            peers: HashMap::new(),
            rooms: HashMap::new(),
            routes: HashMap::new(),
            inbox: VecDeque::new(),
            doomed: Vec::new(),
            transmits: VecDeque::new(),
        }
    }

    pub fn counts(&self) -> Counts {
        Counts {
            rooms: self.rooms.len(),
            participants: self.peers.len(),
        }
    }

    pub fn poll_transmit(&mut self) -> Option<Transmit> {
        self.transmits.pop_front()
    }

    /// When [`Engine::handle_timeout`] next needs to run.
    pub fn wake_at(&self) -> Option<Instant> {
        self.peers.values().map(|p| p.wake_at).min()
    }

    pub fn join(&mut self, request: JoinRequest, now: Instant) -> Result<Joined, ErrorCode> {
        let JoinRequest {
            access,
            peer,
            muted,
            events,
        } = request;

        // One voice channel per user across all guilds: the newest join wins. In the same room it
        // takes over the old seat, so reconnecting isn't announced as leaving and joining.
        let previous = self
            .peers
            .iter()
            .find(|(_, p)| p.user_id == access.user_id)
            .map(|(id, p)| (*id, p.room == access.room));
        let goodbye =
            ServerMessage::error(ErrorCode::Replaced, "You joined voice from somewhere else.");
        let mut seat = None;
        match previous {
            Some((previous, true)) => {
                let old = self.take_out(previous).expect("just found");
                seat = Some((previous, old.muted));
                self.close(old, Some(goodbye), now);
            }
            Some((previous, false)) => {
                self.remove(previous, Some(goodbye), now);
                self.settle_room(now);
            }
            None => {}
        }

        let others = self.rooms.get(&access.room).cloned().unwrap_or_default();
        if others.len() >= self.max_participants {
            return Err(ErrorCode::RoomFull);
        }

        let id = PeerId(self.next_id);
        self.next_id += 1;
        let mut newcomer = Peer {
            user_id: access.user_id,
            room: access.room,
            can_publish: access.can_publish,
            can_subscribe: access.can_subscribe,
            muted,
            rtc: peer.rtc,
            opus: peer.opus,
            slots: peer
                .slots
                .into_iter()
                .map(|mid| Slot {
                    mid,
                    speaker: None,
                    rebaser: Rebaser::default(),
                })
                .collect(),
            events,
            joined_at: now,
            connected: false,
            detached_at: None,
            wake_at: now,
        };

        let mut participants = Vec::with_capacity(others.len());
        for other_id in &others {
            let other = self.peers.get_mut(other_id).expect("room members exist");
            participants.push(Participant {
                id: other.user_id.clone(),
                muted: other.muted,
                mid: newcomer.assign_slot(*other_id),
            });
            let news = match seat {
                Some((previous, was_muted)) => {
                    if let Some(slot) = other.slot_for(previous) {
                        slot.speaker = Some(id);
                        slot.rebaser.restart();
                    }
                    (was_muted != newcomer.muted).then(|| ServerMessage::ParticipantUpdated {
                        id: newcomer.user_id.clone(),
                        muted: newcomer.muted,
                    })
                }
                None => Some(ServerMessage::ParticipantJoined {
                    participant: Participant {
                        id: newcomer.user_id.clone(),
                        muted: newcomer.muted,
                        mid: other.assign_slot(id),
                    },
                }),
            };
            if news.is_some_and(|news| !other.notify(news)) {
                self.doomed
                    .push((*other_id, ErrorCode::Internal, "Signaling fell behind."));
            }
        }

        tracing::info!(user = %newcomer.user_id, room = %newcomer.room, others = others.len(), reconnected = seat.is_some(), "joined");
        self.rooms
            .entry(newcomer.room.clone())
            .or_default()
            .push(id);
        self.peers.insert(id, newcomer);
        self.drain(id, now);
        self.settle_room(now);
        Ok(Joined {
            id,
            answer: peer.answer,
            participants,
        })
    }

    pub fn leave(&mut self, id: PeerId, now: Instant) {
        self.remove(id, None, now);
        self.settle_room(now);
    }

    /// Signaling was lost without a goodbye. Holds the seat for [`RECONNECT_GRACE`].
    pub fn detach(&mut self, id: PeerId, now: Instant) {
        if let Some(peer) = self.peers.get_mut(&id) {
            tracing::info!(user = %peer.user_id, room = %peer.room, "signaling lost");
            peer.detached_at = Some(now);
            peer.wake_at = peer.wake_at.min(now + RECONNECT_GRACE);
        }
    }

    pub fn set_muted(&mut self, id: PeerId, muted: bool, now: Instant) {
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        if peer.muted == muted {
            return;
        }
        peer.muted = muted;
        let update = ServerMessage::ParticipantUpdated {
            id: peer.user_id.clone(),
            muted,
        };
        let room = peer.room.clone();
        for other_id in self.others_in(&room, id) {
            let other = self.peers.get_mut(&other_id).expect("room members exist");
            // Muting stops the packets, so what comes after it isn't loss.
            if let Some(slot) = other.slot_for(id) {
                slot.rebaser.restart();
            }
            if !other.notify(update.clone()) {
                self.doomed
                    .push((other_id, ErrorCode::Internal, "Signaling fell behind."));
            }
        }
        self.settle_room(now);
    }

    /// `local` is the advertised address of the socket the datagram arrived on.
    pub fn handle_datagram(
        &mut self,
        source: SocketAddr,
        local: SocketAddr,
        data: &[u8],
        now: Instant,
    ) {
        let Ok(receive) = Receive::new(Protocol::Udp, source, local, data) else {
            return; // Not STUN, DTLS or RTP. The port is public, so stray traffic is normal.
        };
        let input = Input::Receive(now, receive);

        let known = self.routes.get(&source).copied();
        let id = known
            .filter(|id| self.peers.get(id).is_some_and(|p| p.rtc.accepts(&input)))
            .or_else(|| {
                self.peers
                    .iter()
                    .find(|(_, p)| p.rtc.accepts(&input))
                    .map(|(id, _)| *id)
            });
        let Some(id) = id else { return };
        if known != Some(id) {
            self.routes.insert(source, id);
        }

        self.feed(id, input, now);
        self.settle_room(now);
    }

    pub fn handle_timeout(&mut self, now: Instant) {
        let due: Vec<_> = self
            .peers
            .iter()
            .filter(|(_, p)| p.wake_at <= now)
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            self.feed(id, Input::Timeout(now), now);
        }
        self.settle_room(now);
    }

    fn others_in(&self, room: &str, id: PeerId) -> Vec<PeerId> {
        let members = self.rooms.get(room).map(Vec::as_slice).unwrap_or_default();
        members
            .iter()
            .copied()
            .filter(|other| *other != id)
            .collect()
    }

    fn feed(&mut self, id: PeerId, input: Input, now: Instant) {
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        if let Err(e) = peer.rtc.handle_input(input) {
            tracing::warn!(user = %peer.user_id, "WebRTC error: {e}");
            self.doomed
                .push((id, ErrorCode::MediaLost, "The media connection failed."));
            return;
        }
        self.drain(id, now);
    }

    /// Collects everything a peer has to output. str0m requires this after every single change.
    fn drain(&mut self, id: PeerId, now: Instant) {
        let Some(peer) = self.peers.get_mut(&id) else {
            return;
        };
        let mut caught_up = false;
        loop {
            match peer.rtc.poll_output() {
                Ok(Output::Transmit(transmit)) => self.transmits.push_back(transmit),
                Ok(Output::Timeout(at)) if at <= now && !caught_up => {
                    // Written packets only go out once str0m is given the time. Leaving that to the
                    // timer would delay every forwarded packet by up to a tick (15.6 ms on Windows).
                    caught_up = true;
                    if let Err(e) = peer.rtc.handle_input(Input::Timeout(now)) {
                        tracing::warn!(user = %peer.user_id, "WebRTC error: {e}");
                        self.doomed.push((
                            id,
                            ErrorCode::MediaLost,
                            "The media connection failed.",
                        ));
                        return;
                    }
                }
                Ok(Output::Timeout(at)) => {
                    peer.wake_at = peer.deadline().map_or(at, |(deadline, _)| at.min(deadline));
                    break;
                }
                Ok(Output::Event(Event::RtpPacket(packet))) => self.inbox.push_back((id, packet)),
                Ok(Output::Event(Event::Connected)) => {
                    peer.connected = true;
                    let took = now.saturating_duration_since(peer.joined_at);
                    tracing::info!(user = %peer.user_id, ?took, "media connected");
                }
                Ok(Output::Event(
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected)
                    | Event::Closed,
                )) => {
                    self.doomed
                        .push((id, ErrorCode::MediaLost, "The media connection was lost."));
                    return;
                }
                Ok(Output::Event(_)) => {}
                Err(e) => {
                    tracing::warn!(user = %peer.user_id, "WebRTC error: {e}");
                    self.doomed
                        .push((id, ErrorCode::MediaLost, "The media connection failed."));
                    return;
                }
            }
        }
        if let Some((deadline, message)) = peer.deadline()
            && now >= deadline
        {
            self.doomed.push((id, ErrorCode::MediaLost, message));
        }
    }

    /// Forwards received audio and removes failed peers until nothing is left to do.
    fn settle_room(&mut self, now: Instant) {
        loop {
            if let Some((speaker, packet)) = self.inbox.pop_front() {
                self.forward(speaker, &packet, now);
            } else if let Some((id, code, message)) = self.doomed.pop() {
                self.remove(id, Some(ServerMessage::error(code, message)), now);
            } else {
                break;
            }
        }
    }

    fn forward(&mut self, speaker_id: PeerId, packet: &RtpPacket, now: Instant) {
        let Some(speaker) = self.peers.get(&speaker_id) else {
            return;
        };
        // Mute is enforced here too, so a misbehaving client can't talk while shown as muted.
        if speaker.muted || !speaker.can_publish || packet.header.payload_type != speaker.opus {
            return;
        }
        let room = speaker.room.clone();
        for listener_id in self.others_in(&room, speaker_id) {
            let listener = self
                .peers
                .get_mut(&listener_id)
                .expect("room members exist");
            if listener.connected && listener.send(speaker_id, packet, now) {
                self.drain(listener_id, now);
            }
        }
    }

    fn remove(&mut self, id: PeerId, goodbye: Option<ServerMessage>, now: Instant) {
        let Some(peer) = self.take_out(id) else {
            return;
        };
        for other_id in self.others_in(&peer.room, id) {
            let other = self.peers.get_mut(&other_id).expect("room members exist");
            if let Some(slot) = other.slot_for(id) {
                slot.speaker = None;
            }
            if !other.notify(ServerMessage::ParticipantLeft {
                id: peer.user_id.clone(),
            }) {
                self.doomed
                    .push((other_id, ErrorCode::Internal, "Signaling fell behind."));
            }
        }

        self.close(peer, goodbye, now);
    }

    /// Removes a peer without telling anyone.
    fn take_out(&mut self, id: PeerId) -> Option<Peer> {
        let peer = self.peers.remove(&id)?;
        self.routes.retain(|_, routed| *routed != id);
        if let Some(members) = self.rooms.get_mut(&peer.room) {
            members.retain(|member| *member != id);
            if members.is_empty() {
                self.rooms.remove(&peer.room);
            }
        }
        Some(peer)
    }

    /// Ends the connection of a peer that is no longer in any room.
    fn close(&mut self, mut peer: Peer, goodbye: Option<ServerMessage>, now: Instant) {
        let connected_for = now.saturating_duration_since(peer.joined_at);
        tracing::info!(user = %peer.user_id, room = %peer.room, ?goodbye, ?connected_for, "left");
        if let Some(goodbye) = goodbye {
            peer.notify(goodbye);
        }
        // Tell the browser right away instead of leaving it to time out.
        if peer.rtc.is_alive() && peer.rtc.close().is_ok() {
            loop {
                match peer.rtc.poll_output() {
                    Ok(Output::Transmit(transmit)) => self.transmits.push_back(transmit),
                    Ok(Output::Event(_)) => {}
                    Ok(Output::Timeout(_)) | Err(_) => break,
                }
            }
        }
    }
}

impl Peer {
    /// Queues a room event. Returns `false` if the participant has stopped reading them.
    fn notify(&self, message: ServerMessage) -> bool {
        // A closed queue means signaling was lost: `detach` is on its way or already happened.
        !matches!(
            self.events.try_send(message),
            Err(mpsc::error::TrySendError::Full(_))
        )
    }

    /// When this peer has to go unless something changes, and why.
    fn deadline(&self) -> Option<(Instant, &'static str)> {
        let connect = (!self.connected).then(|| {
            (
                self.joined_at + CONNECT_TIMEOUT,
                "The media connection could not be established.",
            )
        });
        let reconnect = self
            .detached_at
            .map(|at| (at + RECONNECT_GRACE, "Signaling was lost."));
        connect.into_iter().chain(reconnect).min()
    }

    fn slot_for(&mut self, speaker: PeerId) -> Option<&mut Slot> {
        self.slots
            .iter_mut()
            .find(|slot| slot.speaker == Some(speaker))
    }

    fn assign_slot(&mut self, speaker: PeerId) -> Option<String> {
        if !self.can_subscribe {
            return None;
        }
        // Negotiation guarantees one slot per other participant in a full room.
        let slot = self.slots.iter_mut().find(|slot| slot.speaker.is_none())?;
        slot.speaker = Some(speaker);
        slot.rebaser.restart();
        Some(slot.mid.to_string())
    }

    /// Writes a speaker's packet to their slot. Returns `true` if there is now output to drain.
    fn send(&mut self, speaker: PeerId, packet: &RtpPacket, now: Instant) -> bool {
        let opus = self.opus;
        let Some(slot) = self.slot_for(speaker) else {
            return false;
        };
        let Some((seq, time)) = slot
            .rebaser
            .map(*packet.seq_no, packet.header.timestamp, now)
        else {
            return false;
        };
        let mid = slot.mid;
        let mut api = self.rtc.direct_api();
        let Some(stream) = api.stream_tx_by_mid(mid, None) else {
            return false;
        };
        // Only the level is passed on; the rest describes the speaker's own connection.
        let ext_vals = ExtensionValues {
            audio_level: packet.header.ext_vals.audio_level,
            voice_activity: packet.header.ext_vals.voice_activity,
            ..Default::default()
        };
        stream.write_rtp(
            RtpWrite::new(opus, seq.into(), time, now, packet.payload.clone())
                .marker(packet.header.marker)
                .ext_vals(ext_vals),
        );
        true
    }
}
