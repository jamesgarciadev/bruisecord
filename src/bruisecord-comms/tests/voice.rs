//! End-to-end tests against the real service: WebSocket signaling plus encrypted UDP media.

mod common;

use std::time::{Duration, Instant};

use bruisecord_comms::protocol::{ClientMessage, ErrorCode, ServerMessage};
use common::network::Conditions;
use common::{Client, Heard, LEVEL, TestServer, client_rtc, offer, send_raw};

fn assert_gapless(heard: &[Heard]) {
    for pair in heard.windows(2) {
        assert_eq!(
            pair[1].seq,
            pair[0].seq + 1,
            "sequence gap between {pair:?}"
        );
        let step = pair[1].time.wrapping_sub(pair[0].time);
        assert!(
            (1..u32::MAX / 2).contains(&step),
            "time went backwards between {pair:?}"
        );
    }
}

fn error_code(message: Option<ServerMessage>) -> ErrorCode {
    match message {
        Some(ServerMessage::Error { code, .. }) => code,
        other => panic!("expected an error, got {other:?}"),
    }
}

async fn expect_joined(client: &mut Client, user: &str) -> String {
    match client.message().await {
        Some(ServerMessage::ParticipantJoined { participant }) if participant.id == user => {
            participant.mid.expect("a slot")
        }
        other => panic!("expected {user} to join, got {other:?}"),
    }
}

async fn expect_left(client: &mut Client, user: &str) {
    assert_eq!(
        client.message().await,
        Some(ServerMessage::ParticipantLeft { id: user.into() })
    );
}

#[tokio::test]
async fn two_participants_hear_each_other_on_the_announced_slots() {
    let server = TestServer::start(4).await;
    let mut ann = server.join("room", "ann").await;
    let bob = server.join("room", "bob").await;

    // The late joiner learns about ann from `joined`; ann learns about bob from an event.
    assert_eq!(bob.participants.len(), 1);
    assert_eq!(bob.participants[0].id, "ann");
    let bob_slot = expect_joined(&mut ann, "bob").await;

    ann.talk(true);
    bob.talk(true);
    bob.wait_to_hear("ann", 25).await;
    ann.wait_to_hear("bob", 25).await;

    assert!(
        ann.heard()
            .iter()
            .all(|h| h.speaker == "bob" && h.mid == bob_slot)
    );
    assert!(
        bob.heard()
            .iter()
            .all(|h| h.speaker == "ann" && Some(&h.mid) == bob.participants[0].mid.as_ref())
    );
    assert_gapless(&ann.heard());
    assert_gapless(&bob.heard());
    // Browsers show who is speaking from this.
    assert!(ann.heard().iter().all(|h| h.level == Some(LEVEL)));
}

#[tokio::test]
async fn a_reused_slot_continues_seamlessly_with_the_next_speaker() {
    let server = TestServer::start(2).await;
    let mut listener = server.join("room", "listener").await;

    let ann = server.join("room", "ann").await;
    let first = expect_joined(&mut listener, "ann").await;
    ann.talk(true);
    listener.wait_to_hear("ann", 10).await;
    ann.leave().await;
    expect_left(&mut listener, "ann").await;

    let bob = server.join("room", "bob").await;
    let second = expect_joined(&mut listener, "bob").await;
    bob.talk(true);
    listener.wait_to_hear("bob", 10).await;

    assert_eq!(first, second);
    assert_gapless(&listener.heard());
}

#[tokio::test]
async fn mute_is_enforced_by_the_server_and_leaves_no_gap() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    let mut bob = server.join("room", "bob").await;
    ann.talk(true); // Never stops sending, so any silence below is the server's doing.
    bob.wait_to_hear("ann", 10).await;

    ann.set_muted(true).await;
    let update = |muted| {
        Some(ServerMessage::ParticipantUpdated {
            id: "ann".into(),
            muted,
        })
    };
    assert_eq!(bob.message().await, update(true));
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = bob.heard().len();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(bob.heard().len(), before);

    ann.set_muted(false).await;
    assert_eq!(bob.message().await, update(false));
    bob.wait_to_hear("ann", 10).await;
    assert_gapless(&bob.heard());
}

