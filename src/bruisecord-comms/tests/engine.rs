//! Drives the engine directly, in virtual time and without sockets.

mod common;

use std::net::SocketAddr;
use std::time::{Duration, Instant};

use bruisecord_comms::auth::Access;
use bruisecord_comms::engine::{Engine, JoinRequest, PeerId, RECONNECT_GRACE};
use bruisecord_comms::negotiate::Negotiator;
use bruisecord_comms::protocol::ServerMessage;
use common::{client_rtc, offer};
use str0m::change::SdpAnswer;
use str0m::media::Mid;
use str0m::net::{Protocol, Receive};
use str0m::rtp::RtpWrite;
use str0m::{Candidate, Input, Output, Rtc};
use tokio::sync::mpsc;

const SERVER: &str = "10.0.0.1:7891";

struct Browser {
    id: PeerId,
    rtc: Rtc,
    addr: SocketAddr,
    mic: Mid,
    events: mpsc::Receiver<ServerMessage>,
}

impl Browser {
    fn join(
        engine: &mut Engine,
        negotiator: &Negotiator,
        user: &str,
        addr: &str,
        now: Instant,
    ) -> Self {
        let addr = addr.parse().unwrap();
        let mut rtc = client_rtc();
        rtc.add_local_candidate(Candidate::host(addr, "udp").unwrap());
        let (sdp, pending, mic) = offer(&mut rtc, 1, 1);
        let access = Access {
            user_id: user.into(),
            room: "room".into(),
            can_publish: true,
            can_subscribe: true,
        };
        let peer = negotiator.accept(&sdp, now).unwrap();
        let (sender, events) = mpsc::channel(16);
        let request = JoinRequest {
            access,
            peer,
            muted: false,
            events: sender,
        };
        let joined = engine.join(request, now).unwrap();
        let answer = SdpAnswer::from_sdp_string(&joined.answer).unwrap();
        rtc.sdp_api().accept_answer(pending, answer).unwrap();
        Self {
            id: joined.id,
            rtc,
            addr,
            mic,
            events,
        }
    }

    /// Lets the browser act at `now` and returns the datagrams it sends.
    fn run(&mut self, now: Instant) -> Vec<Vec<u8>> {
        self.rtc.handle_input(Input::Timeout(now)).unwrap();
        let mut sent = Vec::new();
        loop {
            match self.rtc.poll_output().unwrap() {
                Output::Transmit(t) => sent.push(t.contents.to_vec()),
                Output::Event(_) => {}
                Output::Timeout(_) => return sent,
            }
        }
    }
}

#[test]
fn audio_is_forwarded_immediately_without_waiting_for_a_timer() {
    let server: SocketAddr = SERVER.parse().unwrap();
    let mut now = Instant::now();
    let mut engine = Engine::new(2);
    let negotiator = Negotiator::new(vec![server], 2);
    let mut browsers = [
        Browser::join(&mut engine, &negotiator, "ann", "10.0.0.2:1000", now),
        Browser::join(&mut engine, &negotiator, "bob", "10.0.0.3:1000", now),
    ];
    run_for(
        Duration::from_secs(2),
        &mut engine,
        &mut browsers,
        server,
        &mut now,
    );
    let [ann, bob] = &mut browsers;
    assert!(ann.rtc.is_connected() && bob.rtc.is_connected());

    now += Duration::from_millis(1);
    let opus = ann.rtc.codec_config().params()[0].pt();
    let mut api = ann.rtc.direct_api();
    let stream = api.stream_tx_by_mid(ann.mic, None).unwrap();
    stream.write_rtp(RtpWrite::new(opus, 1.into(), 0, now, vec![7; 80]));
    for datagram in ann.run(now) {
        engine.handle_datagram(ann.addr, server, &datagram, now);
    }

    // `handle_timeout` was not called, so the packet has to be here already.
    let to_bob = std::iter::from_fn(|| engine.poll_transmit())
        .filter(|t| t.destination == bob.addr && t.contents.len() > 80)
        .count();
    assert_eq!(to_bob, 1);
}

#[test]
fn a_seat_is_held_for_the_grace_period_and_then_given_up() {
    let server: SocketAddr = SERVER.parse().unwrap();
    let mut now = Instant::now();
    let mut engine = Engine::new(2);
    let negotiator = Negotiator::new(vec![server], 2);
    let mut browsers = [
        Browser::join(&mut engine, &negotiator, "ann", "10.0.0.2:1000", now),
        Browser::join(&mut engine, &negotiator, "bob", "10.0.0.3:1000", now),
    ];
    let mut run = |time, engine: &mut Engine, browsers: &mut _| {
        run_for(time, engine, browsers, server, &mut now);
        now
    };
    let lost_at = run(Duration::from_secs(2), &mut engine, &mut browsers);
    while browsers[0].events.try_recv().is_ok() {}

    // Bob's media stays healthy throughout; only his signaling is gone.
    engine.detach(browsers[1].id, lost_at);
    let almost = RECONNECT_GRACE - Duration::from_millis(100);
    run(almost, &mut engine, &mut browsers);
    assert_eq!(engine.counts().participants, 2);
    assert!(browsers[0].events.try_recv().is_err());

    run(Duration::from_millis(200), &mut engine, &mut browsers);
    assert_eq!(engine.counts().participants, 1);
    assert_eq!(
        browsers[0].events.try_recv().unwrap(),
        ServerMessage::ParticipantLeft { id: "bob".into() }
    );
}

fn run_for(
    time: Duration,
    engine: &mut Engine,
    browsers: &mut [Browser],
    server: SocketAddr,
    now: &mut Instant,
) {
    for _ in 0..time.as_millis() / 5 {
        *now += Duration::from_millis(5);
        for browser in browsers.iter_mut() {
            for datagram in browser.run(*now) {
                engine.handle_datagram(browser.addr, server, &datagram, *now);
            }
        }
        engine.handle_timeout(*now);
        while let Some(t) = engine.poll_transmit() {
            let browser = browsers
                .iter_mut()
                .find(|b| b.addr == t.destination)
                .unwrap();
            let receive = Receive::new(Protocol::Udp, server, browser.addr, &t.contents).unwrap();
            browser
                .rtc
                .handle_input(Input::Receive(*now, receive))
                .unwrap();
        }
    }
}
