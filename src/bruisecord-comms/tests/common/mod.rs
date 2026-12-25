//! A headless voice client: real WebSocket, real UDP, real ICE/DTLS/SRTP, with str0m standing in
//! for the browser. Its "audio" is a labelled payload, so tests can tell who is being heard.

#![allow(dead_code)] // Each test binary uses a different part of this.

pub mod network;

use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bruisecord_comms::auth::{Access, Authenticator};
use bruisecord_comms::config::{Config, MediaAddr};
use bruisecord_comms::protocol::{ClientMessage, Participant, ServerMessage};
use bruisecord_comms::server::Server;
use futures_util::{SinkExt, StreamExt};
use network::Network;
use str0m::format::Codec;
use str0m::media::{Direction, MediaKind, Mid};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{ExtensionValues, RtpWrite};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::net::{TcpStream, UdpSocket};
use tokio::task::JoinHandle;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

pub const WAIT: Duration = Duration::from_secs(10);
const FRAME: Duration = Duration::from_millis(20);
/// The loudness every test client claims to be talking at.
pub const LEVEL: i8 = -23;

pub struct TestServer {
    pub url: String,
    pub max_participants: usize,
    auth: Authenticator,
    task: JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl TestServer {
    pub async fn start(max_participants: usize) -> Self {
        let local = "127.0.0.1:0".parse().unwrap();
        Self::start_at(max_participants, local, None).await
    }

    /// A server that clients can only reach through a simulated network.
    pub async fn start_behind_network(max_participants: usize) -> (Self, Network) {
        // The network and the server each need the other's address, so reserve a port first.
        let reserved = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let bind = reserved.local_addr().unwrap();
        let network = Network::start(bind).await;
        drop(reserved);
        let server = Self::start_at(max_participants, bind, Some(network.addr)).await;
        (server, network)
    }

    async fn start_at(
        max_participants: usize,
        bind: SocketAddr,
        advertise: Option<SocketAddr>,
    ) -> Self {
        let config = Config {
            http_addr: "127.0.0.1:0".parse().unwrap(),
            media_addrs: vec![MediaAddr { bind, advertise }],
            api_key: "devkey".into(),
            api_secret: "secret".into(),
            max_participants,
            dev_page: false,
        };
        let server = Server::bind(&config).await.unwrap();
        let url = format!("ws://{}/v1/voice", server.http_addr().unwrap());
        let task = tokio::spawn(async move { server.run().await.unwrap() });
        Self {
            url,
            max_participants,
            auth: Authenticator::new("devkey", "secret"),
            task,
        }
    }

    pub fn token(&self, room: &str, user: &str) -> String {
        self.token_with(room, user, true, true)
    }

    pub fn token_with(
        &self,
        room: &str,
        user: &str,
        can_publish: bool,
        can_subscribe: bool,
    ) -> String {
        let access = Access {
            user_id: user.into(),
            room: room.into(),
            can_publish,
            can_subscribe,
        };
        self.auth.mint(&access)
    }

    /// Joins and waits until media is flowing-ready.
    pub async fn join(&self, room: &str, user: &str) -> Client {
        Client::join(self, self.token(room, user), user, false)
            .await
            .expect("join succeeds")
    }
}

#[derive(Debug, Clone)]
pub struct Heard {
    pub mid: String,
    pub speaker: String,
    pub seq: u64,
    pub time: u32,
    /// Loudness the speaker's browser reported, in dBov.
    pub level: Option<i8>,
    /// From the speaker's send call to this client's receive.
    pub latency: Duration,
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub struct Client {
    pub participants: Vec<Participant>,
    /// From opening the WebSocket until DTLS completed.
    pub time_to_connect: Duration,
    /// `None` once signaling was dropped.
    socket: Option<Socket>,
    talking: Arc<AtomicBool>,
    heard: Arc<Mutex<Vec<Heard>>>,
    media: JoinHandle<()>,
}

impl Drop for Client {
    fn drop(&mut self) {
        self.media.abort();
    }
}

/// Opens a socket, sends one message and returns the reply. For rejected joins.
pub async fn send_raw(url: &str, text: &str) -> ServerMessage {
    let (mut socket, _) = connect_async(url).await.unwrap();
    socket.send(Message::text(text)).await.unwrap();
    next_message(&mut socket, WAIT).await.expect("a reply")
}

async fn next_message(socket: &mut Socket, wait: Duration) -> Option<ServerMessage> {
    loop {
        match timeout(wait, socket.next())
            .await
            .expect("a message in time")
        {
            Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            _ => return None,
        }
    }
}

/// An offer like the web client's: microphone line(s), then `slots` receive-only lines.
pub fn offer(
    rtc: &mut Rtc,
    microphones: usize,
    slots: usize,
) -> (String, str0m::change::SdpPendingOffer, Mid) {
    let mut api = rtc.sdp_api();
    let mics: Vec<_> = (0..microphones)
        .map(|_| api.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None))
        .collect();
    for _ in 0..slots {
        api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
    }
    let (offer, pending) = api.apply().unwrap();
    (offer.to_sdp_string(), pending, mics[0])
}

pub fn client_rtc() -> Rtc {
    Rtc::builder()
        .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
        .set_rtp_mode(true)
        .clear_codecs()
        .enable_opus(true, false)
        .build(Instant::now())
}

impl Client {
    pub async fn join(
        server: &TestServer,
        token: String,
        user: &str,
        muted: bool,
    ) -> Result<Self, ServerMessage> {
        let started = Instant::now();
        let udp = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let mut rtc = client_rtc();
        rtc.add_local_candidate(Candidate::host(udp.local_addr().unwrap(), "udp").unwrap());
        let (sdp, pending, mic) = offer(&mut rtc, 1, server.max_participants - 1);

        let (mut socket, _) = connect_async(&server.url).await.unwrap();
        let join = ClientMessage::Join { token, sdp, muted };
        socket
            .send(Message::text(serde_json::to_string(&join).unwrap()))
            .await
            .unwrap();
        let (answer, participants) = match next_message(&mut socket, WAIT).await.expect("a reply") {
            ServerMessage::Joined {
                sdp, participants, ..
            } => (sdp, participants),
            other => return Err(other),
        };
        let answer = str0m::change::SdpAnswer::from_sdp_string(&answer).unwrap();
        rtc.sdp_api().accept_answer(pending, answer).unwrap();

        let talking = Arc::new(AtomicBool::new(false));
        let heard = Arc::new(Mutex::new(Vec::new()));
        let (connected, on_connected) = tokio::sync::oneshot::channel();
        let media = tokio::spawn(run_media(
            rtc,
            udp,
            mic,
            user.into(),
            talking.clone(),
            heard.clone(),
            connected,
        ));
        timeout(WAIT, on_connected)
            .await
            .expect("media connects in time")
            .unwrap();
        Ok(Self {
            participants,
            time_to_connect: started.elapsed(),
            socket: Some(socket),
            talking,
            heard,
            media,
        })
    }

