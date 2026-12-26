//! The website: hands out keys, pairs two people, and serves the page and the Windows app.
//!
//! A key is short because people read it aloud, so it can be guessed. That is acceptable only
//! because it opens nothing but an unused test call for a short time, and guesses are limited.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderName, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use bruisecord_comms::auth::{Access, Authenticator};
use serde::{Deserialize, Serialize};

use crate::measure::Delay;

/// Two people per call. The voice server enforces it too.
pub const PEOPLE: usize = 2;
const KEY_LIFETIME: Duration = Duration::from_secs(30 * 60);
const MAX_KEYS: usize = 500;
/// Wrong keys allowed per minute, from everyone together.
const MAX_WRONG: usize = 30;
const MINUTE: Duration = Duration::from_secs(60);
const WINDOWS_APP: &str = "bruisecord-voice-test.exe";
const ANDROID_APP: &str = "bruisecord-voice-test.apk";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    /// What this person is using, shown to the other one.
    pub device: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ticket {
    pub key: String,
    pub token: String,
    /// The voice server is on the same host as the website.
    pub voice_port: u16,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    /// Whoever got the key, then whoever entered it.
    pub devices: Vec<String>,
    pub delay: Option<Delay>,
    /// Set when the test ran but couldn't measure anything.
    pub failed: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Outcome {
    pub delay: Option<Delay>,
}

struct Entry {
    created: Instant,
    call: Call,
}

pub struct Site {
    auth: Authenticator,
    voice_port: u16,
    apps: PathBuf,
    calls: Mutex<HashMap<String, Entry>>,
    wrong: Mutex<Vec<Instant>>,
}

type Failure = (StatusCode, &'static str);

impl Site {
    /// `apps` is the folder with the programs to offer for download.
    pub fn new(auth: Authenticator, voice_port: u16, apps: PathBuf) -> Self {
        Self {
            auth,
            voice_port,
            apps,
            calls: Mutex::default(),
            wrong: Mutex::default(),
        }
    }

    pub fn routes(self) -> Router {
        const SCRIPT: [(HeaderName, &str); 1] = [(header::CONTENT_TYPE, "text/javascript")];
        Router::new()
            .route("/", get(|| async { Html(include_str!("page.html")) }))
            .route(
                "/client.js",
                get(|| async { (SCRIPT, include_str!("../../src/dev/client.js")) }),
            )
            .route("/download/windows", get(windows_app))
            .route("/download/android", get(android_app))
            .route("/api/calls", post(create))
            .route("/api/calls/{key}", get(status))
            .route("/api/calls/{key}/join", post(join))
            .route("/api/calls/{key}/result", post(result))
            .layer(DefaultBodyLimit::max(4096))
            .with_state(Arc::new(self))
    }

    fn ticket(&self, key: &str, seat: usize) -> Json<Ticket> {
        let access = Access {
            user_id: format!("person-{seat}-{key}"),
            room: format!("voice-test-{key}"),
            can_publish: true,
            can_subscribe: true,
        };
        Json(Ticket {
            key: key.into(),
            token: self.auth.mint(&access),
            voice_port: self.voice_port,
        })
    }

    /// Runs `act` on a call, counting wrong keys.
    fn with_call<T>(
        &self,
        key: &str,
        act: impl FnOnce(&mut Call) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        let now = Instant::now();
        let mut wrong = self.wrong.lock().unwrap();
        wrong.retain(|at| now - *at < MINUTE);
        if wrong.len() >= MAX_WRONG {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                "Too many wrong keys. Try again in a minute.",
            ));
        }
        let mut calls = self.calls.lock().unwrap();
        calls.retain(|_, entry| now - entry.created < KEY_LIFETIME);
        let Some(entry) = calls.get_mut(&key.to_ascii_uppercase()) else {
            wrong.push(now);
            return Err((
                StatusCode::NOT_FOUND,
                "That key doesn't exist or has expired.",
            ));
        };
        act(&mut entry.call)
    }
}

fn device(hello: Hello) -> String {
    let name: String = hello
        .device
        .chars()
        .filter(|c| !c.is_control())
        .take(40)
        .collect();
    if name.trim().is_empty() {
        "Unknown device".into()
    } else {
        name
    }
}

async fn create(
    State(site): State<Arc<Site>>,
    Json(hello): Json<Hello>,
) -> Result<Json<Ticket>, Failure> {
    let now = Instant::now();
    let mut calls = site.calls.lock().unwrap();
    calls.retain(|_, entry| now - entry.created < KEY_LIFETIME);
    if calls.len() >= MAX_KEYS {
        return Err((
            StatusCode::SERVICE_UNAVAILABLE,
            "Too many tests are running.",
        ));
    }
    let key = loop {
        let random = getrandom::u32()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "Couldn't make a key."))?;
        let key = format!("{:06X}", random >> 8);
        if !calls.contains_key(&key) {
            break key;
        }
    };
    let call = Call {
        devices: vec![device(hello)],
        ..Call::default()
    };
    calls.insert(key.clone(), Entry { created: now, call });
    Ok(site.ticket(&key, 0))
}

