// `RemoteError`: the one error type every failure in the remote pipeline
// becomes (docs/plans/remote-server.md, "Failure handling and forgiveness"
// §1). The UI renders it as one incident message with remedy buttons, and the
// tests match on its fields, never on message text. It serializes with
// snake_case identifiers (`"host_key"`, `"downloading_server"`) so the UI and
// `th remote doctor` can match on the same stable names.

use serde::{Deserialize, Serialize};

/// The pipeline step that failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Connect,
    Auth,
    HostKey,
    Probe,
    Download,
    Upload,
    Verify,
    Install,
    Spawn,
    Handshake,
    Session,
    Command,
}

/// What sort of failure it is, which decides what recovery makes sense.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// Network, timeout, busy: trying again may work.
    Transient,
    /// The user or the app can change something to fix it.
    Fixable,
    /// The host can't run the server.
    Unsupported,
    /// A server panic or a protocol violation.
    Bug,
}

/// The primary action the UI offers, rendered as a button.
///
/// On the wire it is a name inside an `ErrorPayload`'s JSON `RemoteError`,
/// so a variant added here reaches an older peer as a name it doesn't know.
/// Such a peer's `ErrorPayload::remote` used to drop the whole error for
/// it; it now reads an unknown remedy as `CopyDiagnostics` and keeps the
/// rest (`ErrorPayload::remote`), and a peer older than that still has the
/// plain `message`. Only the client names `RestartServer` today, in process.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Remedy {
    Retry,
    /// Replace the daemon with a fresh one (#4): it is alive but stuck, so
    /// Retry would resume the same one. Requests that keep timing out on a
    /// healthy link, or a session that reached the daemon and still could
    /// not be resumed.
    RestartServer,
    ReinstallServer,
    UploadInsteadOfDownload,
    SetServerDirectory,
    OpenTerminalOnHost,
    ShowServerLog,
    CopyDiagnostics,
    CopyInstallCommand,
}

/// The connection-UI status stage in progress (Zed's status delegate:
/// "Connecting", "Downloading remote development server on host", …).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConnectStatus {
    Connecting,
    Authenticating,
    Probing,
    DownloadingServer,
    UploadingServer,
    Installing,
    StartingProxy,
    Handshaking,
}

impl ConnectStatus {
    /// The text the connect dialog shows: Zed's `set_status` strings
    /// (`crates/remote/src/transport/ssh.rs`) where Zed has one.
    pub fn label(self) -> &'static str {
        match self {
            Self::Connecting => "Connecting",
            Self::Authenticating => "Authenticating",
            Self::Probing => "Detecting remote platform",
            Self::DownloadingServer => "Downloading remote development server on host",
            Self::UploadingServer => "Uploading remote development server",
            Self::Installing => "Extracting remote development server",
            Self::StartingProxy => "Starting proxy",
            Self::Handshaking => "Handshaking with remote development server",
        }
    }

    /// The pipeline `Stage` a failure during this status belongs to.
    pub fn stage(self) -> Stage {
        match self {
            Self::Connecting => Stage::Connect,
            Self::Authenticating => Stage::Auth,
            Self::Probing => Stage::Probe,
            Self::DownloadingServer => Stage::Download,
            Self::UploadingServer => Stage::Upload,
            Self::Installing => Stage::Install,
            Self::StartingProxy => Stage::Spawn,
            Self::Handshaking => Stage::Handshake,
        }
    }
}

/// A failure, where it happened, what was already tried, and what to do.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteError {
    pub stage: Stage,
    pub kind: Kind,
    /// Whether retrying unchanged can succeed (true exactly for `Transient`).
    pub retryable: bool,
    /// Each recovery attempted before giving up, oldest first, e.g.
    /// `"curl: 403"`.
    pub tried: Vec<String>,
    pub remedy: Remedy,
    /// Specifics the message needs: the setting to change, the path and free
    /// space, the unsupported platform, the panic text.
    pub detail: String,
    /// The connection-UI status stage that was showing when it failed.
    pub status: Option<ConnectStatus>,
}

impl RemoteError {
    /// An error with nothing tried yet and no detail; `retryable` follows
    /// from `kind`.
    pub fn new(stage: Stage, kind: Kind, remedy: Remedy) -> Self {
        Self { stage, kind, retryable: kind == Kind::Transient, tried: Vec::new(), remedy, detail: String::new(), status: None }
    }

    /// Record what was attempted before giving up.
    pub fn with_tried(mut self, tried: Vec<String>) -> Self {
        self.tried = tried;
        self
    }

    /// Record the connection-UI status stage in progress.
    pub fn with_status(mut self, status: ConnectStatus) -> Self {
        self.status = Some(status);
        self
    }

    /// Attach the specifics the message needs.
    pub fn with_detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = detail.into();
        self
    }
}
