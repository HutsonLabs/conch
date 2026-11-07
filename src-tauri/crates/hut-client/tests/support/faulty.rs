//! `FaultyTransport`: the failure matrix's link faults (docs/plans/
//! remote-server.md, "Failure matrix"), around any `Transport`.
//!
//! Each connection's byte stream is relayed through two pump tasks that cut
//! it into frames by the u32-LE length prefix (without decoding them), so a
//! fault lands on exactly one whole frame:
//! - `Drop`: the frame never arrives;
//! - `Delay(d)`: it (and everything behind it) arrives `d` later;
//! - `Truncate`: the first half arrives, then the link is severed, as when a
//!   proxy dies mid-write;
//! - `Corrupt`: its length prefix becomes `u32::MAX`, which any hut-proto
//!   decoder must reject (oversize) without trying to allocate it.
//!
//! Faults are armed relative to now: `nth = 1` is the next frame in that
//! direction. `sever` cuts the current connection (both pumps stop, so the
//! client sees EOF and the proxy sees its stdin close); `kill_daemon` is
//! passed to the wrapped transport through `DaemonControl`.
//!
//! `throttle` makes a direction a slow link: from then on its pump relays
//! raw bytes as they come, at most the given rate, instead of whole frames,
//! so a large frame arrives a little at a time (and the writer feels the
//! back-pressure). Frame faults no longer fire in a throttled direction.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use hut_client::transport::BoxFuture;
use hut_client::{Connection, StatusSink, Transport};
use hut_proto::RemoteError;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::watch;

/// Which way a frame travels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dir {
    /// Client → daemon.
    ToServer,
    /// Daemon → client.
    ToClient,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    Drop,
    Delay(Duration),
    Truncate,
    Corrupt,
}

/// A transport whose daemon a test can kill.
pub trait DaemonControl {
    fn kill_daemon(&self);
}

impl DaemonControl for super::fake::FakeHost {
    fn kill_daemon(&self) {
        super::fake::FakeHost::kill_daemon(self)
    }
}

struct Armed {
    dir: Dir,
    /// Frames in `dir` still to pass before the fault fires (1 = next).
    nth: usize,
    fault: Fault,
}

#[derive(Default)]
struct FaultState {
    armed: Vec<Armed>,
    /// Severs the current connection's pumps.
    sever: Option<watch::Sender<bool>>,
    /// Frames relayed per direction, for assertions.
    to_server: usize,
    to_client: usize,
    /// Bytes per second, per direction (`[ToServer, ToClient]`).
    throttle: [Option<u64>; 2],
}

fn slot(dir: Dir) -> usize {
    match dir {
        Dir::ToServer => 0,
        Dir::ToClient => 1,
    }
}

pub struct FaultyTransport<T> {
    inner: Arc<T>,
    st: Arc<Mutex<FaultState>>,
}

/// Clones share the inner transport and the fault switches.
impl<T> Clone for FaultyTransport<T> {
    fn clone(&self) -> Self {
        Self { inner: self.inner.clone(), st: self.st.clone() }
    }
}

impl<T> FaultyTransport<T> {
    pub fn new(inner: T) -> Self {
        Self { inner: Arc::new(inner), st: Arc::new(Mutex::new(FaultState::default())) }
    }

    pub fn inner(&self) -> &T {
        &self.inner
    }

    /// Apply `fault` to the `nth` next frame travelling `dir`.
    pub fn arm(&self, dir: Dir, nth: usize, fault: Fault) {
        assert!(nth >= 1, "nth counts from 1 (the next frame)");
        self.st.lock().unwrap().armed.push(Armed { dir, nth, fault });
    }

    /// Relay `dir` at `bytes_per_sec` from now on, on this connection and
    /// every later one (`None` lifts the limit, but the pump stays on raw
    /// bytes for a connection it already throttled).
    pub fn throttle(&self, dir: Dir, bytes_per_sec: Option<u64>) {
        self.st.lock().unwrap().throttle[slot(dir)] = bytes_per_sec;
    }

    /// Cut the current connection now.
    pub fn sever(&self) {
        if let Some(tx) = self.st.lock().unwrap().sever.take() {
            let _ = tx.send(true);
        }
    }