    pub fn talk(&self, on: bool) {
        self.talking.store(on, Ordering::Relaxed);
    }

    pub async fn set_muted(&mut self, muted: bool) {
        self.send(&ClientMessage::Mute { muted }).await;
    }

    pub async fn send(&mut self, message: &ClientMessage) {
        let socket = self.socket.as_mut().expect("signaling is open");
        socket
            .send(Message::text(serde_json::to_string(message).unwrap()))
            .await
            .unwrap();
    }

    /// The next signaling message, or `None` once the server has closed the socket.
    pub async fn message(&mut self) -> Option<ServerMessage> {
        self.message_within(WAIT).await
    }

    pub async fn message_within(&mut self, wait: Duration) -> Option<ServerMessage> {
        next_message(self.socket.as_mut().expect("signaling is open"), wait).await
    }

    /// Hangs up on purpose.
    pub async fn leave(mut self) {
        self.send(&ClientMessage::Leave).await;
        while self.message().await.is_some() {}
    }

    /// Cuts the WebSocket without a goodbye. Media carries on.
    pub fn drop_signaling(&mut self) {
        self.socket = None;
    }

    pub fn heard(&self) -> Vec<Heard> {
        self.heard.lock().unwrap().clone()
    }

    pub fn heard_from(&self, speaker: &str) -> Vec<Heard> {
        self.heard()
            .into_iter()
            .filter(|h| h.speaker == speaker)
            .collect()
    }

