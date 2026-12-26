//! Runs the test page and its own voice server, or a benchmark of the native sound engine.

use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use bruisecord_comms::auth::{Access, Authenticator};
use bruisecord_comms::config::{Config, MediaAddr};
use bruisecord_comms::server::Server;
use bruisecord_voice_test::RATE;
use bruisecord_voice_test::measure::{self, Delay};
use bruisecord_voice_test::peer::{Conditions, Peer};
use bruisecord_voice_test::site::{PEOPLE, Site};

const HELP: &str = "Usage:
  voice-test-server                 serve the test to this network
  voice-test-server --local         serve it to this computer only
  voice-test-server bench           measure the native sound engine on this computer";
const PAGE_PORT: u16 = 8790;
const VOICE_PORT: u16 = 8791;
const MEDIA_PORT: u16 = 8792;

type Error = Box<dyn std::error::Error>;

#[tokio::main]
async fn main() -> Result<(), Error> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => serve(network_address()?).await,
        ["--local"] => serve(Ipv4Addr::LOCALHOST.into()).await,
        ["bench"] => bench().await,
        _ => {
            println!("{HELP}");
            Ok(())
        }
    }
}

async fn serve(ip: IpAddr) -> Result<(), Error> {
    let (voice, auth) = voice_server(ip, VOICE_PORT, MEDIA_PORT).await?;
    let app = std::env::current_exe()?.with_file_name("bruisecord-voice-test.exe");
    let app: Option<PathBuf> = app.exists().then_some(app);
    if app.is_none() {
        println!("The Windows download is missing. Build it with: cargo build --release");
    }
    let page = tokio::net::TcpListener::bind((ip, PAGE_PORT)).await?;
    println!("Open this on both devices:  http://{ip}:{PAGE_PORT}\nPress Ctrl+C to stop.");
    tokio::select! {
        result = voice.run() => result?,
        result = axum::serve(page, Site::new(auth, VOICE_PORT, app).routes()) => result?,
    }
    Ok(())
}

async fn voice_server(ip: IpAddr, http: u16, media: u16) -> Result<(Server, Authenticator), Error> {
    // Tokens are only ever made and checked by this process, so the secret can be new every time.
    let mut secret = [0; 32];
    getrandom::fill(&mut secret)?;
    let secret: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
    let config = Config {
        http_addr: SocketAddr::new(ip, http),
        media_addrs: vec![MediaAddr {
            bind: SocketAddr::new(ip, media),
            advertise: None,
        }],
        api_key: "voice-test".into(),
        api_secret: secret.clone(),
        max_participants: PEOPLE,
        dev_page: false,
    };
    let auth = Authenticator::new(&config.api_key, &secret);
    Ok((Server::bind(&config).await?, auth))
}

/// This computer's address on the network it uses to reach others. Sends nothing.
fn network_address() -> Result<IpAddr, Error> {
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    socket.connect("192.0.2.1:9")?; // Reserved for documentation, so nobody's address.
    Ok(socket.local_addr()?.ip())
}

/// Two native clients in this process, over the real server.
async fn bench() -> Result<(), Error> {
    let (server, auth) = voice_server(Ipv4Addr::LOCALHOST.into(), 0, 0).await?;
    let url = format!("ws://{}/v1/voice", server.http_addr()?);
    let voice = tokio::spawn(server.run());

    let network = |loss_percent, jitter_ms| {
        Some(Conditions {
            loss_percent,
            jitter: Duration::from_millis(jitter_ms),
        })
    };
    let cases = [
        ("5 ms packets", 240, None),
        ("2.5 ms packets", 120, None),
        ("10 ms packets", 480, None),
        (
            "5 ms packets, up to 5 ms jitter per hop",
            240,
            network(0.0, 5),
        ),
        (
            "5 ms packets, up to 20 ms jitter per hop",
            240,
            network(0.0, 20),
        ),
        ("5 ms packets, 1% loss per hop", 240, network(1.0, 0)),
    ];
    println!("One-way delay, median (middle half), and sound made up for missing packets");
    for (i, (name, frame, conditions)) in cases.into_iter().enumerate() {
        let token = |who: &str| {
            auth.mint(&Access {
                user_id: format!("{who}-{i}"),
                room: format!("bench-{i}"),
                can_publish: true,
                can_subscribe: true,
            })
        };
        let (url, a, b) = (url.clone(), token("a"), token("b"));
        let row =
            tokio::task::spawn_blocking(move || measure_pair(&url, &a, &b, frame, conditions))
                .await??;
        println!("{name:<42} {row}");
    }
    voice.abort();
    Ok(())
}

fn measure_pair(
    url: &str,
    caller: &str,
    echoer: &str,
    frame: usize,
    conditions: Option<Conditions>,
) -> Result<String, String> {
    let mut caller = Peer::connect(url, caller, PEOPLE - 1)?;
    let mut echoer = Peer::connect(url, echoer, PEOPLE - 1)?;
    if let Some(conditions) = conditions {
        caller.simulate(conditions);
        echoer.simulate(conditions);
    }
    let done = AtomicBool::new(false);
    let trips = std::thread::scope(|scope| {
        scope.spawn(|| measure::echo(&mut echoer, frame, || done.load(Ordering::Relaxed)));
        let trips = measure::beeps(&mut caller, frame, measure::BEEPS);
        done.store(true, Ordering::Relaxed);
        trips
    });
    let stats = caller.playback().stats();
    let made_up = stats.concealed as f64 * 100.0 / stats.played.max(1) as f64;
    let heard = trips.len();
    Ok(match Delay::from_round_trips(trips) {
        Some(d) => format!(
            "{:5.1} ms ({:.1}-{:.1})  {made_up:.1}%  {heard}/{} beeps, {:.0} s of sound",
            d.median,
            d.low,
            d.high,
            measure::BEEPS,
            stats.played as f64 / RATE as f64
        ),
        None => format!("only {heard} echoes came back"),
    })
}