    /// Frames relayed so far in `dir`, across all connections.
    pub fn relayed(&self, dir: Dir) -> usize {
        let st = self.st.lock().unwrap();
        match dir {
            Dir::ToServer => st.to_server,
            Dir::ToClient => st.to_client,
        }
    }
}

impl<T: DaemonControl> FaultyTransport<T> {
    pub fn kill_daemon(&self) {
        self.inner.kill_daemon();
    }
}

impl<T: Transport> Transport for FaultyTransport<T> {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(hut_client::Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(
        &self,
        attempt: hut_client::Attempt,
        status: StatusSink,
    ) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            let conn = self.inner.connect_attempt(attempt, status).await?;
            let (client_end, relay_end) = tokio::io::duplex(1 << 20);
            let (sever_tx, sever_rx) = watch::channel(false);
            // A new connection replaces the old one's sever switch; the old
            // one is already dead or being replaced.
            self.st.lock().unwrap().sever = Some(sever_tx.clone());

            let (inner_read, inner_write) = tokio::io::split(conn.stream);
            let (relay_read, relay_write) = tokio::io::split(relay_end);
            tokio::spawn(pump(relay_read, inner_write, Dir::ToServer, self.st.clone(), sever_tx.clone(), sever_rx.clone()));
            tokio::spawn(pump(inner_read, relay_write, Dir::ToClient, self.st.clone(), sever_tx, sever_rx));
            Ok(Connection { stream: Box::new(client_end), log: conn.log, exit: conn.exit })
        })
    }
}

/// Relay frames from `from` to `to`, applying armed faults for `dir`, until
/// either side closes or the connection is severed.
async fn pump<R, W>(
    mut from: R,
    mut to: W,
    dir: Dir,
    st: Arc<Mutex<FaultState>>,
    sever_tx: watch::Sender<bool>,
    mut sever_rx: watch::Receiver<bool>,
) where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    // Relaying raw bytes (throttled at some point on this connection).
    let mut raw = false;
    'outer: loop {
        let rate = st.lock().unwrap().throttle[slot(dir)];
        if rate.is_some() && !raw {
            raw = true;
            // Whatever partial frame was held goes on as it is.
            if to.write_all(&std::mem::take(&mut buf)).await.is_err() {
                break;
            }
        }
        // A tenth of a second's worth per read, then a tenth of a second.
        let cap = rate.map_or(chunk.len(), |r| ((r / 10) as usize).clamp(1, chunk.len()));
        let n = tokio::select! {
            r = from.read(&mut chunk[..cap]) => match r { Ok(0) | Err(_) => break, Ok(n) => n },
            _ = sever_rx.changed() => break,
        };
        if raw {
            if to.write_all(&chunk[..n]).await.is_err() || to.flush().await.is_err() {
                break;
            }
            if rate.is_some() {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                    _ = sever_rx.changed() => break,
                }
            }
            continue;
        }
        buf.extend_from_slice(&chunk[..n]);
        while buf.len() >= 4 {
            let len = u32::from_le_bytes(buf[..4].try_into().unwrap()) as usize;
            if buf.len() < 4 + len {
                break;
            }
            let mut frame: Vec<u8> = buf.drain(..4 + len).collect();
            let fault = {
                let mut st = st.lock().unwrap();
                match dir {
                    Dir::ToServer => st.to_server += 1,
                    Dir::ToClient => st.to_client += 1,
                }
                let mut fired = None;
                st.armed.retain_mut(|a| {
                    if a.dir != dir {
                        return true;
                    }
                    a.nth -= 1;
                    if a.nth == 0 && fired.is_none() {
                        fired = Some(a.fault);
                        return false;
                    }
                    true
                });
                fired
            };
            match fault {
                None => {}
                Some(Fault::Drop) => continue,
                Some(Fault::Delay(d)) => tokio::time::sleep(d).await,
                Some(Fault::Truncate) => {
                    let half = frame.len() / 2;
                    let _ = to.write_all(&frame[..half]).await;
                    let _ = to.flush().await;
                    let _ = sever_tx.send(true);
                    break 'outer;
                }
                Some(Fault::Corrupt) => frame[..4].copy_from_slice(&u32::MAX.to_le_bytes()),
            }
            if to.write_all(&frame).await.is_err() {
                break 'outer;
            }
        }
    }
    let _ = to.shutdown().await;
    // One side is done: take the other pump down with it.
    let _ = sever_tx.send(true);
}
