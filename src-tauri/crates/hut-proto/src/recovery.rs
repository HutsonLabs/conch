// Recovery policy: the pure state machines behind "forgive automatically"
// (docs/plans/remote-server.md, "Failure handling and forgiveness" §2–§5).
// Each recovery is ordered and bounded, and when it runs out it yields a
// `RemoteError` carrying everything it tried. The client performs the I/O
// each action names and reports the outcome back; nothing here sleeps, reads
// a clock, or touches the network.

use std::time::Duration;

use crate::hello::ProtoMismatch;
use crate::install::{Downloader, InstallPlan};
use crate::RemoteError;

/// Backoff before the 2nd and 3rd try of the first remote download tool.
pub const DOWNLOAD_BACKOFF: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];
/// First background retry after Zed's reconnect attempts are used up.
pub const BACKGROUND_RETRY_INITIAL: Duration = Duration::from_secs(30);
/// The background retry interval doubles up to this.
pub const BACKGROUND_RETRY_MAX: Duration = Duration::from_secs(5 * 60);
/// Daemon crashes within `CRASH_LOOP_WINDOW` that trip the breaker.
pub const CRASH_LOOP_LIMIT: usize = 3;
pub const CRASH_LOOP_WINDOW: Duration = Duration::from_secs(5 * 60);

// ---- install fallback chain -------------------------------------------------

/// How the client uploads a locally downloaded binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadVia {
    Sftp,
    Scp,
}

/// An alternate install directory, for a `noexec` home.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ServerDir {
    /// `$XDG_DATA_HOME/term-hut/server`.
    XdgData,
    /// The `remote.server_dir` setting.
    Setting(String),
}

/// The next install step for the client to perform.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InstallAction {
    /// Run the installed binary's `version` and check its hash.
    Verify,
    /// Download on the host with `tool`, after waiting `delay`.
    RemoteDownload { tool: Downloader, delay: Duration },
    /// Download the release asset on the client.
    LocalDownload,
    /// Use the verified copy in the client's `server-cache`.
    UseLocalCache,
    /// Upload the client's copy to the host.
    Upload { via: UploadVia },
    /// Delete the installed binary before reinstalling it.
    DeleteInstalled,
    /// Install into this directory from now on.
    UseServerDir(ServerDir),
    /// Delete old versions (`install::prune_candidates`).
    PruneOldVersions,
    /// The right binary is installed and runs.
    Done,
    /// Recovery is exhausted.
    GiveUp(RemoteError),
}

/// What happened when the client performed the last action.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepOutcome {
    Ok,
    /// The step failed; the text is what `tried[]` records (`"curl: 403"`).
    Failed(String),
    /// The binary's hash or `version` output was wrong.
    VerifyMismatch { expected: String, actual: String },
    /// The binary could not be executed (`noexec` mount, permission denied).
    ExecDenied(String),
    /// Out of disk space or quota writing to `path`.
    DiskFull { path: String, free_bytes: u64 },
}

/// Facts the fallback chain needs beyond the initial plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryEnv {
    /// Download tools on the host, in preference order (for reinstalls).
    pub downloaders: Vec<Downloader>,
    /// `remote.upload_binary_over_ssh`.
    pub upload_forced: bool,
    /// The client's `server-cache` holds a verified copy of this version.
    pub cache_has_version: bool,
    /// `remote.server_dir`, if set.
    pub server_dir_setting: Option<String>,
}

/// The install fallback chain for one host.
#[derive(Debug)]
pub struct InstallRecovery {}

impl InstallRecovery {
    pub fn new(plan: InstallPlan, env: RecoveryEnv) -> Self {
        let _ = (plan, env);
        todo!("A1.6")
    }

    /// The first action.
    pub fn start(&mut self) -> InstallAction {
        todo!("A1.6")
    }

    /// Report the last action's outcome; get the next action.
    pub fn on(&mut self, outcome: StepOutcome) -> InstallAction {
        let _ = outcome;
        todo!("A1.6")
    }

    /// Every failure seen so far, oldest first.
    pub fn tried(&self) -> &[String] {
        todo!("A1.6")
    }
}

// ---- handshake ---------------------------------------------------------------