#[tokio::test]
async fn joining_muted_is_announced_and_silent() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    let bob = Client::join(&server, server.token("room", "bob"), "bob", true)
        .await
        .unwrap();
    match ann.message().await {
        Some(ServerMessage::ParticipantJoined { participant }) => assert!(participant.muted),
        other => panic!("{other:?}"),
    }
    bob.talk(true);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(ann.heard().is_empty());
}

#[tokio::test]
async fn rooms_are_isolated() {
    let server = TestServer::start(4).await;
    let ann = server.join("one", "ann").await;
    let bob = server.join("one", "bob").await;
    let eve = server.join("two", "eve").await;
    assert!(eve.participants.is_empty());
    ann.talk(true);
    bob.wait_to_hear("ann", 25).await;
    assert!(eve.heard().is_empty());
}

#[tokio::test]
async fn publish_and_subscribe_grants_are_enforced() {
    let server = TestServer::start(4).await;
    let ann = server.join("room", "ann").await;
    let mute_only = server.token_with("room", "no-publish", false, true);
    let no_publish = Client::join(&server, mute_only, "no-publish", false)
        .await
        .unwrap();
    let deaf_only = server.token_with("room", "no-subscribe", true, false);
    let no_subscribe = Client::join(&server, deaf_only, "no-subscribe", false)
        .await
        .unwrap();
    assert!(no_subscribe.participants.iter().all(|p| p.mid.is_none()));

    for client in [&ann, &no_publish, &no_subscribe] {
        client.talk(true);
    }
    ann.wait_to_hear("no-subscribe", 25).await;
    no_publish.wait_to_hear("ann", 25).await;
    assert!(ann.heard_from("no-publish").is_empty());
    assert!(no_subscribe.heard().is_empty());
}

