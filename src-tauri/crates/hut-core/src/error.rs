// The one error type every hut-core command returns.
//
// Callers match on the variant, never on the text (plan, "Failure handling",
// §1). The `Display` text is still load-bearing: the local app sends it to
// the frontend verbatim, and the frontend already keys on some of it (the
// `exists:` prefix offers replace / keep-both, `conflict:` offers the
// save-conflict choices). So each variant's text is exactly what the app's
// local arm said before the extraction.

use std::fmt;

/// Why a hut-core command failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CoreError {
    /// The path (or a parent of it) doesn't exist. Carries the OS's text,
    /// e.g. "No such file or directory (os error 2)".
    NotFound(String),
    /// A directory was expected and something else was there. Carries the
    /// OS's text, e.g. "Not a directory (os error 20)".
    NotADirectory(String),
    /// A file operation was aimed at a directory: "path is a directory".
    IsADirectory,
    /// A read over its size cap: "file too large (N bytes)".
    TooLarge(u64),
    /// A text read of binary or invalid UTF-8: "not a UTF-8 text file".
    NotUtf8,
    /// The destination name is taken: `exists: "<name>" already exists`.
    Exists(String),
    /// Empty, `.`, `..`, or otherwise unusable final component: "invalid name".
    InvalidName,
    /// The destination's parent directory is missing:
    /// "parent directory does not exist".
    NoParent,
    /// A rename or copy whose source vanished: "source no longer exists".
    SourceGone,
    /// keep-both ran out of "name N" candidates: "no available name".
    NoAvailableName,
    /// An operation a guard refused (a delete of a top-level path, a copy of
    /// a folder into itself, an overwrite that would discard its own
    /// source); carries the reason, e.g. "refusing to delete a top-level
    /// path".
    Refused(String),
    /// A save whose base hash no longer matches the file on disk. Carries
    /// the hash of what is there now. Displays as `conflict: ` followed by
    /// the JSON `{"remoteHash": <that hash>}`, the same for local and remote
    /// files, since one editor handles both.
    Conflict { current_hash: String },
    /// A search pattern the regex engine rejected: "bad pattern: …".
    BadPattern(String),
    /// git failed; carries its trimmed stderr.
    Git(String),
    /// Any other I/O failure, with the OS's text.
    Io(String),
    /// An argument refused before anything ran, because it would reach a
    /// path or an argv in a shape it mustn't; carries the reason, e.g.
    /// "bad agent id: …", "bad session name: …".
    Invalid(String),
    /// A program this needs isn't installed; carries its name:
    /// "<tool> is not installed".
    NotInstalled(String),
    /// A language server that couldn't start or answer; carries the reason,
    /// e.g. "rust-analyzer not found", "server exited before answering
    /// initialize".
    Lsp(String),
    /// Write or resize for a terminal that isn't there: "no pty session".
    NoSession,
    /// A program we ran failed and said why; carries its own error text,
    /// e.g. "claude CLI not found on PATH".
    Process(String),
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CoreError::NotFound(os) | CoreError::NotADirectory(os) | CoreError::Io(os) => {
                f.write_str(os)
            }
            CoreError::Refused(why)
            | CoreError::Invalid(why)
            | CoreError::Lsp(why)
            | CoreError::Process(why) => f.write_str(why),
            CoreError::NotInstalled(name) => write!(f, "{name} is not installed"),
            CoreError::NoSession => f.write_str("no pty session"),
            CoreError::Git(stderr) => f.write_str(stderr),
            CoreError::IsADirectory => f.write_str("path is a directory"),
            CoreError::TooLarge(n) => write!(f, "file too large ({n} bytes)"),
            CoreError::NotUtf8 => f.write_str("not a UTF-8 text file"),
            CoreError::Exists(name) => write!(f, "exists: \"{name}\" already exists"),
            CoreError::InvalidName => f.write_str("invalid name"),
            CoreError::NoParent => f.write_str("parent directory does not exist"),
            CoreError::SourceGone => f.write_str("source no longer exists"),
            CoreError::NoAvailableName => f.write_str("no available name"),
            // The editor parses what follows the prefix, so it is JSON.
            CoreError::Conflict { current_hash } => {
                write!(f, "conflict: {}", serde_json::json!({ "remoteHash": current_hash }))
            }
            CoreError::BadPattern(e) => write!(f, "bad pattern: {e}"),
        }
    }
}

impl std::error::Error for CoreError {}

impl From<std::io::Error> for CoreError {
    /// NotFound and NotADirectory keep their own variants (with the OS's
    /// text); everything else is `Io`.
    fn from(e: std::io::Error) -> Self {
        match e.kind() {
            std::io::ErrorKind::NotFound => CoreError::NotFound(e.to_string()),
            std::io::ErrorKind::NotADirectory => CoreError::NotADirectory(e.to_string()),
            _ => CoreError::Io(e.to_string()),
        }
    }
}
