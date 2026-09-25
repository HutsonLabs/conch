// fs: the file-tree commands (plan, "Capabilities": list, stat, read, write,
// create, rename, trash, realpath, upload), moved out of src-tauri's local
// arms so the app and hut-server run one implementation.
//
// Two behaviors differ on purpose from the app's old local arm, because the
// server path needs them and the plan's §3 ("Never lose work") requires
// them:
//
// - `write_text` takes the base hash the editor loaded and refuses the save
//   (`CoreError::Conflict`) when the file changed underneath. It truncates,
//   and the bytes are flushed and fsynced before it returns, so an ack means
//   the save is on disk.
// - `remove` is a permanent recursive delete behind a lexical guard, the
//   semantics the SSH arm always had (a remote host has no Trash). The local
//   app keeps sending its own deletes to the Finder's Trash; `rename` and
//   `copy_in` therefore take the "discard the replaced target" step as a
//   parameter instead of hard-wiring either one.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::CoreError;

/// Names the file layer never shows and never traverses: listings drop them
/// before the cap, and the tree watcher drops events under them.
pub const EXCLUDED: [&str; 3] = [".git", "node_modules", ".DS_Store"];

/// Extra names only the walking surfaces (search, file-name search,
/// go-to-definition) skip: big generated trees worth showing in the sidebar
/// but never worth scanning.
pub const WALK_EXCLUDED_EXTRA: [&str; 3] = ["target", "dist", ".claude"];

/// How many entries one listing may carry.
pub const LIST_CAP: usize = 500;

/// Largest file `read_text` returns (12 MiB).
pub const READ_TEXT_MAX: u64 = 12 * 1024 * 1024;

/// Largest file `read_bytes` returns (20 MiB).
pub const READ_BYTES_MAX: u64 = 20 * 1024 * 1024;

/// True for a name in [`EXCLUDED`].
pub fn excluded(_name: &str) -> bool {
    todo!("B4.1")
}

/// True for a name the walks skip: [`EXCLUDED`] plus [`WALK_EXCLUDED_EXTRA`].
pub fn walk_excluded(_name: &str) -> bool {
    todo!("B4.1")
}

/// One row of a listing. `size` is null for directories and for symlinks
/// that don't resolve; `mtime` is unix seconds. `symlink` marks the entry
/// itself being a link; `is_dir`/`size`/`mtime` then describe the target
/// when it resolves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    /// Whether git ignores the entry (flagged, not dropped, unless the
    /// listing hides ignored entries).
    pub ignored: bool,
    pub size: Option<u64>,
    pub mtime: Option<u64>,
    pub symlink: bool,
}

/// Listing order. Directories always come first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Sort {
    /// Case-insensitive name (the default).
    #[default]
    Name,
    /// Newest first; entries without a timestamp last; ties by name.
    Mtime,
    /// Extension, then name. Extensionless names and dotfiles sort as the
    /// empty extension.
    Type,
}

impl Sort {
    /// The wire spelling: "mtime", "type", anything else (or none) is Name.
    pub fn parse(_s: Option<&str>) -> Sort {
        todo!("B4.1")
    }
}

/// One directory listing, the fs_list reply minus the caller's token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Listing {
    pub entries: Vec<Entry>,
    /// More than [`LIST_CAP`] entries survived filtering.
    pub capped: bool,
    /// The post-filter count before the cap ("500 of 4,312").
    pub total: usize,
}

/// List `dir` for the file tree: [`EXCLUDED`] names dropped, sorted, then
/// capped at [`LIST_CAP`]. With `include_ignored` false, gitignored entries
/// are dropped before the cap (and before counting); otherwise they are
/// flagged.
pub fn list(_dir: &Path, _include_ignored: bool, _sort: Sort) -> Result<Listing, CoreError> {
    todo!("B4.1")
}

/// Order `entries` in place the way [`list`] does.
pub fn sort_entries(_entries: &mut [Entry], _sort: Sort) {
    todo!("B4.1")
}

/// The subset of `entries` (direct children of `dir`, as `(is_dir, name)`)
/// that git ignores: the `.gitignore` chain up to the repo root (deepest
/// wins), then `.git/info/exclude`, then the global excludes file. Matchers
/// are cached per file and rebuilt when the file's mtime changes. Empty
/// outside a repo.
pub fn git_ignored<'a>(
    _dir: &Path,
    _entries: impl IntoIterator<Item = (bool, &'a str)>,
) -> HashSet<String> {
    todo!("B4.1")
}

/// Metadata for one path, with the same symlink reading as a listing row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stat {
    pub is_dir: bool,
    pub size: Option<u64>,
    pub mtime: Option<u64>,
    pub symlink: bool,
}

