// `RemoteError`: the one error type every failure in the remote pipeline
// becomes (docs/plans/remote-server.md, "Failure handling and forgiveness"
// §1). The UI renders it as one incident message with remedy buttons, and the
// tests match on its fields, never on message text.

/// The pipeline step that failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Remedy {
    Retry,
    ReinstallServer,
    UploadInsteadOfDownload,
    SetServerDirectory,
    OpenTerminalOnHost,
    ShowServerLog,
    CopyDiagnostics,
    CopyInstallCommand,
}

/// A failure, where it happened, what was already tried, and what to do.
#[derive(Debug, Clone, PartialEq, Eq)]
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
}

impl RemoteError {
    /// An error with nothing tried yet and no detail; `retryable` follows
    /// from `kind`.
    pub fn new(stage: Stage, kind: Kind, remedy: Remedy) -> Self {
        let _ = (stage, kind, remedy);
        todo!("A1.6")
    }
}
