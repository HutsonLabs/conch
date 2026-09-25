// git: the read side of the git capability that the first slice moves out of
// src-tauri: the anchor's status readout, the changed-files list, and the
// current branch. Everything shells out to the host's `git` with prompts and
// optional locks off, so a status poll never blocks on a credential prompt
// or fights the user's own git for index.lock.

use std::path::Path;

use serde::Serialize;

use crate::CoreError;

/// The anchor's status readout. A git failure is not "clean": `error` carries
/// git's stderr. `op` is "merge", "rebase" or "cherry-pick" while one is in
/// progress.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Status {
    /// `rev-parse --abbrev-ref HEAD`: "HEAD" when detached, None outside a
    /// repo or on an unborn branch.
    pub branch: Option<String>,
    pub dirty: bool,
    pub error: Option<String>,
    pub op: Option<&'static str>,
}

/// One changed path, as the sidebar's git view shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ChangedFile {
    /// The new path for a rename.
    pub path: String,
    /// Combined letter: M/A/D/R, U untracked, C conflicted.
    pub status: &'static str,
    /// Staged side's letter, "" for none.
    pub index: &'static str,
    /// Work-tree side's letter, "" for none.
    pub work: &'static str,
    pub conflicted: bool,
    /// The original path, for renames and copies only.
    pub orig: Option<String>,
}

/// Branch, dirty flag, error, and in-progress operation for `path`.
pub fn status(_path: &Path) -> Status {
    todo!("B4.1")
}

/// The current branch name, "HEAD" when detached, None when git can't say.
pub fn branch(_path: &Path) -> Option<String> {
    todo!("B4.1")
}

/// Changed files from `git status --porcelain -z`, in git's order. A git
/// failure is an error (`CoreError::Git`), never "no changes".
pub fn changed_files(_path: &Path) -> Result<Vec<ChangedFile>, CoreError> {
    todo!("B4.1")
}

/// Parse `git status --porcelain -z`. Paths are verbatim; a rename or copy
/// record is followed by one more record holding the original path.
pub fn parse_status_z(_stdout: &str) -> Vec<ChangedFile> {
    todo!("B4.1")
}

/// Porcelain status byte → the letter the sidebar shows. An unmerged side
/// (`U`) is "C": a conflict must not read as a plain edit.
pub fn status_letter(_c: u8) -> &'static str {
    todo!("B4.1")
}
