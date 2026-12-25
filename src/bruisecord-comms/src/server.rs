//! HTTP and WebSocket signaling.

use std::io;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use axum::extract::ws::{CloseFrame, Message, WebSocket, close_code};
use axum::extract::{State, WebSocketUpgrade};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio::time::{interval, timeout};

use crate::auth::{AuthError, Authenticator};
use crate::config::Config;
use crate::engine::JoinRequest;
use crate::media::{MediaHandle, MediaServer, Membership};
use crate::negotiate::Negotiator;
use crate::protocol::{ClientMessage, ErrorCode, ServerMessage};

const JOIN_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_secs(15);
/// Two missed pings and a bit. Browsers answer pings without any client code.
const IDLE_TIMEOUT: Duration = Duration::from_secs(40);
const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);
/// An offer with 50 audio lines is well under this.
const MAX_MESSAGE_BYTES: usize = 128 * 1024;
/// Per second, after joining. Nobody toggles mute this fast by hand.
const MAX_MESSAGES_PER_SECOND: u32 = 20;
/// Room events queued for a slow client before it is dropped.
const EVENT_QUEUE: usize = 256;

struct App {
    auth: Authenticator,
    negotiator: Negotiator,
    media: MediaHandle,
    max_participants: usize,
}

/// A bound service, ready to run. Split from [`Server::run`] so tests can use port 0.
pub struct Server {
    listener: TcpListener,
    router: Router,
    media: MediaServer,
}

impl Server {
    pub async fn bind(config: &Config) -> io::Result<Self> {
        let (media, handle) =
            MediaServer::bind(&config.media_addrs, config.max_participants).await?;
        let listener = TcpListener::bind(config.http_addr).await.map_err(|e| {
            io::Error::new(
                e.kind(),
                format!("can't bind HTTP address {}: {e}", config.http_addr),
            )
        })?;
        let app = Arc::new(App {
            auth: Authenticator::new(&config.api_key, &config.api_secret),
            negotiator: Negotiator::new(media.advertised(), config.max_participants),
            media: handle,
            max_participants: config.max_participants,
        });
        let mut router = Router::new()
            .route("/health", get(health))
            .route("/v1/voice", get(voice));
        if config.dev_page {
            router = router.merge(crate::dev::routes());
        }
        Ok(Self {
            listener,
            router: router.with_state(app),
            media,
        })
    }

    pub fn http_addr(&self) -> io::Result<std::net::SocketAddr> {
        self.listener.local_addr()
    }

    pub fn media_addrs(&self) -> Vec<std::net::SocketAddr> {
        self.media.advertised()
    }

    /// Runs until something fails. The media task ending is fatal: without it, every
    /// call would be silent while the service still looked healthy.
    pub async fn run(self) -> io::Result<()> {
        let mut media = tokio::spawn(self.media.run());
        tokio::select! {
            result = axum::serve(self.listener, self.router).into_future() => {
                media.abort();
                result
            }
            result = &mut media => Err(io::Error::other(format!("media task stopped: {result:?}"))),
        }
    }
}

async fn health(State(app): State<Arc<App>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "status": "ok",
        "maxParticipants": app.max_participants,
        "rooms": app.media.gauges.rooms.load(Ordering::Relaxed),
        "participants": app.media.gauges.participants.load(Ordering::Relaxed),
    }))
}

async fn voice(State(app): State<Arc<App>>, upgrade: WebSocketUpgrade) -> Response {
    upgrade
        .max_message_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move { run_connection(&app, socket).await })
        .into_response()
}

type Rejection = (ErrorCode, String);

enum Ended {
    /// The user left, or was removed.
    Left,
    /// The connection broke. The user may be back in a moment.
    Lost,
}

async fn run_connection(app: &App, mut socket: WebSocket) {
    let result = match join(app, &mut socket).await {
        Ok(Some((membership, events))) => {
            let ended = relay(&mut socket, &membership, events).await;
            // Before the closing handshake, so the room isn't kept waiting for it.
            match ended {
                Ok(Ended::Lost) => drop(membership),
                Ok(Ended::Left) | Err(_) => membership.leave(),
            }
            ended.map(|_| ())
        }
        Ok(None) => return,
        Err(rejection) => Err(rejection),
    };
    if let Err((code, message)) = result {
        tracing::info!(?code, message, "connection rejected");
        let _ = send(&mut socket, &ServerMessage::error(code, message)).await;
    }
    if socket.send(Message::Close(None)).await.is_ok() {
        // Wait for the client to close too. Dropping the connection while it is still sending
        // (even just a pong) can reset it, and then the client never sees the error above.
        let _ = timeout(CLOSE_TIMEOUT, async {
            while let Some(Ok(_)) = socket.recv().await {}
        })
        .await;
    }
}

