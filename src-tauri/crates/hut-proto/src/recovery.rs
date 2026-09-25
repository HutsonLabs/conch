// Recovery policy: the pure state machines behind "forgive automatically"
// (docs/plans/remote-server.md, "Failure handling and forgiveness" §2–§5).
// Each recovery is ordered and bounded, and when it runs out it yields a
// `RemoteError` carrying everything it tried. The client performs the I/O
// each action names and reports the outcome back; nothing here sleeps, reads
// a clock, or touches the network.

use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use crate::hello::ProtoMismatch;
use crate::install::{Downloader, InstallPlan};
use crate::{Kind, Remedy, RemoteError, Stage};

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
///
/// Getting a binary onto the host ("acquiring" it) runs the remote download
/// tools in order — the first with `DOWNLOAD_BACKOFF` retries, the rest once
/// each — then the local cache or a local download, uploaded over SFTP with
/// SCP as the fallback. Verification failures loop back into acquisition at
/// most a bounded number of times: one reinstall for a corrupt binary, one
/// move per alternate directory for `noexec`, one prune-and-retry for a full
/// disk. Every failure is appended to `tried`, and every `GiveUp` carries it.
#[derive(Debug)]
pub struct InstallRecovery {
    plan: InstallPlan,
    env: RecoveryEnv,
    /// Remote download tools for the current acquisition, in order.
    tools: Vec<Downloader>,
    /// Index into `tools` of the tool being tried.
    tool: usize,
    /// Tries of the current tool so far.
    tries: usize,
    /// The action waiting for an outcome; `Done`/`GiveUp` once finished.
    current: InstallAction,
    /// The corrupt-binary reinstall has been used.
    reinstalled: bool,
    /// Alternate directories already moved to for `noexec`.
    dirs_tried: usize,
    /// The disk-full prune: the step to retry, and the failure to report if
    /// the prune itself fails. `used` stays true after the one retry.
    disk_full: DiskFullRetry,
    tried: Vec<String>,
}

/// The one prune-and-retry a full disk gets.
#[derive(Debug, Default)]
struct DiskFullRetry {
    used: bool,
    /// While pruning: the step to rerun afterwards.
    retry: Option<InstallAction>,
    /// The last disk-full report, for the error.
    path: String,
    free_bytes: u64,
}

impl InstallRecovery {
    pub fn new(plan: InstallPlan, env: RecoveryEnv) -> Self {
        let tools = match &plan {
            InstallPlan::RemoteDownload { tools, .. } => tools.clone(),
            _ => env.downloaders.clone(),
        };
        Self {
            plan,
            env,
            tools,
            tool: 0,
            tries: 0,
            current: InstallAction::Verify,
            reinstalled: false,
            dirs_tried: 0,
            disk_full: DiskFullRetry::default(),
            tried: Vec::new(),
        }
    }

    /// The first action.
    pub fn start(&mut self) -> InstallAction {
        let first = match &self.plan {
            InstallPlan::UseExisting { .. } => InstallAction::Verify,
            InstallPlan::RemoteDownload { .. } => self.first_remote_try(),
            InstallPlan::LocalDownloadThenUpload { .. } => self.fetch_locally(),
            InstallPlan::Unsupported { why } => self.give_up(
                RemoteError::new(Stage::Probe, Kind::Unsupported, Remedy::OpenTerminalOnHost).with_detail(why.clone()),
            ),
        };
        self.issue(first)
    }

