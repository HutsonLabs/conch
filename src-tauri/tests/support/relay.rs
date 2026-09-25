//! A TCP relay between the two daemons of a peer pair, which the peer
//! suites use to take the link away (docs/plans/remote-server.md, T7.3).
//!
//! Local reaches a paired device at the address its pairing recorded when
//! mDNS has no answer, which in the two-daemon harness is always
//! (`support/peer.rs`). Pointing that address at a relay puts every byte of
//! the pinned mTLS link through this process, so a case can:
//!
//! - **stall** it: every connection, open or new, goes silent without being
//!   closed, as when a laptop sleeps or its Wi-Fi drops. New connections are
//!   accepted by the kernel and then never answered;
//! - **open** it again: stalled connections are cut (their TLS state is
//!   long gone on the client's side), and new ones are relayed;
//! - **stall it partway** ([`Relay::stall_after`]): relay until the client
//!   has sent so many bytes, then stall, as when a laptop sleeps in the
//!   middle of an upload;
//! - **throttle** it ([`Relay::throttle`]): relay what clients send at a
//!   slow link's pace, so an upload takes long enough to be watched.
//!
//! The relay knows nothing about TLS; it moves bytes.

use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// A relay to one upstream address, stopped when dropped.
pub struct Relay {
    addr: SocketAddr,
    shared: Arc<Shared>,
}

struct Shared {
    upstream: SocketAddr,
    stalled: AtomicBool,
    /// Stall once this many bytes have gone upstream in total (0: never).
    stall_after: AtomicU64,
    /// Bytes relayed from clients to the upstream so far.
    sent_upstream: AtomicU64,
    /// Bytes per second clients may send upstream (0: as fast as they can).
    throttle: AtomicU64,
    /// Bumped by `open`: connections from an older generation end.
    generation: AtomicU64,
    stopped: AtomicBool,
}

impl Relay {
    /// Relay a new local port to `upstream`, open.
    pub fn start(upstream: SocketAddr) -> Relay {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let shared = Arc::new(Shared {
            upstream,
            stalled: AtomicBool::new(false),
            stall_after: AtomicU64::new(0),
            sent_upstream: AtomicU64::new(0),
            throttle: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
        });
        let accept = shared.clone();
        std::thread::spawn(move || {
            while !accept.stopped.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((client, _)) => {
                        let shared = accept.clone();
                        std::thread::spawn(move || relay_one(client, &shared));
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(10)),
                }
            }
        });
        Relay { addr, shared }
    }

    /// Where clients connect.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Go silent: nothing moves, nothing closes.
    pub fn stall(&self) {
        self.shared.stalled.store(true, Ordering::SeqCst);
    }

    /// Relay until clients have sent `bytes` upstream in all (counting what
    /// they sent already), then stall as [`Relay::stall`] does.
    pub fn stall_after(&self, bytes: u64) {
        self.shared.stall_after.store(bytes, Ordering::SeqCst);
    }

    /// Relay what clients send upstream at `bytes_per_sec`; what the
    /// upstream sends back is not slowed.
    pub fn throttle(&self, bytes_per_sec: u64) {
        self.shared.throttle.store(bytes_per_sec, Ordering::SeqCst);
    }

    /// Whether the relay is stalled now, by [`Relay::stall`] or by reaching
    /// [`Relay::stall_after`]'s count.
    pub fn is_stalled(&self) -> bool {
        self.shared.stalled.load(Ordering::SeqCst)
    }

    /// Come back: cut every connection that was stalled, and relay new ones.
    pub fn open(&self) {
        self.shared.generation.fetch_add(1, Ordering::SeqCst);
        self.shared.stalled.store(false, Ordering::SeqCst);
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        self.shared.stopped.store(true, Ordering::SeqCst);
        self.shared.generation.fetch_add(1, Ordering::SeqCst);
    }
}

fn relay_one(client: TcpStream, shared: &Arc<Shared>) {
    let _ = client.set_nonblocking(false);
    let generation = shared.generation.load(Ordering::SeqCst);
    let live = || shared.generation.load(Ordering::SeqCst) == generation && !shared.stopped.load(Ordering::SeqCst);
    // Accepted while stalled: hold it, silent, until the relay opens (which
    // cuts it) or it is dropped.
    while shared.stalled.load(Ordering::SeqCst) {
        if !live() {
            let _ = client.shutdown(Shutdown::Both);
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let Ok(upstream) = TcpStream::connect_timeout(&shared.upstream, Duration::from_secs(5)) else {
        let _ = client.shutdown(Shutdown::Both);
        return;
    };
    let _ = upstream.set_nodelay(true);
    let _ = client.set_nodelay(true);
    let (c2, u2) = (client.try_clone().unwrap(), upstream.try_clone().unwrap());
    let up_shared = shared.clone();
    let up = std::thread::spawn(move || pump(c2, u2, &up_shared, generation, true));
    pump(upstream, client, shared, generation, false);
    let _ = up.join();
}

/// Move bytes one way (`upstream`: from the client) until either side ends
/// or the relay cuts this connection's generation; while stalled, move
/// nothing.
fn pump(mut from: TcpStream, mut to: TcpStream, shared: &Shared, generation: u64, upstream: bool) {
    let _ = from.set_read_timeout(Some(Duration::from_millis(20)));
    let mut buf = [0u8; 64 * 1024];
    loop {
        if shared.generation.load(Ordering::SeqCst) != generation || shared.stopped.load(Ordering::SeqCst) {
            break;
        }
        if shared.stalled.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        match from.read(&mut buf) {
            Ok(0) => break,
            // Read as the relay stalled: never sent. Nothing a stalled
            // connection carried is delivered later, as `open` cuts it.
            Ok(_) if shared.stalled.load(Ordering::SeqCst) => continue,
            Ok(n) => {
                // Up to the stall point exactly, then nothing more.
                let mut n = n;
                if upstream {
                    let limit = shared.stall_after.load(Ordering::SeqCst);
                    let sent = shared.sent_upstream.fetch_add(n as u64, Ordering::SeqCst);
                    if limit > 0 && sent + n as u64 >= limit {
                        n = limit.saturating_sub(sent) as usize;
                        shared.stall_after.store(0, Ordering::SeqCst);
                        shared.stalled.store(true, Ordering::SeqCst);
                    }
                }
                if to.write_all(&buf[..n]).is_err() {
                    break;
                }
                let rate = shared.throttle.load(Ordering::SeqCst);
                if upstream && rate > 0 {
                    std::thread::sleep(Duration::from_secs_f64(n as f64 / rate as f64));
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
            Err(_) => break,
        }
    }
    let _ = from.shutdown(Shutdown::Both);
    let _ = to.shutdown(Shutdown::Both);
}