/// Handles the first message. `None` means the client went away before joining.
async fn join(
    app: &App,
    socket: &mut WebSocket,
) -> Result<Option<(Membership, mpsc::Receiver<ServerMessage>)>, Rejection> {
    let text = loop {
        match timeout(JOIN_TIMEOUT, socket.recv()).await {
            Err(_) => {
                return Err((
                    ErrorCode::JoinTimeout,
                    "No join message arrived in time.".into(),
                ));
            }
            Ok(Some(Ok(Message::Text(text)))) => break text,
            Ok(Some(Ok(Message::Ping(_) | Message::Pong(_)))) => {}
            Ok(Some(Ok(Message::Binary(_)))) => return Err(bad_request("Messages must be text.")),
            Ok(None | Some(Ok(Message::Close(_)) | Err(_))) => return Ok(None),
        }
    };
    let Ok(ClientMessage::Join { token, sdp, muted }) = serde_json::from_str(&text) else {
        return Err(bad_request("The first message must be a valid join."));
    };

    // Checked before the offer, so strangers can't make the server do SDP or key work.
    let access = app.auth.verify(&token).map_err(|e| match e {
        AuthError::Invalid => (
            ErrorCode::Unauthorized,
            "The voice token is invalid or expired.".into(),
        ),
        AuthError::Forbidden => (
            ErrorCode::Forbidden,
            "The voice token doesn't allow joining.".into(),
        ),
    })?;
    let peer = app
        .negotiator
        .accept(&sdp, Instant::now())
        .map_err(|message| (ErrorCode::BadOffer, message))?;

    let (events_tx, events) = mpsc::channel(EVENT_QUEUE);
    let (room, id) = (access.room.clone(), access.user_id.clone());
    let request = JoinRequest {
        access,
        peer,
        muted,
        events: events_tx,
    };
    let (membership, sdp, participants) = app.media.join(request).await.map_err(|code| {
        let message = match code {
            ErrorCode::RoomFull => "This voice channel is full.",
            _ => "Joining failed.",
        };
        (code, message.into())
    })?;

    let joined = ServerMessage::Joined {
        room,
        id,
        sdp,
        participants,
    };
    match send(socket, &joined).await {
        Ok(()) => Ok(Some((membership, events))),
        Err(_) => Ok(None),
    }
}

/// Passes room events out and mute changes in, until either side is done.
async fn relay(
    socket: &mut WebSocket,
    membership: &Membership,
    mut events: mpsc::Receiver<ServerMessage>,
) -> Result<Ended, Rejection> {
    let mut ping = interval(PING_INTERVAL);
    let mut last_seen = Instant::now();
    let (mut window, mut messages) = (Instant::now(), 0);
    loop {
        tokio::select! {
            event = events.recv() => {
                // The engine drops its end when it removes us; an error, if any, came just before.
                let Some(event) = event else { return Ok(Ended::Left) };
                if send(socket, &event).await.is_err() {
                    return Ok(Ended::Lost);
                }
            }
            message = socket.recv() => {
                last_seen = Instant::now();
                let text = match message {
                    Some(Ok(Message::Text(text))) => text,
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    Some(Ok(Message::Binary(_))) => return Err(bad_request("Messages must be text.")),
                    // What browsers send when the page closes the socket or goes away. A network
                    // failure or a restarting proxy has no close frame, or a different code.
                    Some(Ok(Message::Close(
                        None
                        | Some(CloseFrame {
                            code: close_code::NORMAL | close_code::AWAY | close_code::STATUS,
                            ..
                        }),
                    ))) => return Ok(Ended::Left),
                    None | Some(Ok(Message::Close(_)) | Err(_)) => return Ok(Ended::Lost),
                };
                if window.elapsed() >= Duration::from_secs(1) {
                    (window, messages) = (Instant::now(), 0);
                }
                messages += 1;
                if messages > MAX_MESSAGES_PER_SECOND {
                    return Err((ErrorCode::RateLimited, "Too many messages.".into()));
                }
                match serde_json::from_str(&text) {
                    Ok(ClientMessage::Mute { muted }) => membership.set_muted(muted),
                    Ok(ClientMessage::Leave) => return Ok(Ended::Left),
                    Ok(ClientMessage::Join { .. }) => return Err(bad_request("Already joined.")),
                    Err(_) => return Err(bad_request("Unknown message.")),
                }
            }
            _ = ping.tick() => {
                if last_seen.elapsed() > IDLE_TIMEOUT || socket.send(Message::Ping(Default::default())).await.is_err() {
                    return Ok(Ended::Lost);
                }
            }
        }
    }
}

fn bad_request(message: &str) -> Rejection {
    (ErrorCode::BadRequest, message.into())
}

async fn send(socket: &mut WebSocket, message: &ServerMessage) -> Result<(), axum::Error> {
    let json = serde_json::to_string(message).expect("messages always serialize");
    socket.send(Message::Text(json.into())).await
}