    /// Report the last action's outcome; get the next action.
    pub fn on(&mut self, outcome: StepOutcome) -> InstallAction {
        let next = match (self.current.clone(), outcome) {
            (done @ (InstallAction::Done | InstallAction::GiveUp(_)), _) => done,
            (step, StepOutcome::DiskFull { path, free_bytes }) => self.on_disk_full(step, path, free_bytes),
            (InstallAction::PruneOldVersions, StepOutcome::Ok) => {
                let retry = self.disk_full.retry.take().expect("pruning always has a step to retry");
                match retry {
                    // The retry of a remote download starts clean, no backoff.
                    InstallAction::RemoteDownload { tool, .. } => {
                        InstallAction::RemoteDownload { tool, delay: Duration::ZERO }
                    }
                    step => step,
                }
            }
            (InstallAction::PruneOldVersions, failed) => {
                self.record(&failed);
                self.disk_full_error()
            }
            (InstallAction::Verify, StepOutcome::Ok) => InstallAction::Done,
            (InstallAction::Verify, StepOutcome::ExecDenied(why)) => {
                self.tried.push(why);
                self.next_server_dir()
            }
            (InstallAction::Verify, failed) => {
                self.record(&failed);
                self.on_corrupt()
            }
            (InstallAction::UseServerDir(_), StepOutcome::Ok) | (InstallAction::DeleteInstalled, StepOutcome::Ok) => {
                self.acquire()
            }
            (InstallAction::UseServerDir(_), failed) => {
                self.record(&failed);
                self.next_server_dir()
            }
            (InstallAction::DeleteInstalled, failed) => {
                self.record(&failed);
                // The user can remove the file by hand from a terminal.
                self.give_up(RemoteError::new(Stage::Install, Kind::Fixable, Remedy::OpenTerminalOnHost))
            }
            (InstallAction::RemoteDownload { .. }, StepOutcome::Ok)
            | (InstallAction::Upload { .. }, StepOutcome::Ok) => InstallAction::Verify,
            (InstallAction::RemoteDownload { .. }, failed) => {
                self.record(&failed);
                self.next_remote_try()
            }
            (InstallAction::LocalDownload, StepOutcome::Ok) | (InstallAction::UseLocalCache, StepOutcome::Ok) => {
                InstallAction::Upload { via: UploadVia::Sftp }
            }
            (InstallAction::UseLocalCache, failed) => {
                self.record(&failed);
                InstallAction::LocalDownload
            }
            (InstallAction::LocalDownload, failed) => {
                self.record(&failed);
                self.give_up(RemoteError::new(Stage::Download, Kind::Fixable, Remedy::CopyInstallCommand))
            }
            (InstallAction::Upload { via: UploadVia::Sftp }, failed) => {
                self.record(&failed);
                InstallAction::Upload { via: UploadVia::Scp }
            }
            (InstallAction::Upload { via: UploadVia::Scp }, failed) => {
                self.record(&failed);
                self.give_up(RemoteError::new(Stage::Upload, Kind::Transient, Remedy::Retry))
            }
        };
        self.issue(next)
    }

    /// Every failure seen so far, oldest first.
    pub fn tried(&self) -> &[String] {
        &self.tried
    }

    fn issue(&mut self, action: InstallAction) -> InstallAction {
        self.current = action.clone();
        action
    }

    /// Append a failed outcome to `tried`.
    fn record(&mut self, outcome: &StepOutcome) {
        self.tried.push(match outcome {
            StepOutcome::Ok => return,
            StepOutcome::Failed(why) | StepOutcome::ExecDenied(why) => why.clone(),
            StepOutcome::VerifyMismatch { expected, actual } => format!("verify: expected {expected}, got {actual}"),
            StepOutcome::DiskFull { path, free_bytes } => format!("disk full: {path} ({free_bytes} bytes free)"),
        });
    }

    fn give_up(&self, err: RemoteError) -> InstallAction {
        InstallAction::GiveUp(err.with_tried(self.tried.clone()))
    }

    /// Get a fresh binary onto the host: the remote chain unless uploads are
    /// forced or the host has no download tool.
    fn acquire(&mut self) -> InstallAction {
        self.tools = self.env.downloaders.clone();
        if self.env.upload_forced || self.tools.is_empty() {
            self.fetch_locally()
        } else {
            self.first_remote_try()
        }
    }

    fn first_remote_try(&mut self) -> InstallAction {
        self.tool = 0;
        self.tries = 0;
        self.remote_try()
    }

    /// The current tool's next try, waiting out its backoff.
    fn remote_try(&mut self) -> InstallAction {
        let Some(&tool) = self.tools.get(self.tool) else {
            return self.fetch_locally();
        };
        let delay = match self.tries {
            0 => Duration::ZERO,
            n => DOWNLOAD_BACKOFF[n - 1],
        };
        self.tries += 1;
        InstallAction::RemoteDownload { tool, delay }
    }

    /// After a failed remote download: the first tool retries with backoff,
    /// every later tool gets one try, then the client fetches the binary.
    fn next_remote_try(&mut self) -> InstallAction {
        let retries = if self.tool == 0 { DOWNLOAD_BACKOFF.len() } else { 0 };
        if self.tries > retries {
            self.tool += 1;
            self.tries = 0;
        }
        self.remote_try()
    }

