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
    /// A delete the guard refused; carries the reason, e.g.
    /// "refusing to delete a top-level path".
    Refused(String),
    /// A save whose base hash no longer matches the file on disk. Carries
    /// the hash of what is there now. Displays with a `conflict:` prefix.
    Conflict { current_hash: String },
    /// A search pattern the regex engine rejected: "bad pattern: …".
    BadPattern(String),
    /// git failed; carries its trimmed stderr.
    Git(String),
    /// Any other I/O failure, with the OS's text.
    Io(String),
}

impl fmt::Display for CoreError {
    fn fmt(&self, _f: &mut fmt::Formatter<'_>) -> fmt::Result {
        todo!("B4.1: the local arm's text for each variant")
    }
}

impl std::error::Error for CoreError {}

impl From<std::io::Error> for CoreError {
    /// NotFound and NotADirectory keep their own variants (with the OS's
    /// text); everything else is `Io`.
    fn from(_e: std::io::Error) -> Self {
        todo!("B4.1: map io::ErrorKind onto CoreError")
    }
}
