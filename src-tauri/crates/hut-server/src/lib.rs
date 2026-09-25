// hut-server's lifecycle, as a library so the binary stays a thin CLI shell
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
// also streamed to the client over the stderr socket.

pub mod daemon;
pub mod handlers;
pub mod log;
pub mod paths;
pub mod pid_file;
pub mod proxy;

use std::time::Duration;

/// How long the daemon waits for a connection before exiting (Zed's
/// `IDLE_TIMEOUT`). Overridable with `HUT_SERVER_IDLE_MS` so tests don't wait
/// ten minutes.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Env var overriding `IDLE_TIMEOUT`, in milliseconds.
pub const IDLE_ENV: &str = "HUT_SERVER_IDLE_MS";

/// Env var injecting faults for the failure matrix: a comma-separated list of
/// `panic@<point>` / `hang@<point>`, where a point is a request's `cmd` or
/// `startup` (after the pid file is written, before the sockets are bound).
/// An injected panic's message names its point, so the failure matrix can
/// find it in the log. The proxy passes the variable on to the daemon it
/// spawns through the environment.
pub const FAULT_ENV: &str = "HUT_SERVER_FAULT";
