//! A UDP relay between clients and the server that can lose, delay, reorder or block packets.

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::net::UdpSocket;
use tokio::task::JoinSet;

#[derive(Debug, Clone, Copy, Default)]
pub struct Conditions {
    pub loss_percent: u64,
    /// Each packet is held for a random time up to this, so packets also overtake each other.
    pub jitter: Duration,
    /// Nothing gets through, like an unplugged cable.
    pub down: bool,
}

pub struct Network {
    /// Where clients should send media.
    pub addr: SocketAddr,
    link: Arc<Link>,
    _task: JoinSet<()>,
}

struct Link {
    conditions: Mutex<Conditions>,
    random: Mutex<u64>,
}

impl Link {
    /// How long to hold the next packet, or `None` to lose it.
    fn fate(&self) -> Option<Duration> {
        let Conditions {
            loss_percent,
            jitter,
            down,
        } = *self.conditions.lock().unwrap();
        if down || self.random() % 100 < loss_percent {
            return None;
        }
        Some(jitter.mul_f64((self.random() % 1000) as f64 / 1000.0))
    }

    /// Xorshift with a fixed seed, so runs are alike.
    fn random(&self) -> u64 {
        let mut x = self.random.lock().unwrap();
        *x ^= *x << 13;
        *x ^= *x >> 7;
        *x ^= *x << 17;
        *x >> 8
    }

    fn deliver(&self, socket: &Arc<UdpSocket>, to: SocketAddr, data: &[u8]) {
        let Some(delay) = self.fate() else { return };
        if delay.is_zero() {
            let _ = socket.try_send_to(data, to);
            return;
        }
        let (socket, data) = (socket.clone(), data.to_vec());
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let _ = socket.send_to(&data, to).await;
        });
    }
}

impl Network {
    pub async fn start(server: SocketAddr) -> Self {
        let outside = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
        let addr = outside.local_addr().unwrap();
        let link = Arc::new(Link {
            conditions: Mutex::default(),
            random: Mutex::new(0x9E37_79B9_7F4A_7C15),
        });
        let mut task = JoinSet::new();
        let shared = link.clone();
        task.spawn(async move {
            // One socket per client, so the server sees them at different addresses.
            let mut inside: HashMap<SocketAddr, Arc<UdpSocket>> = HashMap::new();
            let mut replies = JoinSet::new();
            let mut buf = [0u8; 2048];
            loop {
                // Windows reports sends to closed ports here. They don't matter.
                let Ok((len, client)) = outside.recv_from(&mut buf).await else {
                    continue;
                };
                let socket = match inside.entry(client) {
                    Entry::Occupied(known) => known.get().clone(),
                    Entry::Vacant(new) => {
                        let socket = Arc::new(UdpSocket::bind("127.0.0.1:0").await.unwrap());
                        let (link, outside, replying) =
                            (shared.clone(), outside.clone(), socket.clone());
                        replies.spawn(async move {
                            let mut buf = [0u8; 2048];
                            loop {
                                if let Ok((len, _)) = replying.recv_from(&mut buf).await {
                                    link.deliver(&outside, client, &buf[..len]);
                                }
                            }
                        });
                        new.insert(socket).clone()
                    }
                };
                shared.deliver(&socket, server, &buf[..len]);
            }
        });
        Self {
            addr,
            link,
            _task: task,
        }
    }

    pub fn set(&self, conditions: Conditions) {
        *self.link.conditions.lock().unwrap() = conditions;
    }
}
