//! A voice connection for native programs: what the browser's WebRTC does, on plain threads.
//!
//! Every packet is sent and received the moment it is ready. Nothing waits for a timer, because
//! Windows timers are too coarse for that.

use std::io;
use std::net::{TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use bruisecord_comms::protocol::{ClientMessage, ServerMessage};
use str0m::format::Codec;
use str0m::media::{Direction, MediaKind, Mid, Pt};
use str0m::net::{Protocol, Receive};
use str0m::rtp::RtpWrite;
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

use crate::codec::Encoder;
use crate::jitter::{JitterBuffer, Stats};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How often the threads check whether to stop.
const POLL: Duration = Duration::from_millis(50);

/// A made-up bad network, applied to everything sent and again to everything received.
#[derive(Debug, Clone, Copy, Default)]
pub struct Conditions {
    pub loss_percent: f64,
    /// Each packet is held for a random time up to this.
    pub jitter: Duration,
}

impl Conditions {
    fn fate(&self) -> Option<Duration> {
        let random = || f64::from(getrandom::u32().unwrap_or(0)) / f64::from(u32::MAX);
        (random() * 100.0 >= self.loss_percent).then(|| self.jitter.mul_f64(random()))
    }
}

enum Held {
    Outgoing(Vec<u8>, std::net::SocketAddr),
    Incoming(Vec<u8>, std::net::SocketAddr),
}

struct Shared {
    rtc: Mutex<Rtc>,
    socket: UdpSocket,
    playback: Mutex<JitterBuffer>,
    conditions: Mutex<Option<Conditions>>,
    held: Mutex<Vec<(Instant, Held)>>,
    connected: AtomicBool,
    /// Set when hanging up, and also when the connection is lost.
    stopped: AtomicBool,
}

pub struct Peer {
    shared: Arc<Shared>,
    microphone: Mid,
    opus: Pt,
    encoder: Encoder,
    /// Position of the next frame. RTP allows starting anywhere.
    seq: u64,
    time: u32,
    threads: Vec<JoinHandle<()>>,
}

type Signaling = WebSocket<MaybeTlsStream<TcpStream>>;

impl Peer {
    /// Joins the room the token is for. `others` is the most people who can be there already.
    pub fn connect(url: &str, token: &str, others: usize) -> Result<Self, String> {
        let (mut signaling, _) =
            tungstenite::connect(url).map_err(|e| format!("can't reach {url}: {e}"))?;
        let MaybeTlsStream::Plain(tcp) = signaling.get_ref() else {
            return Err("only ws:// addresses are supported".into());
        };
        tcp.set_read_timeout(Some(CONNECT_TIMEOUT)).map_err(text)?;
        // The address that reaches the server's HTTP port also reaches its media port.
        let ip = tcp.local_addr().map_err(text)?.ip();
        let socket = UdpSocket::bind((ip, 0)).map_err(text)?;
        socket.set_read_timeout(Some(POLL)).map_err(text)?;

        let now = Instant::now();
        let mut rtc = Rtc::builder()
            .set_crypto_provider(Arc::new(str0m::crypto::from_feature_flags()))
            .set_rtp_mode(true)
            .clear_codecs()
            .enable_opus(true, false)
            .build(now);
        let local = socket.local_addr().map_err(text)?;
        rtc.add_local_candidate(Candidate::host(local, "udp").map_err(text)?);
        let mut api = rtc.sdp_api();
        let microphone = api.add_media(MediaKind::Audio, Direction::SendOnly, None, None, None);
        for _ in 0..others {
            api.add_media(MediaKind::Audio, Direction::RecvOnly, None, None, None);
        }
        let (offer, pending) = api.apply().ok_or("nothing to offer")?;

        let join = ClientMessage::Join {
            token: token.into(),
            sdp: offer.to_sdp_string(),
            muted: false,
        };
        signaling.send(json(&join)).map_err(text)?;
        let answer = match read(&mut signaling)? {
            Some(ServerMessage::Joined { sdp, .. }) => sdp,
            Some(ServerMessage::Error { message, .. }) => return Err(message),
            _ => return Err("the server didn't answer".into()),
        };
        let answer = str0m::change::SdpAnswer::from_sdp_string(&answer).map_err(text)?;
        rtc.sdp_api().accept_answer(pending, answer).map_err(text)?;
        let opus = rtc
            .codec_config()
            .params()
            .iter()
            .find(|p| p.spec().codec == Codec::Opus)
            .ok_or("the server doesn't support Opus")?
            .pt();

        let shared = Arc::new(Shared {
            rtc: Mutex::new(rtc),
            socket,
            playback: Mutex::new(JitterBuffer::new(now)),
            conditions: Mutex::default(),
            held: Mutex::default(),
            connected: AtomicBool::new(false),
            stopped: AtomicBool::new(false),
        });
        let (ready, on_ready) = mpsc::channel();
        let receiving = shared.clone();
        let listening = shared.clone();
        let threads = vec![
            std::thread::spawn(move || receiving.receive(&ready)),
            std::thread::spawn(move || listening.signal(signaling)),
        ];
        // Built first, so an early return below still stops the threads.
        let peer = Self {
            shared,
            microphone,
            opus,
            encoder: Encoder::new(),
            seq: 1,
            time: 0,
            threads,
        };
        on_ready
            .recv_timeout(CONNECT_TIMEOUT)
            .map_err(|_| "the voice connection couldn't be made. A firewall may be blocking UDP")?;
        Ok(peer)
    }

    pub fn simulate(&mut self, conditions: Conditions) {
        *self.shared.conditions.lock().unwrap() = Some(conditions);
        let shared = self.shared.clone();
        self.threads
            .push(std::thread::spawn(move || shared.release_held()));
    }

    /// Encodes and sends one frame.
    pub fn send(&mut self, pcm: &[f32]) {
        let packet = self.encoder.encode(pcm);
        let now = Instant::now();
        let mut rtc = self.shared.rtc.lock().unwrap();
        let mut api = rtc.direct_api();
        if let Some(stream) = api.stream_tx_by_mid(self.microphone, None) {
            stream.write_rtp(RtpWrite::new(
                self.opus,
                self.seq.into(),
                self.time,
                now,
                packet,
            ));
        }
        self.seq += 1;
        self.time = self.time.wrapping_add(pcm.len() as u32);
        self.shared.drain(&mut rtc, now);
    }

    pub fn playback(&self) -> Playback {
        Playback(self.shared.clone())
    }

    pub fn is_alive(&self) -> bool {
        !self.shared.stopped.load(Ordering::Relaxed)
    }
}

/// The receiving side of a [`Peer`], for a speaker thread.
pub struct Playback(Arc<Shared>);

impl Playback {
    /// Fills `out` with the sound to play now.
    pub fn pull(&self, out: &mut [f32]) {
        self.0.playback.lock().unwrap().pull(out, Instant::now());
    }

    pub fn stats(&self) -> Stats {
        self.0.playback.lock().unwrap().stats()
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.shared.stopped.store(true, Ordering::Relaxed);
        for thread in self.threads.drain(..) {
            let _ = thread.join();
        }
    }
}

impl Shared {
    fn running(&self) -> bool {
        !self.stopped.load(Ordering::Relaxed)
    }

    /// What the simulated network does to the next packet, if there is one: a delay, or a loss.
    fn fate(&self) -> Option<Option<Duration>> {
        let conditions = *self.conditions.lock().unwrap();
        conditions.map(|c| c.fate())
    }

    fn receive(&self, ready: &mpsc::Sender<()>) {
        crate::prioritize_thread();
        self.drain(&mut self.rtc.lock().unwrap(), Instant::now());
        let mut buf = [0; 2048];
        let mut announced = false;
        while self.running() {
            // Errors are timeouts, or Windows reporting an earlier send that didn't arrive.
            if let Ok((len, source)) = self.socket.recv_from(&mut buf) {
                let data = &buf[..len];
                match self.fate() {
                    None => self.accept(data, source),
                    Some(Some(delay)) => self.hold(delay, Held::Incoming(data.to_vec(), source)),
                    Some(None) => {}
                }
            }
            let now = Instant::now();
            let mut rtc = self.rtc.lock().unwrap();
            if rtc.handle_input(Input::Timeout(now)).is_err() {
                self.stopped.store(true, Ordering::Relaxed);
            }
            self.drain(&mut rtc, now);
            if !announced && self.connected.load(Ordering::Relaxed) {
                announced = true;
                let _ = ready.send(());
            }
        }
    }

    fn accept(&self, data: &[u8], source: std::net::SocketAddr) {
        let Ok(local) = self.socket.local_addr() else {
            return;
        };
        let Ok(receive) = Receive::new(Protocol::Udp, source, local, data) else {
            return;
        };
        let now = Instant::now();
        let mut rtc = self.rtc.lock().unwrap();
        if rtc.handle_input(Input::Receive(now, receive)).is_ok() {
            self.drain(&mut rtc, now);
        }
    }

    /// Acts on everything the connection wants done.
    fn drain(&self, rtc: &mut Rtc, now: Instant) {
        let mut caught_up = false;
        loop {
            match rtc.poll_output() {
                Ok(Output::Transmit(t)) => match self.fate() {
                    None => {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                    Some(Some(delay)) => {
                        self.hold(delay, Held::Outgoing(t.contents.to_vec(), t.destination));
                    }
                    Some(None) => {}
                },
                // Written packets only come out once str0m is told the time.
                Ok(Output::Timeout(at)) if at <= now && !caught_up => {
                    caught_up = true;
                    if rtc.handle_input(Input::Timeout(now)).is_err() {
                        break;
                    }
                }
                Ok(Output::Timeout(_)) => return,
                Ok(Output::Event(Event::Connected)) => {
                    self.connected.store(true, Ordering::Relaxed);
                }
                Ok(Output::Event(Event::RtpPacket(packet))) => {
                    let time = packet.header.timestamp;
                    let mut playback = self.playback.lock().unwrap();
                    playback.push(time, packet.payload.to_vec(), now);
                }
                Ok(Output::Event(
                    Event::IceConnectionStateChange(IceConnectionState::Disconnected)
                    | Event::Closed,
                ))
                | Err(_) => break,
                Ok(Output::Event(_)) => {}
            }
        }
        self.stopped.store(true, Ordering::Relaxed);
    }

    /// Keeps the WebSocket alive, and says goodbye at the end.
    fn signal(&self, mut signaling: Signaling) {
        if let MaybeTlsStream::Plain(tcp) = signaling.get_ref() {
            let _ = tcp.set_read_timeout(Some(POLL));
        }
        while self.running() {
            match signaling.read() {
                Ok(_) => {} // Pings are answered by the library.
                Err(tungstenite::Error::Io(e)) if is_timeout(&e) => {}
                Err(_) => {
                    self.stopped.store(true, Ordering::Relaxed);
                    return;
                }
            }
        }
        let _ = signaling.send(json(&ClientMessage::Leave));
        let _ = signaling.close(None);
        let _ = signaling.flush();
    }

    fn hold(&self, delay: Duration, what: Held) {
        let mut held = self.held.lock().unwrap();
        held.push((Instant::now() + delay, what));
    }

    /// Delivers packets the simulated network was holding.
    fn release_held(&self) {
        crate::prioritize_thread();
        while self.running() {
            std::thread::sleep(Duration::from_micros(500));
            let now = Instant::now();
            let mut due: Vec<_> = {
                let mut held = self.held.lock().unwrap();
                held.extract_if(.., |(at, _)| *at <= now).collect()
            };
            due.sort_by_key(|(at, _)| *at);
            for (_, packet) in due {
                match packet {
                    Held::Outgoing(data, to) => {
                        let _ = self.socket.send_to(&data, to);
                    }
                    Held::Incoming(data, source) => self.accept(&data, source),
                }
            }
        }
    }
}

fn read(signaling: &mut Signaling) -> Result<Option<ServerMessage>, String> {
    loop {
        match signaling.read().map_err(text)? {
            Message::Text(body) => return serde_json::from_str(&body).map(Some).map_err(text),
            Message::Close(_) => return Ok(None),
            _ => {}
        }
    }
}

fn json(message: &ClientMessage) -> Message {
    Message::text(serde_json::to_string(message).expect("messages are plain data"))
}

fn is_timeout(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
    )
}

fn text(error: impl std::fmt::Display) -> String {
    error.to_string()
}
