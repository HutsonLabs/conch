// hut-proto: the wire protocol between Conch and conch-server (the conch-server crate).
//
// This crate holds the pure logic both ends of a remote connection share
// (docs/plans/remote-server.md, "Architecture"): the prost `Envelope` and its
// u32-LE length framing, the seq/ack replay buffer, the heartbeat and
// reconnect state machine, the install planner, and `RemoteError`; and holder
// protocol v1 (`hold`), between conch-server and a shell holder, with the
// `term` capability's messages (`term`) that carry holder panes over a
// session, and the `layout` capability's names (`layout`). Apart from the test-only `hold::fake` (feature `fake`), it does
// no I/O of its own:
// transports hand it bytes and a clock, which is what lets every Zed
// behavior the plan copies be pinned by unit tests on a fake clock.
//
// Messages are hand-written `#[derive(prost::Message)]` structs rather than
// generated from .proto files, so the build needs no protoc.
//
// Every stateful piece is a plain state machine that takes the current time as
// a `Duration` since an arbitrary origin: the caller owns the clock, so tests
// drive it by hand and production passes `Instant::elapsed` of a fixed start.

pub mod api;
pub mod admission;
pub mod attach;
pub mod authorized_devices;
pub mod caps;
pub mod codec;
pub mod dev_build;
pub mod envelope;
pub mod error;
pub mod heartbeat;
pub mod hello;
pub mod hold;
pub mod holders;
pub mod identity;
pub mod install;
pub mod keys;
pub mod layout;
pub mod manifest;
pub mod mods;
pub mod program_status;
pub mod proxy_exit;
pub mod recovery;
pub mod replay;
pub mod server_env;
pub mod term;
pub mod update;

pub use envelope::Envelope;
pub use error::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