/// What to do about a protocol mismatch at `Hello`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandshakeAction {
    /// A stale daemon from another build: kill it, start ours, retry.
    RestartDaemon,
    GiveUp(RemoteError),
}

/// Restart-once policy for handshake mismatches.
#[derive(Debug, Default)]
pub struct HandshakeRecovery {}

impl HandshakeRecovery {
    pub fn new() -> Self {
        todo!("A1.6")
    }

    pub fn on_mismatch(&mut self, mismatch: ProtoMismatch) -> HandshakeAction {
        let _ = mismatch;
        todo!("A1.6")
    }
}

// ---- crash-loop breaker ------------------------------------------------------

/// What to do after the daemon crashed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CrashAction {
    /// Restart it and rehydrate the session.
    Restart,
    /// Too many crashes: stop and report.
    Trip(RemoteError),
}

/// Counts daemon crashes in a sliding `CRASH_LOOP_WINDOW`.
#[derive(Debug, Default)]
pub struct CrashBreaker {}

impl CrashBreaker {
    pub fn new() -> Self {
        todo!("A1.6")
    }

    /// The daemon crashed at `now`; `panic` is the panic text from its log.
    pub fn on_crash(&mut self, now: Duration, panic: &str) -> CrashAction {
        let _ = (now, panic);
        todo!("A1.6")
    }
}

// ---- background retry --------------------------------------------------------

/// The slow retry that runs after Zed's reconnect attempts are used up:
/// every 30 s, doubling to 5 min, reset by a wake or a network change.
#[derive(Debug)]
pub struct BackgroundRetry {}

impl BackgroundRetry {
    /// The link went `Disconnected` at `now`.
    pub fn new(now: Duration) -> Self {
        let _ = now;
        todo!("A1.6")
    }

    /// When the next attempt is due.
    pub fn next_attempt_at(&self) -> Duration {
        todo!("A1.6")
    }

    /// The attempt made at `now` failed.
    pub fn on_failed(&mut self, now: Duration) {
        let _ = now;
        todo!("A1.6")
    }

    /// The Mac woke from sleep at `now`: retry now, and start the backoff over.
    pub fn on_wake(&mut self, now: Duration) {
        let _ = now;
        todo!("A1.6")
    }

    /// Network reachability changed at `now`: same as a wake.
    pub fn on_network_change(&mut self, now: Duration) {
        let _ = now;
        todo!("A1.6")
    }
}

// ---- unacknowledged requests after a daemon restart --------------------------

/// Whether a command changes state on the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestClass {
    Read,
    Mutation,
}

/// What to do with a request the dead daemon never acknowledged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unacked {
    /// Safe to send again.
    Resend,
    /// Check whether it took effect (stat, hash, agent dir) before offering a
    /// retry; never resend blindly.
    VerifyFirst,
}

/// Classify a dispatch command. Unknown commands are mutations: a read
/// wrongly verified costs a round trip, a mutation wrongly resent can lose
/// work.
pub fn classify(cmd: &str) -> RequestClass {
    let _ = cmd;
    todo!("A1.6")
}

/// The policy for an unacknowledged `cmd` after the daemon died.
pub fn after_daemon_restart(cmd: &str) -> Unacked {
    let _ = cmd;
    todo!("A1.6")
}

// ---- incident dedupe -----------------------------------------------------------

/// One message per workspace per incident (`log_once` from `peer/caps.rs`).
#[derive(Debug, Default)]
pub struct IncidentLog {}

impl IncidentLog {
    pub fn new() -> Self {
        todo!("A1.6")
    }

    /// Record `err` for `workspace`. `Some` means show it: it opens a new
    /// incident. `None` means an incident is already showing for this
    /// workspace.
    pub fn report(&mut self, workspace: &str, err: RemoteError) -> Option<RemoteError> {
        let _ = (workspace, err);
        todo!("A1.6")
    }

    /// Errors folded into `workspace`'s open incident without a message.
    pub fn suppressed(&self, workspace: &str) -> usize {
        let _ = workspace;
        todo!("A1.6")
    }

    /// The workspace recovered; its next error is a new incident.
    pub fn resolve(&mut self, workspace: &str) {
        let _ = workspace;
        todo!("A1.6")
    }
}