    /// The client's copy: the verified cache if it has this version, else a
    /// local download.
    fn fetch_locally(&self) -> InstallAction {
        if self.env.cache_has_version {
            InstallAction::UseLocalCache
        } else {
            InstallAction::LocalDownload
        }
    }

    /// A binary that fails verification is deleted and reinstalled once; a
    /// second bad binary means something is systematically wrong.
    fn on_corrupt(&mut self) -> InstallAction {
        if self.reinstalled {
            return self.give_up(RemoteError::new(Stage::Verify, Kind::Bug, Remedy::CopyDiagnostics));
        }
        self.reinstalled = true;
        InstallAction::DeleteInstalled
    }

    /// `noexec`: `$XDG_DATA_HOME`, then the `remote.server_dir` setting, then
    /// ask the user to set (or change) it.
    fn next_server_dir(&mut self) -> InstallAction {
        self.dirs_tried += 1;
        match (self.dirs_tried, &self.env.server_dir_setting) {
            (1, _) => InstallAction::UseServerDir(ServerDir::XdgData),
            (2, Some(dir)) => InstallAction::UseServerDir(ServerDir::Setting(dir.clone())),
            _ => self.give_up(
                RemoteError::new(Stage::Install, Kind::Fixable, Remedy::SetServerDirectory).with_detail(
                    "the server binary can't be executed from its install directory; \
                     set remote.server_dir to a directory on an exec-enabled filesystem",
                ),
            ),
        }
    }

    /// Prune old versions and rerun `step` once; a second full disk gives up.
    fn on_disk_full(&mut self, step: InstallAction, path: String, free_bytes: u64) -> InstallAction {
        self.record(&StepOutcome::DiskFull { path: path.clone(), free_bytes });
        self.disk_full.path = path;
        self.disk_full.free_bytes = free_bytes;
        if self.disk_full.used {
            return self.disk_full_error();
        }
        self.disk_full.used = true;
        self.disk_full.retry = Some(step);
        InstallAction::PruneOldVersions
    }