#[tokio::test]
async fn bad_tokens_and_messages_are_rejected() {
    let server = TestServer::start(2).await;
    let join = |token: &str, sdp: &str| {
        serde_json::to_string(&ClientMessage::Join {
            token: token.into(),
            sdp: sdp.into(),
            muted: false,
        })
        .unwrap()
    };
    let good = server.token("room", "ann");
    let (too_few_slots, _, _) = offer(&mut client_rtc(), 1, 0);
    let (two_microphones, _, _) = offer(&mut client_rtc(), 2, 1);

    for (message, expected) in [
        (
            join("forged", "v=0"),
            (ErrorCode::Unauthorized, "token is invalid"),
        ),
        (
            join(&server.token("", "ann"), "v=0"),
            (ErrorCode::Forbidden, "doesn't allow joining"),
        ),
        (
            join(&good, "not sdp"),
            (ErrorCode::BadOffer, "unreadable SDP"),
        ),
        (
            join(&good, &too_few_slots),
            (ErrorCode::BadOffer, "needs 1 recvonly audio lines, got 0"),
        ),
        (
            join(&good, &two_microphones),
            (ErrorCode::BadOffer, "exactly 1 sending audio line, got 2"),
        ),
        (
            r#"{"type":"mute","muted":true}"#.into(),
            (ErrorCode::BadRequest, "must be a valid join"),
        ),
        (
            "garbage".into(),
            (ErrorCode::BadRequest, "must be a valid join"),
        ),
    ] {
        match send_raw(&server.url, &message).await {
            ServerMessage::Error { code, message } => {
                assert_eq!(code, expected.0, "{message}");
                assert!(message.contains(expected.1), "{message}");
            }
            other => panic!("expected an error, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn a_full_room_turns_people_away() {
    let server = TestServer::start(2).await;
    let _ann = server.join("room", "ann").await;
    let bob = server.join("room", "bob").await;
    let rejected = Client::join(&server, server.token("room", "eve"), "eve", false)
        .await
        .err();
    assert_eq!(error_code(rejected), ErrorCode::RoomFull);

    bob.leave().await;
    server.join("room", "eve").await;
}

#[tokio::test]
async fn joining_again_takes_over_the_seat_even_in_a_full_room() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    let mut bob_old = server.join("room", "bob").await;
    expect_joined(&mut ann, "bob").await;

    let bob_new = server.join("room", "bob").await;
    assert_eq!(error_code(bob_old.message().await), ErrorCode::Replaced);
    assert_eq!(bob_old.message().await, None);
    ann.talk(true);
    bob_new.wait_to_hear("ann", 10).await;
    bob_new.talk(true);
    ann.wait_to_hear("bob", 10).await;

    // The next thing ann is told is that bob left for good, so the switch was never announced.
    bob_new.leave().await;
    expect_left(&mut ann, "bob").await;
}

#[tokio::test]
async fn joining_another_room_leaves_the_first_one() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("one", "ann").await;
    let _bob = server.join("one", "bob").await;
    expect_joined(&mut ann, "bob").await;
    let elsewhere = server.join("two", "bob").await;
    expect_left(&mut ann, "bob").await;
    assert!(elsewhere.participants.is_empty());
}

#[tokio::test]
async fn losing_signaling_keeps_the_audio_and_reconnecting_goes_unnoticed() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    let mut bob = server.join("room", "bob").await;
    let slot = expect_joined(&mut ann, "bob").await;
    ann.talk(true);
    bob.talk(true);
    ann.wait_to_hear("bob", 10).await;

    bob.drop_signaling();
    tokio::time::sleep(Duration::from_millis(200)).await;
    ann.wait_to_hear("bob", 10).await;
    bob.wait_to_hear("ann", 10).await;

    // Joins muted this time: that change is the only thing ann should be told about.
    let mut again = Client::join(&server, server.token("room", "bob"), "bob", true)
        .await
        .unwrap();
    assert_eq!(again.participants[0].id, "ann");
    again.wait_to_hear("ann", 10).await;
    again.talk(true);
    again.set_muted(false).await;
    for muted in [true, false] {
        let id = "bob".into();
        let update = ServerMessage::ParticipantUpdated { id, muted };
        assert_eq!(ann.message().await, Some(update));
    }
    ann.wait_to_hear("bob", 10).await;
    assert!(ann.heard().iter().all(|h| h.mid == slot));
    assert_gapless(&ann.heard());
}

