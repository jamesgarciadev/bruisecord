//! The media task: owns the UDP sockets and the [`Engine`], and connects the two.

use std::future::poll_fn;
use std::io;
use std::net::SocketAddr;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::task::Poll;
use std::time::{Duration, Instant};

use tokio::io::ReadBuf;
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot};

use crate::config::MediaAddr;
use crate::engine::{Engine, JoinRequest, Joined, PeerId};
use crate::protocol::{ErrorCode, Participant};

/// Larger than any packet WebRTC sends; anything longer is truncated and fails authentication.
const MAX_DATAGRAM: usize = 2048;

enum Command {
    Join(Box<JoinRequest>, oneshot::Sender<Result<Joined, ErrorCode>>),
    SetMuted(PeerId, bool),
    Detach(PeerId),
    Leave(PeerId),
}

/// Numbers for `/health`.
#[derive(Debug, Default)]
pub struct Gauges {
    pub rooms: AtomicUsize,
    pub participants: AtomicUsize,
}

#[derive(Clone)]
pub struct MediaHandle {
    // Unbounded so that `Membership::drop` can always deliver `Detach`. Senders are rate limited.
    commands: mpsc::UnboundedSender<Command>,
    pub gauges: Arc<Gauges>,
}

/// A seat in a room. Dropping it without calling [`Membership::leave`] counts as losing the
/// connection, however the task ended: the seat is held for a while so the user can reconnect.
pub struct Membership {
    id: PeerId,
    commands: mpsc::UnboundedSender<Command>,
}

impl Membership {
    pub fn set_muted(&self, muted: bool) {
        let _ = self.commands.send(Command::SetMuted(self.id, muted));
    }

    /// Gives up the seat at once.
    pub fn leave(self) {
        let _ = self.commands.send(Command::Leave(self.id));
    }
}

impl Drop for Membership {
    fn drop(&mut self) {
        let _ = self.commands.send(Command::Detach(self.id));
    }
}

impl MediaHandle {
    pub async fn join(
        &self,
        request: JoinRequest,
    ) -> Result<(Membership, String, Vec<Participant>), ErrorCode> {
        let (reply, response) = oneshot::channel();
        self.commands
            .send(Command::Join(Box::new(request), reply))
            .map_err(|_| ErrorCode::Internal)?;
        let joined = response.await.map_err(|_| ErrorCode::Internal)??;
        let membership = Membership {
            id: joined.id,
            commands: self.commands.clone(),
        };
        Ok((membership, joined.answer, joined.participants))
    }
}

struct Socket {
    udp: UdpSocket,
    advertised: SocketAddr,
}

pub struct MediaServer {
    sockets: Vec<Socket>,
    commands: mpsc::UnboundedReceiver<Command>,
    gauges: Arc<Gauges>,
    engine: Engine,
}

impl MediaServer {
    pub async fn bind(
        addrs: &[MediaAddr],
        max_participants: usize,
    ) -> io::Result<(Self, MediaHandle)> {
        let mut sockets = Vec::with_capacity(addrs.len());
        for addr in addrs {
            let udp = UdpSocket::bind(addr.bind).await.map_err(|e| {
                io::Error::new(
                    e.kind(),
                    format!("can't bind media socket {}: {e}", addr.bind),
                )
            })?;
            let advertised = match addr.advertise {
                Some(advertised) => advertised,
                None => udp.local_addr()?,
            };
            sockets.push(Socket { udp, advertised });
        }
        let (sender, commands) = mpsc::unbounded_channel();
        let gauges = Arc::new(Gauges::default());
        let handle = MediaHandle {
            commands: sender,
            gauges: gauges.clone(),
        };
        Ok((
            Self {
                sockets,
                commands,
                gauges,
                engine: Engine::new(max_participants),
            },
            handle,
        ))
    }

    /// The addresses to offer browsers as ICE candidates.
    pub fn advertised(&self) -> Vec<SocketAddr> {
        self.sockets.iter().map(|s| s.advertised).collect()
    }

    /// Runs until every [`MediaHandle`] is gone.
    pub async fn run(mut self) {
        let mut buf = [0u8; MAX_DATAGRAM];
        loop {
            let wake_at = self.engine.wake_at();
            tokio::select! {
                (result, local) = recv_any(&self.sockets, &mut buf) => match result {
                    Ok((len, source)) => {
                        self.engine.handle_datagram(source, local, &buf[..len], Instant::now());
                    }
                    // Windows reports an earlier send to a closed port as a receive error.
                    Err(e) if e.kind() == io::ErrorKind::ConnectionReset => {}
                    Err(e) => {
                        tracing::warn!("UDP receive failed: {e}");
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                },
                command = self.commands.recv() => match command {
                    Some(command) => self.handle_command(command),
                    None => return,
                },
                () = sleep_until(wake_at) => self.engine.handle_timeout(Instant::now()),
            }
            self.update_gauges();
            self.flush().await;
        }
    }

    fn handle_command(&mut self, command: Command) {
        let now = Instant::now();
        match command {
            Command::Join(request, reply) => {
                let result = self.engine.join(*request, now);
                // The connection may have gone away while the join was queued.
                if let Err(Ok(joined)) = reply.send(result) {
                    self.engine.leave(joined.id, now);
                }
            }
            Command::SetMuted(id, muted) => self.engine.set_muted(id, muted, now),
            Command::Detach(id) => self.engine.detach(id, now),
            Command::Leave(id) => self.engine.leave(id, now),
        }
    }

    fn update_gauges(&self) {
        let counts = self.engine.counts();
        self.gauges.rooms.store(counts.rooms, Ordering::Relaxed);
        self.gauges
            .participants
            .store(counts.participants, Ordering::Relaxed);
    }

    async fn flush(&mut self) {
        while let Some(transmit) = self.engine.poll_transmit() {
            let Some(socket) = self
                .sockets
                .iter()
                .find(|s| s.advertised == transmit.source)
            else {
                continue;
            };
            // Unreachable listeners are normal here, and ICE will notice them going away.
            if let Err(e) = socket
                .udp
                .send_to(&transmit.contents, transmit.destination)
                .await
            {
                tracing::debug!(to = %transmit.destination, "UDP send failed: {e}");
            }
        }
    }
}

/// Receives from whichever socket is ready first.
async fn recv_any(
    sockets: &[Socket],
    buf: &mut [u8],
) -> (io::Result<(usize, SocketAddr)>, SocketAddr) {
    poll_fn(|cx| {
        for socket in sockets {
            let mut read = ReadBuf::new(buf);
            if let Poll::Ready(result) = socket.udp.poll_recv_from(cx, &mut read) {
                let len = read.filled().len();
                return Poll::Ready((result.map(|source| (len, source)), socket.advertised));
            }
        }
        Poll::Pending
    })
    .await
}

async fn sleep_until(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at.into()).await,
        None => std::future::pending().await,
    }
}
