//! What both apps do: get or enter a key, connect, and measure the delay with the other person.

use std::time::{Duration, Instant};

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::FRAME;
use crate::measure::{self, Delay};
use crate::peer::Peer;
use crate::site::{Call, Hello, Outcome, PEOPLE, Ticket};

/// How long to wait for the other person, and then for their result.
const PATIENCE: Duration = Duration::from_secs(30 * 60);
const RESULT_TIMEOUT: Duration = Duration::from_secs(60);

/// Progress to show the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Step {
    Connecting,
    /// Give this key to the other person.
    Waiting(String),
    Measuring,
}

pub struct Finished {
    pub delay: Delay,
    pub devices: Vec<String>,
    /// Still connected, for talking.
    pub peer: Peer,
}

/// Runs one test. An empty `key` asks for a new one.
pub fn run(
    server: &str,
    key: &str,
    device: &str,
    mut show: impl FnMut(Step),
) -> Result<Finished, String> {
    let creating = key.is_empty();
    if !creating && (key.len() != 6 || !key.chars().all(|c| c.is_ascii_hexdigit())) {
        return Err("A key has 6 characters: 0-9 and A-F.".into());
    }
    show(Step::Connecting);
    let remote = Remote::new(server);
    let hello = Hello {
        device: device.into(),
    };
    let path = if creating {
        String::new()
    } else {
        format!("/{key}/join")
    };
    let ticket: Ticket = remote.post(&path, &hello)?;
    let key = &ticket.key;
    let voice = format!("ws://{}:{}/v1/voice", remote.host, ticket.voice_port);
    let mut peer = Peer::connect(&voice, &ticket.token, PEOPLE - 1)?;

    if creating {
        show(Step::Waiting(key.clone()));
        remote.wait(key, PATIENCE, |call| call.devices.len() == PEOPLE)?;
        show(Step::Measuring);
        std::thread::sleep(Duration::from_millis(1500));
        let trips = measure::beeps(&mut peer, FRAME, measure::BEEPS);
        let delay = Delay::from_round_trips(trips);
        remote.post_result(key, &Outcome { delay })?;
    } else {
        show(Step::Measuring);
        let (done, on_done) = std::sync::mpsc::channel();
        let (waiting, waiting_key) = (remote.clone(), key.clone());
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

    let call = remote.wait(key, RESULT_TIMEOUT, finished)?;
    let delay = call
        .delay
        .ok_or("The test sound didn't come back. Try again with a new key.")?;
    Ok(Finished {
        delay,
        devices: call.devices,
        peer,
    })
}

fn finished(call: &Call) -> bool {
    call.delay.is_some() || call.failed
}

#[derive(Clone)]
struct Remote {
    agent: ureq::Agent,
    /// With the port.
    address: String,
    host: String,
}

impl Remote {
    fn new(server: &str) -> Self {
        let address = server
            .trim()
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