/// Stat `path` (lstat, then the target for a symlink). A dangling link is a
/// non-directory with null size and mtime. Used, among other things, to
/// verify an unacknowledged mutation before any retry (plan §3).
pub fn stat(_path: &Path) -> Result<Stat, CoreError> {
    todo!("B4.1")
}

/// The base hash of some file contents: lowercase hex SHA-256.
pub fn content_hash(_bytes: &[u8]) -> String {
    todo!("B4.1")
}

/// The base hash of the file at `path` now. A directory is `IsADirectory`.
pub fn hash_file(_path: &Path) -> Result<String, CoreError> {
    todo!("B4.1")
}

/// Read a UTF-8 text file for the editor: directories, files over
/// [`READ_TEXT_MAX`] (checked by size before reading) and non-UTF-8 files
/// are refused.
pub fn read_text(_path: &Path) -> Result<String, CoreError> {
    todo!("B4.1")
}

/// Read a file's raw bytes (previews, hex view), up to [`READ_BYTES_MAX`].
pub fn read_bytes(_path: &Path) -> Result<Vec<u8>, CoreError> {
    todo!("B4.1")
}

/// A save that landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Written {
    /// The base hash of the contents now on disk, for the editor's next save.
    pub hash: String,
}

/// Save the editor buffer over an existing regular file. Never creates a
/// file and never clobbers a directory. With `base_hash`, the save is
/// refused with `Conflict` when the file's current hash differs, and the
/// file is left untouched. The file is truncated to exactly `contents`,
/// written through a symlink rather than replacing it, keeps its mode, and
/// is fsynced before this returns.
pub fn write_text(
    _path: &Path,
    _contents: &str,
    _base_hash: Option<&str>,
) -> Result<Written, CoreError> {
    todo!("B4.1")
}

/// Create an empty file or a directory. Never clobbers: an existing path is
/// `Exists`, whatever its kind.
pub fn create(_path: &Path, _is_dir: bool) -> Result<(), CoreError> {
    todo!("B4.1")
}

/// What to do when a rename or copy's destination is taken.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OnConflict {
    /// Fail with `Exists`, so the UI can ask.
    #[default]
    Refuse,
    /// Discard the existing target, then take its place.
    Overwrite,
    /// Use the first free "name N" sibling instead.
    KeepBoth,
}

/// The keep-both sibling of `name` for attempt `n`: "report.txt" → "report
/// 2.txt", while directories and extensionless names get "report 2". A
/// leading dot is a hidden-file marker, not an extension (".env" → ".env 2").
pub fn keep_both_name(_name: &str, _is_dir: bool, _n: u32) -> String {
    todo!("B4.1")
}

/// How a replaced destination goes away under `OnConflict::Overwrite`: the
/// server passes a [`remove`]; the local app passes its Finder trash.
pub type Discard<'a> = &'a dyn Fn(&Path) -> Result<(), CoreError>;

/// Rename or move `from` to `to`, returning the destination actually used
/// (keep-both may change it). A move across filesystems falls back to copy
/// then delete.
pub fn rename(
    _from: &Path,
    _to: &Path,
    _on_conflict: OnConflict,
    _discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    todo!("B4.1")
}

/// Copy `src` (a file or a directory tree on this machine, symlinks
/// followed) into `dest_dir` under its own name: the tree's drag-in. Same
/// conflict rules as [`rename`]. Returns the path actually used.
pub fn copy_in(
    _src: &Path,
    _dest_dir: &Path,
    _on_conflict: OnConflict,
    _discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    todo!("B4.1")
}

/// Write `bytes` as a new file at `dest`: the receiving end of an upload
/// from another machine. Same conflict rules as [`rename`], and fsynced
/// before it returns. Returns the path actually used.
pub fn upload(
    _dest: &Path,
    _bytes: &[u8],
    _on_conflict: OnConflict,
    _discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    todo!("B4.1")
}

/// Why deleting `path` must be refused, or None. Purely lexical, as the SSH
/// arm's guard always was: `/`, `~` and the empty path are roots; relative
/// paths are refused; a path whose `..`-folded form escapes its root is
/// refused; and anything shallower than three components under `/` (one
/// under `~`) is a top-level path.
pub fn trash_refusal(_path: &str) -> Option<String> {
    todo!("B4.1")
}

/// Permanently delete `path` (recursively for a directory; a symlink goes as
/// the link, never its target), after [`trash_refusal`]. A leading `~` means
/// `home`. A path that is already gone succeeds, `rm -rf` style.
pub fn remove(_path: &str, _home: &Path) -> Result<(), CoreError> {
    todo!("B4.1")
}

/// Resolve a user-typed path to an absolute, canonical one: `~` and `~/…`
/// are relative to `home`, and so is any other relative path (the SFTP
/// session's cwd was the login home). Symlinks and `..` are resolved.
pub fn realpath(_path: &str, _home: &Path) -> Result<PathBuf, CoreError> {
    todo!("B4.1")
}
