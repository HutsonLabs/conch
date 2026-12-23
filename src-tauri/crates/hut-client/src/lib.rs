// hut-client: term.hut's side of the link to conch-server
// (docs/plans/remote-server.md, "Architecture" and Phase 5).
//
// One `RemoteClient` per remote workspace speaks hut-proto to the resident
// daemon over any `Transport`: SSH exec channels in the app (or the host's
// tailnet listener, `tailnet::Preferred`), `MemTransport` in tests. The client owns everything that makes the
// server safe to require, following Zed's `crates/remote/src/remote_client.rs`
// wherever Zed has an answer:
// - the hello/caps handshake with the exact-proto rule;
// - request/response by id, with `ack_id` piggybacked on every send;
// - the 5 s heartbeat, 3 `--reconnect` attempts, and the
//   `FlushBufferedMessages` resync;
// and the plan's forgiveness on top:
// - requests queued while reconnecting;
// - one grouped incident when the link is lost;
// - the slow background retry that a wake or network change resets;
// - read-retry vs. verify-before-retry after a daemon restart;
// - the crash-loop breaker;
// - rehydrating open LSP docs and watches into a fresh daemon.
//
// The pure policy (replay buffer, heartbeat, `Link`, recovery machines)
// lives in hut-proto; this crate drives it with real I/O and tokio's clock,
// so tests can pause time and step through minutes of outage instantly.

pub mod admission;
pub mod client;
pub mod direct;
pub mod discovery;
pub mod mem;
pub mod tailnet;
pub mod transport;

pub use client::{
    ClientConfig, ClientEvent, EventSink, Intent, Outcome, OutstandingRequest, RemoteClient, RequestError, Timing,
    LONG_COMMANDS, LONG_REQUEST_TIMEOUT, REQUEST_TIMEOUT, SLOW_REQUEST, WEDGED_TIMEOUTS,
};
pub use mem::MemTransport;
pub use transport::{Attempt, ByteStream, Connection, StatusSink, Transport};
