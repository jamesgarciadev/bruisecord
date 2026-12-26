//! The downloadable app. Asks for a key, measures the delay, then lets the two people talk.

use std::io::Write;
use std::time::{Duration, Instant};

use bruisecord_voice_test::FRAME;
use bruisecord_voice_test::measure::{self, Delay};
use bruisecord_voice_test::peer::Peer;
use bruisecord_voice_test::site::{Call, Hello, Outcome, PEOPLE, Ticket, server_from_file_name};
use serde::Serialize;
use serde::de::DeserializeOwned;

/// How long to wait for the other person, and then for their result.
const PATIENCE: Duration = Duration::from_secs(30 * 60);
const RESULT_TIMEOUT: Duration = Duration::from_secs(60);

/// For running without questions: `--server HOST:PORT`, and `--create` or `--join KEY`.
#[derive(Default)]
struct Options {
    server: Option<String>,
    create: bool,
    join: Option<String>,
}

fn main() {
    let mut options = Options::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--server" => options.server = args.next(),
            "--create" => options.create = true,
            "--join" => options.join = args.next(),
            _ => return println!("Options: --server HOST:PORT, --create, --join KEY"),
        }
    }
    let unattended = options.create || options.join.is_some();
    println!("Bruisecord voice delay test\n");
    let result = run(options, unattended);
    if let Err(message) = &result {
        println!("\n{message}");
    }
    if unattended {
        std::process::exit(i32::from(result.is_err()));
    }
    // Opened by double-click, the window closes with the program.
    ask("\nPress Enter to close.");
}

fn run(options: Options, unattended: bool) -> Result<(), String> {
    let own_name = std::env::current_exe()
        .ok()
        .and_then(|path| path.file_name()?.to_str().map(str::to_owned));
    let server = options
        .server
        .or_else(|| server_from_file_name(&own_name?))
        .unwrap_or_else(|| ask("Address of the test page, like 192.168.1.20:8790: "));
    let site = Site::new(&server);

    let key = if options.create {
        String::new()
    } else {
        options.join.unwrap_or_else(|| {
            ask("Type the other person's 6-character key, or just press Enter to get a key: ")
        })
    };
    let hello = Hello {
        device: if cfg!(windows) {
            "Windows app"
        } else {
            "Test app"
        }
        .into(),
    };
    let creating = key.is_empty();
    if !creating && (key.len() != 6 || !key.chars().all(|c| c.is_ascii_hexdigit())) {
        return Err("A key has 6 characters: 0-9 and A-F.".into());
    }
    let ticket: Ticket = if creating {
        site.post("", &hello)?
    } else {
        site.post(&format!("/{key}/join"), &hello)?
    };
    let key = &ticket.key;
    let voice = format!("ws://{}:{}/v1/voice", site.host, ticket.voice_port);
    let mut peer = Peer::connect(&voice, &ticket.token, PEOPLE - 1)?;

    if creating {
        println!("\nYour key:  {key}\n\nGive it to the other person. Waiting for them...");
        site.wait(key, PATIENCE, |call| call.devices.len() == PEOPLE)?;
        println!("Measuring. This takes about 15 seconds.");
        std::thread::sleep(Duration::from_millis(1500));
        let delay = Delay::from_round_trips(measure::beeps(&mut peer, FRAME, measure::BEEPS));
        let stats = peer.playback().stats();
        println!(
            "Sound made up for missing packets: {:.1}%",
            stats.concealed as f64 * 100.0 / stats.played.max(1) as f64
        );
        site.post_result(key, &Outcome { delay })?;
    } else {
        println!("Measuring. This takes about 15 seconds.");
        let (done, on_done) = std::sync::mpsc::channel();
        let (waiting, waiting_key) = (site.clone(), key.clone());
        std::thread::spawn(move || {
            let result = waiting.wait(&waiting_key, RESULT_TIMEOUT, finished);
            let _ = done.send(result);
        });
        measure::echo(&mut peer, FRAME, || {
            !matches!(
                on_done.try_recv(),
                Err(std::sync::mpsc::TryRecvError::Empty)
            )
        });
    }

    let call = site.wait(key, RESULT_TIMEOUT, finished)?;
    let Some(delay) = call.delay else {
        return Err("The test sound didn't come back. Try again with a new key.".into());
    };
    println!("\nVoice delay, one way:  {:.0} ms", delay.median);
    println!(
        "Between {}. Half of the tests were {:.0}-{:.0} ms.",
        call.devices.join(" and "),
        delay.low,
        delay.high
    );
    if unattended {
        return Ok(());
    }
    talk(peer)
}

fn finished(call: &Call) -> bool {
    call.delay.is_some() || call.failed
}

#[cfg(windows)]
fn talk(peer: Peer) -> Result<(), String> {
    println!("\nMicrophones and speakers add more. To hear it for yourselves, put on headphones.");
    if !ask("Type T and press Enter to turn on your microphone and talk, or just Enter to finish: ")
        .eq_ignore_ascii_case("t")
    {
        return Ok(());
    }
    let (talking, microphone, speakers) = bruisecord_voice_test::devices::talk(peer)?;
    println!(
        "\nYour microphone is on. Windows hands over sound every {:.1} ms from the microphone and {:.1} ms to the speakers.",
        microphone, speakers
    );
    ask("Press Enter to stop. ");
    drop(talking);
    Ok(())
}

#[cfg(not(windows))]
fn talk(_: Peer) -> Result<(), String> {
    Ok(())
}

fn ask(question: &str) -> String {
    print!("{question}");
    let _ = std::io::stdout().flush();
    let mut answer = String::new();
    let _ = std::io::stdin().read_line(&mut answer);
    answer.trim().to_owned()
}

#[derive(Clone)]
struct Site {
    agent: ureq::Agent,
    /// With the port.
    address: String,
    host: String,
}

impl Site {
    fn new(server: &str) -> Self {
        let address = server
            .trim_start_matches("http://")
            .trim_end_matches('/')
            .to_owned();
        let host = address.split(':').next().unwrap_or_default().to_owned();
        let config = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(10)))
            .http_status_as_error(false)
            .build();
        Self {
            agent: config.into(),
            address,
            host,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("http://{}/api/calls{path}", self.address)
    }

    fn post<T: DeserializeOwned>(&self, path: &str, body: &impl Serialize) -> Result<T, String> {
        let sent = self.agent.post(self.url(path)).send_json(body);
        self.read(sent)?.read_json().map_err(|e| e.to_string())
    }

    fn post_result(&self, key: &str, outcome: &Outcome) -> Result<(), String> {
        let url = self.url(&format!("/{key}/result"));
        self.read(self.agent.post(url).send_json(outcome)).map(drop)
    }

    fn wait(
        &self,
        key: &str,
        patience: Duration,
        ready: impl Fn(&Call) -> bool,
    ) -> Result<Call, String> {
        let started = Instant::now();
        while started.elapsed() < patience {
            let got = self.agent.get(self.url(&format!("/{key}"))).call();
            let call = self.read(got)?.read_json().map_err(|e| e.to_string())?;
            if ready(&call) {
                return Ok(call);
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        Err("The other person took too long.".into())
    }

    /// Turns an error response into its message.
    fn read(
        &self,
        response: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<ureq::Body, String> {
        let response =
            response.map_err(|e| format!("Can't reach the test page at {}: {e}", self.address))?;
        let ok = response.status().is_success();
        let mut body = response.into_body();
        if ok {
            return Ok(body);
        }
        Err(body.read_to_string().unwrap_or_else(|e| e.to_string()))
    }
}