    fn disk_full_error(&self) -> InstallAction {
        let DiskFullRetry { path, free_bytes, .. } = &self.disk_full;
        self.give_up(
            RemoteError::new(Stage::Install, Kind::Fixable, Remedy::Retry)
                .with_detail(format!("out of disk space at {path}: {free_bytes} bytes free")),
        )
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
pub struct HandshakeRecovery {
    restarted: bool,
}

impl HandshakeRecovery {
    pub fn new() -> Self {
        Self::default()
    }

    /// The first mismatch restarts the daemon. A second one means the server
    /// we just installed and started disagrees with us: a bug, not staleness.
    pub fn on_mismatch(&mut self, mismatch: ProtoMismatch) -> HandshakeAction {
        let ProtoMismatch { ours, theirs } = mismatch;
        if !self.restarted {
            self.restarted = true;
            return HandshakeAction::RestartDaemon;
        }
        HandshakeAction::GiveUp(
            RemoteError::new(Stage::Handshake, Kind::Bug, Remedy::CopyDiagnostics)
                .with_tried(vec![format!("restarted the daemon: server still speaks proto {theirs}")])
                .with_detail(format!("protocol mismatch: client {ours}, server {theirs}")),
        )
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
pub struct CrashBreaker {
    /// Crash times still inside the window, oldest first.
    recent: VecDeque<Duration>,
}

impl CrashBreaker {
    pub fn new() -> Self {
        Self::default()
    }

    /// The daemon crashed at `now`; `panic` is the panic text from its log.
    /// A crash exactly `CRASH_LOOP_WINDOW` old has left the window.
    pub fn on_crash(&mut self, now: Duration, panic: &str) -> CrashAction {
        while self.recent.front().is_some_and(|t| now.saturating_sub(*t) >= CRASH_LOOP_WINDOW) {
            self.recent.pop_front();
        }
        self.recent.push_back(now);
        if self.recent.len() < CRASH_LOOP_LIMIT {
            return CrashAction::Restart;
        }
        CrashAction::Trip(RemoteError::new(Stage::Session, Kind::Bug, Remedy::ShowServerLog).with_detail(format!(
            "the server crashed {} times in {} minutes; last panic: {panic}",
            self.recent.len(),
            CRASH_LOOP_WINDOW.as_secs() / 60
        )))
    }
}

// ---- background retry --------------------------------------------------------

/// The slow retry that runs after Zed's reconnect attempts are used up:
/// every 30 s, doubling to 5 min, reset by a wake or a network change.
#[derive(Debug)]
pub struct BackgroundRetry {
    next_at: Duration,
    /// The wait after the next failure.
    backoff: Duration,
}

impl BackgroundRetry {
    /// The link went `Disconnected` at `now`.
    pub fn new(now: Duration) -> Self {
        Self { next_at: now + BACKGROUND_RETRY_INITIAL, backoff: Self::doubled(BACKGROUND_RETRY_INITIAL) }
    }

    /// When the next attempt is due.
    pub fn next_attempt_at(&self) -> Duration {
        self.next_at
    }

    /// The attempt made at `now` failed.
    pub fn on_failed(&mut self, now: Duration) {
        self.next_at = now + self.backoff;
        self.backoff = Self::doubled(self.backoff);
    }

    /// The Mac woke from sleep at `now`: retry now, and start the backoff over.
    pub fn on_wake(&mut self, now: Duration) {
        self.next_at = now;
        self.backoff = BACKGROUND_RETRY_INITIAL;
    }

    /// Network reachability changed at `now`: same as a wake.
    pub fn on_network_change(&mut self, now: Duration) {
        self.on_wake(now);
    }

    fn doubled(d: Duration) -> Duration {
        (d * 2).min(BACKGROUND_RETRY_MAX)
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
    if READS.contains(&cmd) {
        RequestClass::Read
    } else {
        RequestClass::Mutation
    }
}

/// Dispatch commands that only look: they change nothing on the host, so
/// running one twice is harmless. Everything else is a mutation.
const READS: &[&str] = &[
    // fs
    "fs_list",
    "fs_read_text",
    "fs_read_bytes",
    "fs_read_head",
    "fs_search",
    "content_search",
    "ssh_realpath",
    // git
    "git_status",
    "git_changed_files",
    "git_diff_stat",
    "git_branches",
    "git_file_diff",
    "git_gutter_diff",
    "git_log",
    "git_show",
    "git_blame_line",
    "git_stash_list",
    "git_submodule_status",
    "git_check_lfs",
    "list_worktrees",
    // lsp queries (the edits they return are applied by separate writes)
    "lsp_definition",
    "lsp_hover",
    "lsp_completion",
    "lsp_references",
    "lsp_signature_help",
    "lsp_prepare_rename",
    "lsp_document_symbols",
    "lsp_formatting",
    "lsp_code_action",
    "lsp_status",
    "lsp_probe",
    "lsp_workspace_langs",
    "lsp_install_probe",
    "find_definition",
    // agents
    "agents_list",
    "sessions_list",
    "session_transcript",
];

/// The policy for an unacknowledged `cmd` after the daemon died.
pub fn after_daemon_restart(cmd: &str) -> Unacked {
    match classify(cmd) {
        RequestClass::Read => Unacked::Resend,
        RequestClass::Mutation => Unacked::VerifyFirst,
    }
}

// ---- incident dedupe -----------------------------------------------------------

/// One message per workspace per incident (`log_once` from `peer/caps.rs`).
#[derive(Debug, Default)]
pub struct IncidentLog {
    /// Workspaces with an open incident, and how many errors it has absorbed
    /// since its message was shown.
    open: HashMap<String, usize>,
}

impl IncidentLog {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record `err` for `workspace`. `Some` means show it: it opens a new
    /// incident. `None` means an incident is already showing for this
    /// workspace.
    pub fn report(&mut self, workspace: &str, err: RemoteError) -> Option<RemoteError> {
        match self.open.get_mut(workspace) {
            Some(suppressed) => {
                *suppressed += 1;
                None
            }
            None => {
                self.open.insert(workspace.to_string(), 0);
                Some(err)
            }
        }
    }

    /// Errors folded into `workspace`'s open incident without a message.
    pub fn suppressed(&self, workspace: &str) -> usize {
        self.open.get(workspace).copied().unwrap_or(0)
    }

    /// The workspace recovered; its next error is a new incident.
    pub fn resolve(&mut self, workspace: &str) {
        self.open.remove(workspace);
    }
}