async fn join(
    State(site): State<Arc<Site>>,
    Path(key): Path<String>,
    Json(hello): Json<Hello>,
) -> Result<Json<Ticket>, Failure> {
    site.with_call(&key, |call| {
        if call.devices.len() >= PEOPLE {
            return Err((
                StatusCode::CONFLICT,
                "Two people are already using that key.",
            ));
        }
        call.devices.push(device(hello));
        Ok(())
    })?;
    Ok(site.ticket(&key.to_ascii_uppercase(), 1))
}

async fn status(
    State(site): State<Arc<Site>>,
    Path(key): Path<String>,
) -> Result<Json<Call>, Failure> {
    site.with_call(&key, |call| Ok(Json(call.clone())))
}

async fn result(
    State(site): State<Arc<Site>>,
    Path(key): Path<String>,
    Json(outcome): Json<Outcome>,
) -> Result<StatusCode, Failure> {
    site.with_call(&key, |call| {
        call.failed = outcome.delay.is_none();
        call.delay = outcome.delay;
        Ok(StatusCode::NO_CONTENT)
    })
}

/// Names the file after this server, which is how the app knows where to connect.
async fn windows_app(State(site): State<Arc<Site>>, headers: HeaderMap) -> Response {
    let host = headers
        .get(header::HOST)
        .and_then(|host| host.to_str().ok())
        .filter(|host| {
            host.chars()
                .all(|c| c.is_ascii_alphanumeric() || ".-:".contains(c))
        });
    let name = match host {
        Some(host) => WINDOWS_APP.replace(".exe", &format!("@{}.exe", host.replace(':', "_"))),
        None => WINDOWS_APP.into(),
    };
    download(&site, WINDOWS_APP, &name, "application/octet-stream")
}

/// Android doesn't tell an app its file name, so the page has a link that opens it instead.
async fn android_app(State(site): State<Arc<Site>>) -> Response {
    let kind = "application/vnd.android.package-archive";
    download(&site, ANDROID_APP, ANDROID_APP, kind)
}

fn download(site: &Site, file: &str, name: &str, kind: &'static str) -> Response {
    let Ok(app) = std::fs::read(site.apps.join(file)) else {
        let message = "This app hasn't been built yet. The comms README explains how.";
        return (StatusCode::NOT_FOUND, message).into_response();
    };
    let headers = [
        (header::CONTENT_TYPE, kind.to_owned()),
        (
            header::CONTENT_DISPOSITION,
            format!("attachment; filename=\"{name}\""),
        ),
    ];
    (headers, app).into_response()
}

/// The server address in a downloaded app's file name, if it has one.
pub fn server_from_file_name(name: &str) -> Option<String> {
    let host = name.split_once('@')?.1;
    // Browsers rename repeated downloads to "name (1).exe".
    let host = host.strip_suffix(".exe").unwrap_or(host);
    let host = host.split(' ').next()?;
    (!host.is_empty()).then(|| host.replace('_', ":"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_file_name_carries_the_server_address() {
        for name in [
            "bruisecord-voice-test@192.168.1.20_8790.exe",
            "bruisecord-voice-test@192.168.1.20_8790 (1).exe",
        ] {
            let host = server_from_file_name(name);
            assert_eq!(host.as_deref(), Some("192.168.1.20:8790"));
        }
        assert_eq!(server_from_file_name(WINDOWS_APP), None);
    }

    fn site() -> Site {
        Site::new(Authenticator::new("key", "secret"), 1, PathBuf::new())
    }

    fn add(site: &Site, key: &str, created: Instant) {
        let call = Call::default();
        site.calls
            .lock()
            .unwrap()
            .insert(key.into(), Entry { created, call });
    }

    #[test]
    fn keys_ignore_case_and_expire() {
        let site = site();
        add(&site, "AB12CD", Instant::now());
        assert!(site.with_call("ab12cd", |_| Ok(())).is_ok());
        if let Some(old) = Instant::now().checked_sub(KEY_LIFETIME) {
            add(&site, "AB12CD", old);
            assert!(site.with_call("AB12CD", |_| Ok(())).is_err());
        }
    }

    #[test]
    fn guessing_keys_is_limited() {
        let site = site();
        add(&site, "AB12CD", Instant::now());
        for _ in 0..MAX_WRONG {
            let wrong = site.with_call("000000", |_| Ok(()));
            assert_eq!(wrong.unwrap_err().0, StatusCode::NOT_FOUND);
        }
        let blocked = site.with_call("AB12CD", |_| Ok(()));
        assert_eq!(blocked.unwrap_err().0, StatusCode::TOO_MANY_REQUESTS);
    }
}
