// conch-server's lifecycle, as a library so the binary stays a thin CLI shell
// and the pure pieces (path planning, log rotation) can be tested directly.
//
// The layout mirrors Zed's remote_server (`crates/remote_server/src/server.rs`):
// `daemon` is `run` — one long-lived process per identifier that owns the
// session and serves it over three Unix sockets; `proxy` is what each
// connection spawns — it finds or starts the daemon and relays framed
// hut-proto between its own stdio and those sockets. `handlers` runs the
// commands the daemon serves, through hut-core. `paths` decides where
// the sockets, pid file, and log live; `pid_file` is the locked pid file that
// says whether a daemon is alive; `log` is the rotating server log that is
// also streamed to the client over the stderr socket; `attempt` records
// which client attempts the daemon accepted, per client it holds a session
// for, and `status` prints that with the daemon's pid; `opener` is how the
// daemon tells one proxy's three connections from another's. `hold` is a
// shell holder process (`conch-server hold`), and `holders` is where holders
// live and how anyone finds, lists, reaps or starts them. `attach` bridges
// stdio to one holder (`conch-server attach`) and lists them (`holders`).
// `ctl` is the daemon's `ctl.sock` and `th split/send/read/wait`, which
// agents in a pane drive panes with; `api` lists every method for `th api`.
// `mods` carries what those panes' Claude Code mods report to Conch's own
// chrome, and a card's button back (`conch mod link`, `mods.*`).
// `claude_mods` registers Conch's Claude Code mods (carried in the binary)
// with this host's Claude Code when the daemon starts.
// `kit` updates the kit installed on this host to the one carried in the
// binary, and runs it (`conch-server kit …`).
// `devices` is `conch-server devices add|list|revoke`: the authorized_devices
// file in the data dir, written atomically at 0600 (CD6).
// `identity` is the server's Ed25519 identity key (`identity.key` in the data
// dir) and what `conch-server identity [--json]` prints about it.
// `tailnet` is the opt-in listener on the host's tailnet addresses that
// admits only the host owner's devices (WhoIs through tailscaled) and
// relays them into the daemon like a proxy.
// `link` lets the Conch app on this same Mac in, `agent` is the LaunchAgent it
// installs for that, and `update` has that agent's server replace itself with
// the app's release (`server.update`).
// `discovery` announces `_conch._tcp` over mDNS while the direct listener is on
// (CD16, #85): the identity fingerprint in the TXT record, nothing else.
// `direct` is the opt-in PQ-only TLS listener on all interfaces (CD10, #79): a
// device-key check, then the same relay into the daemon.

pub mod agent;
pub mod api;
pub mod attach;
pub mod attempt;
pub mod claude_mods;
pub mod ctl;
pub mod daemon;
pub mod discovery;
pub mod devices;
pub mod doctor;
pub mod direct;
pub mod disclaim;
pub mod handlers;
pub mod hold;
pub mod holders;
pub mod identity;
pub mod kit;
pub mod layout;
pub mod link;
pub mod log;
pub mod mods;
pub mod opener;
pub mod paths;
pub mod pid_file;
pub mod proxy;
pub mod review_cli;
pub mod service;
pub mod status;
pub mod tailnet;
pub mod term;
pub mod update;

use std::time::Duration;

/// How long the daemon waits for a connection before exiting (Zed's
/// `IDLE_TIMEOUT`). Overridable with `CONCH_SERVER_IDLE_MS` (or `HUT_SERVER_IDLE_MS`) so tests don't wait
/// ten minutes.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Env var overriding `IDLE_TIMEOUT`, in milliseconds.
pub const IDLE_ENV: &str = "CONCH_SERVER_IDLE_MS";

/// Env var injecting faults for the failure matrix: a comma-separated list of
/// `panic@<point>` / `hang@<point>`, where a point is a request's `cmd`,
/// `locked` (right after the pid file is locked, before the log exists),
/// or `startup` (after the pid file is written, before the sockets are
/// bound).
/// Both fire outside any handler (a request's on its client's thread, which
/// then wedges for `hang@`), so `panic@` crashes the daemon. The
/// third, `handler-panic@<cmd>`, panics inside the command's handler
/// instead, where the panic is contained and the request fails.
/// An injected panic's message names its point, so the failure matrix can
/// find it in the log. The proxy passes the variable on to the daemon it
/// spawns through the environment.
pub const FAULT_ENV: &str = "CONCH_SERVER_FAULT";

/// Bytes of pushed events the daemon keeps for replay while no client is
/// attached. Past it the oldest events are dropped (never a response), and
/// the next resync's `Ack` reports how many, so the client refreshes instead
/// of the daemon growing without bound behind a busy language server or watcher.
pub const EVENT_BUDGET: usize = 8 * 1024 * 1024;

/// Env var overriding `EVENT_BUDGET`, in bytes, so tests can overflow it
/// cheaply.
pub const EVENT_BUDGET_ENV: &str = "CONCH_SERVER_EVENT_BUDGET";

/// How long a write to the attached client may make no progress before the
/// daemon treats the connection as gone: it drops it, and what piles up from
/// then on is held to the event budget like any detached output. A client
/// that reads nothing for this long has missed its heartbeats too.
pub const STALL_LIMIT: Duration = Duration::from_secs(10);

/// How long the attached client may send nothing at all before the daemon
/// drops it: three heartbeat intervals. A live client is never quiet that
/// long (it pings after one interval without traffic, and acks a busy
/// stream within one), so this only catches a connection that died
/// silently, a half-open SSH session with nothing to push. Without it the
/// daemon would serve that corpse forever and never start its idle timer.
/// Any byte counts, not only a whole frame, so a large upload on a slow
/// link is never mistaken for silence.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(3 * hut_proto::heartbeat::HEARTBEAT_INTERVAL.as_secs());

/// Env var overriding `SILENCE_LIMIT`, in milliseconds, so tests don't wait
/// 15 s.
pub const SILENCE_ENV: &str = "CONCH_SERVER_SILENCE_MS";

/// Bytes of pushed events waiting to be written to one client past which
/// it is dropped as fallen behind (#53). Every event goes to every client,
/// so a client that reads slower than the services push (a stalled link
/// that hasn't hit `STALL_LIMIT` yet, a slow one behind a shell's flood)
/// would otherwise grow the daemon without bound. Dropped, it is detached
/// like any other: its events are held to `EVENT_BUDGET`, and its resync's
/// `Ack` reports what it lost (a pane's output recovers by its seq). The
/// other clients never wait for it.
pub const BACKLOG_LIMIT: usize = 32 * 1024 * 1024;

/// Env var overriding `BACKLOG_LIMIT`, in bytes, so tests can overflow it
/// cheaply.
pub const BACKLOG_ENV: &str = "CONCH_SERVER_BACKLOG_BYTES";
