//! Two native clients talking through the real voice server.

use std::sync::atomic::{AtomicBool, Ordering};

use bruisecord_comms::auth::{Access, Authenticator};
use bruisecord_comms::config::{Config, MediaAddr};
use bruisecord_comms::server::Server;
use bruisecord_voice_test::measure::{Delay, beeps, echo};
use bruisecord_voice_test::peer::Peer;
use bruisecord_voice_test::{FRAME, site::PEOPLE};

#[tokio::test(flavor = "multi_thread")]
async fn beeps_come_back_quickly_and_a_third_person_is_refused() {
    let local = "127.0.0.1:0".parse().unwrap();
    let config = Config {
        http_addr: local,
        media_addrs: vec![MediaAddr {
            bind: local,
            advertise: None,
        }],
        api_key: "key".into(),
        api_secret: "secret".into(),
        max_participants: PEOPLE,
        dev_page: false,
    };
    let server = Server::bind(&config).await.unwrap();
    let url = format!("ws://{}/v1/voice", server.http_addr().unwrap());
    tokio::spawn(server.run());
    let join = move |user: &str| {
        let token = Authenticator::new("key", "secret").mint(&Access {
            user_id: user.into(),
            room: "pair".into(),
            can_publish: true,
            can_subscribe: true,
        });
        Peer::connect(&url, &token, PEOPLE - 1)
    };

    let trips = tokio::task::spawn_blocking(move || {
        let (mut ann, mut bob) = (join("ann").unwrap(), join("bob").unwrap());
        assert!(join("cat").is_err());
        let done = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| echo(&mut bob, FRAME, || done.load(Ordering::Relaxed)));
            let trips = beeps(&mut ann, FRAME, 10);
            done.store(true, Ordering::Relaxed);
            trips
        })
    })
    .await
    .unwrap();
    let delay = Delay::from_round_trips(trips).expect("the beeps came back");
    // Encoding alone takes 7.5 ms. The upper limit leaves room for a busy CI machine.
    assert!((7.5..60.0).contains(&delay.median), "{delay:?}");
}