    /// Waits until `count` more packets from `speaker` have arrived.
    pub async fn wait_to_hear(&self, speaker: &str, count: usize) {
        let target = self.heard_from(speaker).len() + count;
        let wait = async {
            while self.heard_from(speaker).len() < target {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        timeout(WAIT, wait)
            .await
            .unwrap_or_else(|_| panic!("never heard {speaker}"));
    }

    /// Stops all UDP traffic but keeps the WebSocket open, like a network path dying.
    pub fn kill_media(&self) {
        self.media.abort();
    }
}

async fn run_media(
    mut rtc: Rtc,
    udp: UdpSocket,
    mic: Mid,
    user: String,
    talking: Arc<AtomicBool>,
    heard: Arc<Mutex<Vec<Heard>>>,
    connected: tokio::sync::oneshot::Sender<()>,
) {
    let local = udp.local_addr().unwrap();
    let mut connected = Some(connected);
    let mut buf = [0u8; 2048];
    let mut frames = tokio::time::interval(FRAME);
    // Start high, like a browser may: forwarding must not depend on the source's numbering.
    let (mut seq, mut time) = (60_000u64, 4_294_900_000u32);
    loop {
        let wake_at = loop {
            match rtc.poll_output().unwrap() {
                Output::Timeout(at) => break at,
                Output::Transmit(t) => {
                    let _ = udp.send_to(&t.contents, t.destination).await;
                }
                Output::Event(Event::Connected) => {
                    if let Some(connected) = connected.take() {
                        let _ = connected.send(());
                    }
                }
                Output::Event(Event::RtpPacket(packet)) => {
                    let ssrc = packet.header.ssrc;
                    let mid = rtc.direct_api().stream_rx(&ssrc).unwrap().mid();
                    let (sent, speaker) = packet.payload.split_at(16);
                    let sent =
                        Duration::from_nanos(u128::from_be_bytes(sent.try_into().unwrap()) as u64);
                    heard.lock().unwrap().push(Heard {
                        mid: mid.to_string(),
                        speaker: String::from_utf8(speaker.to_vec()).unwrap(),
                        seq: *packet.seq_no,
                        time: packet.header.timestamp,
                        level: packet.header.ext_vals.audio_level,
                        latency: clock().saturating_sub(sent),
                    });
                }
                Output::Event(_) => {}
            }
        };
        // Due already, usually because of a packet written below: don't add timer delay to it.
        if wake_at <= Instant::now() {
            rtc.handle_input(Input::Timeout(Instant::now())).unwrap();
            continue;
        }
        tokio::select! {
                    Ok((len, source)) = udp.recv_from(&mut buf) => {
                        if let Ok(receive) = Receive::new(Protocol::Udp, source, local, &buf[..len]) {
                            rtc.handle_input(Input::Receive(Instant::now(), receive)).unwrap();
                        }
                    }
                    _ = frames.tick() => {
                        if connected.is_none() && talking.load(Ordering::Relaxed) {
                            let opus = rtc.codec_config().params().iter().find(|p| p.spec().codec == Codec::Opus).unwrap().pt();
                            let mut payload = clock().as_nanos().to_be_bytes().to_vec();
                            payload.extend_from_slice(user.as_bytes());
                            let mut api = rtc.direct_api();
                            let stream = api.stream_tx_by_mid(mic, None).unwrap();
                            let ext_vals = ExtensionValues { audio_level: Some(LEVEL),
        voice_activity: Some(true), ..Default::default() };
                            stream.write_rtp(RtpWrite::new(opus, seq.into(), time, Instant::now(), payload).ext_vals(ext_vals));
                            seq += 1;
                        }
                        // The RTP clock keeps running through silence, as it does in a browser.
                        time = time.wrapping_add(960);
                    }
                    _ = tokio::time::sleep_until(wake_at.into()) => {
                        rtc.handle_input(Input::Timeout(Instant::now())).unwrap();
                    }
                }
    }
}

/// Monotonic time shared by every client in the test process.
fn clock() -> Duration {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    START.get_or_init(Instant::now).elapsed()
}