#[tokio::test]
async fn audio_returns_within_two_seconds_of_a_network_outage() {
    let (server, network) = TestServer::start_behind_network(2).await;
    let ann = server.join("room", "ann").await;
    let bob = server.join("room", "bob").await;
    ann.talk(true);
    bob.wait_to_hear("ann", 10).await;

    network.set(Conditions {
        down: true,
        ..Default::default()
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let before = bob.heard().len();
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(bob.heard().len(), before, "the outage is real");

    network.set(Conditions::default());
    let back = Instant::now();
    bob.wait_to_hear("ann", 1).await;
    println!("audio returned after {:?}", back.elapsed());
    assert!(back.elapsed() < Duration::from_secs(2));
}

#[tokio::test]
async fn a_lossy_jittery_network_still_carries_the_call() {
    let (server, network) = TestServer::start_behind_network(2).await;
    network.set(Conditions {
        loss_percent: 5,
        jitter: Duration::from_millis(30),
        down: false,
    });
    let ann = server.join("room", "ann").await;
    let bob = server.join("room", "bob").await;
    ann.talk(true);
    tokio::time::sleep(Duration::from_secs(6)).await;

    let heard = bob.heard_from("ann");
    let seqs: std::collections::BTreeSet<_> = heard.iter().map(|h| h.seq).collect();
    assert_eq!(seqs.len(), heard.len(), "no packet arrives twice");
    assert!(
        heard.windows(2).any(|pair| pair[1].seq < pair[0].seq),
        "the network really reorders"
    );

    // Lost packets must show up as gaps of the right size, or the browser can't conceal them.
    let first = heard.iter().min_by_key(|h| h.seq).unwrap();
    for h in &heard {
        let frames = (h.seq - first.seq) as u32;
        assert_eq!(h.time.wrapping_sub(first.time), frames * 960);
    }

    // Two trips at 5% loss each leave about 90%. The server itself must lose nothing.
    let sent = seqs.last().unwrap() - seqs.first().unwrap() + 1;
    let arrived = heard.len() as f64 / sent as f64;
    println!(
        "{:.1}% of {sent} packets arrived; joined in {:?} and {:?}",
        arrived * 100.0,
        ann.time_to_connect,
        bob.time_to_connect
    );
    assert!((0.82..0.97).contains(&arrived), "{arrived}");
}

#[tokio::test]
async fn message_floods_are_cut_off() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    for i in 0..21 {
        ann.set_muted(i % 2 == 0).await;
    }
    assert_eq!(error_code(ann.message().await), ErrorCode::RateLimited);
}

/// Slow by nature: it waits for the real ICE consent timeout.
#[tokio::test]
async fn a_dead_media_path_does_not_leave_a_ghost() {
    let server = TestServer::start(2).await;
    let mut ann = server.join("room", "ann").await;
    let mut bob = server.join("room", "bob").await;
    expect_joined(&mut ann, "bob").await;

    let started = Instant::now();
    bob.kill_media();
    // Bible §6.3: ghosts must be gone within 30 s.
    let left = ann.message_within(Duration::from_secs(30)).await;
    assert_eq!(
        left,
        Some(ServerMessage::ParticipantLeft { id: "bob".into() })
    );
    println!("ghost removed after {:?}", started.elapsed());
    assert_eq!(error_code(bob.message().await), ErrorCode::MediaLost);
}

/// The design's scale target: 20 people in one channel, everyone hearing everyone.
#[tokio::test(flavor = "multi_thread")]
async fn a_full_room_of_20_hears_everyone_with_low_latency() {
    const PEOPLE: usize = 20;
    const TALKING: Duration = Duration::from_secs(3);
    let server = TestServer::start(PEOPLE).await;
    let mut clients = Vec::new();
    for i in 0..PEOPLE {
        clients.push(server.join("room", &format!("user-{i}")).await);
    }
    clients.iter().for_each(|c| c.talk(true));
    tokio::time::sleep(TALKING).await;
    clients.iter().for_each(|c| c.talk(false));
    tokio::time::sleep(Duration::from_millis(300)).await;

    let mut latencies = Vec::new();
    for (i, listener) in clients.iter().enumerate() {
        for speaker in (0..PEOPLE).filter(|s| *s != i) {
            let heard = listener.heard_from(&format!("user-{speaker}"));
            assert!(
                heard.len() > 100,
                "user-{i} heard only {} packets from user-{speaker}",
                heard.len()
            );
            assert_gapless(&heard);
            latencies.extend(heard.iter().map(|h| h.latency));
        }
    }
    latencies.sort();
    let percentile = |p: usize| latencies[(latencies.len() - 1) * p / 100];
    let mut connects: Vec<_> = clients.iter().map(|c| c.time_to_connect).collect();
    connects.sort();
    println!(
        "{} packets: p50 {:?}, p95 {:?}, p99 {:?}; time to connect: median {:?}, max {:?}",
        latencies.len(),
        percentile(50),
        percentile(95),
        percentile(99),
        connects[PEOPLE / 2],
        connects[PEOPLE - 1],
    );
    // Generous, so a busy CI machine running a debug build doesn't flake.
    assert!(percentile(95) < Duration::from_millis(50));
}
