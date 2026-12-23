// fs: the file-tree commands (plan, "Capabilities": list, stat, read, write,
// create, rename, trash, realpath, upload), moved out of src-tauri's local
// arms so the app and conch-server run one implementation.
//
// Two behaviors differ on purpose from the app's old local arm, because the
// server path needs them and the plan's §3 ("Never lose work") requires
// them:
//
// - `write_text` takes the base hash the editor loaded and refuses the save
//   (`CoreError::Conflict`) when the file changed underneath. It truncates,
//   and the bytes are flushed and fsynced before it returns, so an ack means
//   the save is on disk.
// - `remove` is a permanent recursive delete, the semantics the SSH arm
//   always had (a remote host has no Trash). Its guard is the SSH arm's
//   lexical one plus a check on the real path, symlinked parents resolved,
//   that refuses the home directory and its ancestors however deep they
//   are: with nothing to recover from, a disguised path must not pass. The local
//   app keeps sending its own deletes to the Finder's Trash; `rename` and
//   `copy_in` therefore take the "discard the replaced target" step as a
//   parameter instead of hard-wiring either one.
//
// Nothing that adds an entry (`upload`, `copy_in`, a `rename` across
// filesystems) writes at its destination directly. The new entry is built
// under a scratch name beside it and renamed into place once complete, and
// only then is a replaced target discarded. A write that fails (a full
// disk, an unreadable source file) therefore removes only its own scratch
// entry: the destination holds exactly what it held before, whether that
// was nothing or the file an Overwrite was about to replace.
//
// Nothing opens a file that isn't a regular one. An open(2) of a named pipe
// blocks until the other end appears, and a server worker stuck there never
// answers; readers, saves and copies refuse such files ("not a regular
// file"), and search skips them.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::CoreError;

/// Names the file layer never shows and never traverses: listings drop them
/// before the cap, and the tree watcher drops events under them.
pub const EXCLUDED: [&str; 4] = [".git", ".jj", "node_modules", ".DS_Store"];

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
pub fn excluded(name: &str) -> bool {
    EXCLUDED.contains(&name)
}

/// True for a name the walks skip: [`EXCLUDED`] plus [`WALK_EXCLUDED_EXTRA`].
pub fn walk_excluded(name: &str) -> bool {
    excluded(name) || WALK_EXCLUDED_EXTRA.contains(&name)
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
    pub fn parse(s: Option<&str>) -> Sort {
        match s {
            Some("mtime") => Sort::Mtime,
            Some("type") => Sort::Type,
            _ => Sort::Name,
        }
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
pub fn list(dir: &Path, include_ignored: bool, sort: Sort) -> Result<Listing, CoreError> {
    let mut entries: Vec<Entry> = std::fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            // DirEntry::metadata is an lstat: exactly the symlink probe.
            let lmeta = e.metadata().ok();
            let symlink = lmeta.as_ref().is_some_and(|m| m.file_type().is_symlink());
            let meta = if symlink {
                std::fs::metadata(e.path()).ok()
            } else {
                lmeta
            };
            let (is_dir, size, mtime) = describe(meta.as_ref());
            Entry {
                name,
                is_dir,
                ignored: false,
                size,
                mtime,
                symlink,
            }
        })
        .filter(|e| !excluded(&e.name))
        .collect();
    sort_entries(&mut entries, sort);
    let flags =
        |entries: &[Entry]| git_ignored(dir, entries.iter().map(|e| (e.is_dir, e.name.as_str())));
    if !include_ignored {
        // Dropped before the count and the cap, so a huge ignored build/
        // can't crowd real entries out of the window. What remains is all
        // not-ignored by definition.
        let ig = flags(&entries);
        entries.retain(|e| !ig.contains(&e.name));
    }
    let total = entries.len();
    let capped = total > LIST_CAP;
    entries.truncate(LIST_CAP);
    if include_ignored {
        // Only the rows actually shipped need a flag.
        let ig = flags(&entries);
        for e in &mut entries {
            e.ignored = ig.contains(&e.name);
        }
    }
    Ok(Listing {
        entries,
        capped,
        total,
    })
}

/// A listing with its subdirectories' listings nested under it, down to a
/// depth: what the file tree needs to show a directory expanded several
/// levels (a restored tree, "expand all") in one round trip instead of one
/// per directory (plan T4.2: at most one request per level). Serializes as a
/// [`Listing`] plus a `children` object keyed by entry name; `children` is
/// omitted when empty, so a depth-1 tree is byte-for-byte a plain listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TreeListing {
    #[serde(flatten)]
    pub listing: Listing,
    /// Each listed subdirectory's own tree, one level shallower, by entry
    /// name. Symlinked directories are never descended (a link loop can't
    /// recurse), and a subdirectory that can't be read is left out: the
    /// tree lists it on demand when expanded, and gets its error then.
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub children: std::collections::BTreeMap<String, TreeListing>,
}

/// [`list`] `dir`, and with `depth` > 1 each directory entry it returned
/// (after filtering and the cap) the same way with `depth - 1`. `depth` 0 is
/// treated as 1: a listing always lists `dir` itself. Only `dir`'s own
/// listing failing is an error.
pub fn list_tree(
    dir: &Path,
    include_ignored: bool,
    sort: Sort,
    depth: usize,
) -> Result<TreeListing, CoreError> {
    let listing = list(dir, include_ignored, sort)?;
    let mut children = std::collections::BTreeMap::new();
    if depth > 1 {
        for e in listing.entries.iter().filter(|e| e.is_dir && !e.symlink) {
            if let Ok(child) = list_tree(&dir.join(&e.name), include_ignored, sort, depth - 1) {
                children.insert(e.name.clone(), child);
            }
        }
    }
    Ok(TreeListing { listing, children })
}

/// `(is_dir, size, mtime)` for a listing row or a stat from the (followed)
/// metadata; None (a dangling link) is a non-directory with nulls.
fn describe(meta: Option<&std::fs::Metadata>) -> (bool, Option<u64>, Option<u64>) {
    let is_dir = meta.is_some_and(|m| m.is_dir());
    let size = meta.filter(|m| !m.is_dir()).map(|m| m.len());
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs());
    (is_dir, size, mtime)
}

/// Extension sort key: lowercase extension, empty for extensionless names and
/// dotfiles (a leading dot is a hidden-file marker, not an extension, the
/// same reading as [`keep_both_name`]).
fn ext_key(name: &str) -> String {
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ext.to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Order `entries` in place the way [`list`] does.
pub fn sort_entries(entries: &mut [Entry], sort: Sort) {
    let by_name = |a: &Entry, b: &Entry| a.name.to_lowercase().cmp(&b.name.to_lowercase());
    match sort {
        Sort::Mtime => entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then(b.mtime.cmp(&a.mtime))
                .then_with(|| by_name(a, b))
        }),
        Sort::Type => entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| ext_key(&a.name).cmp(&ext_key(&b.name)))
                .then_with(|| by_name(a, b))
        }),
        Sort::Name => entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| by_name(a, b))),
    }
}

// --- Cached gitignore matching ----------------------------------------------
//
// Listings and search match against compiled matchers from the `ignore` crate
// (ripgrep's gitignore engine) instead of spawning `git check-ignore` per
// directory. They're cached per gitignore *file* (each file belongs to exactly
// one repo root), and invalidated by an mtime/existence stat on each consulted
// file at access time: a handful of stats per listing, no watcher plumbing,
// and an edit to any .gitignore or .git/info/exclude takes effect on the very
// next call.
//
// Precedence mirrors git: the deepest .gitignore between the listed dir and
// the repo root wins, then shallower ones, then .git/info/exclude, then the
// global core.excludesFile matcher (loaded once per process; edits to it need
// a restart). Ancestor-ignored propagation comes from
// matched_path_or_any_parents. Known degradations vs check-ignore, both
// deliberate: tracked-ness is not consulted (neither does check-ignore), and
// a linked worktree's info/exclude in the common gitdir is not read (its .git
// is a file, so the join simply doesn't exist).

struct CachedGitignore {
    /// Modified time when compiled; None = the file didn't exist then.
    mtime: Option<SystemTime>,
    /// None when the file didn't exist (nothing to match against).
    matcher: Option<Gitignore>,
}

static IGNORE_FILES: LazyLock<Mutex<HashMap<PathBuf, CachedGitignore>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static GLOBAL_IGNORE: LazyLock<Gitignore> = LazyLock::new(|| Gitignore::global().0);

/// The compiled matcher for one gitignore-format file, rebuilt when its mtime
/// (or existence) changed since compilation. None = file absent. `root` is the
/// directory the patterns anchor to: the file's own directory for a
/// .gitignore, but the *repo root* for .git/info/exclude, whose patterns are
/// root-relative (a matcher rooted at .git/info would trip
/// matched_path_or_any_parents' under-the-root assert on every listed path).
fn cached_matcher(file: &Path, root: &Path) -> Option<Gitignore> {
    let mtime = std::fs::symlink_metadata(file)
        .ok()
        .and_then(|m| m.modified().ok());
    let mut g = IGNORE_FILES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(c) = g.get(file) {
        if c.mtime == mtime {
            return c.matcher.clone();
        }
    }
    let matcher = mtime.and_then(|_| {
        let mut b = GitignoreBuilder::new(root);
        b.add(file);
        b.build().ok()
    });
    // Compiled matchers are small, but roots come and go with workspaces;
    // reset wholesale past a generous bound (worst case: a recompile).
    if g.len() > 512 {
        g.clear();
    }
    g.insert(
        file.to_path_buf(),
        CachedGitignore {
            mtime,
            matcher: matcher.clone(),
        },
    );
    matcher
}

/// Nearest ancestor of `dir` (inclusive) containing `.git`, a directory or a
/// worktree's pointer file alike. None = not in a repo; [`git_ignored`] then
/// ignores nothing, matching check-ignore's exit 128.
pub fn repo_root(dir: &Path) -> Option<&Path> {
    dir.ancestors().find(|a| a.join(".git").exists())
}

/// The subset of `entries` (direct children of `dir`, as `(is_dir, name)`)
/// that git ignores: the `.gitignore` chain up to the repo root (deepest
/// wins), then `.git/info/exclude`, then the global excludes file. Matchers
/// are cached per file and rebuilt when the file's mtime changes. Empty
/// outside a repo.
pub fn git_ignored<'a>(
    dir: &Path,
    entries: impl IntoIterator<Item = (bool, &'a str)>,
) -> HashSet<String> {
    let mut out = HashSet::new();
    let Some(root) = repo_root(dir) else {
        return out;
    };
    // Matchers governing `dir`, deepest first: the order the verdict walk
    // below relies on for git's "closest file wins" rule.
    let mut matchers: Vec<Gitignore> = Vec::new();
    for anc in dir.ancestors() {
        if let Some(m) = cached_matcher(&anc.join(".gitignore"), anc) {
            matchers.push(m);
        }
        if anc == root {
            break;
        }
    }
    if let Some(m) = cached_matcher(&root.join(".git/info/exclude"), root) {
        matchers.push(m);
    }
    for (is_dir, name) in entries {
        let p = dir.join(name);
        let verdict =
            matchers
                .iter()
                .find_map(|m| match m.matched_path_or_any_parents(&p, is_dir) {
                    ignore::Match::None => None,
                    ignore::Match::Ignore(_) => Some(true),
                    ignore::Match::Whitelist(_) => Some(false),
                });
        // The global matcher was built rootless, so it gets the repo-relative
        // path (an absolute one would trip its under-the-root assertion).
        let ignored = verdict.unwrap_or_else(|| {
            p.strip_prefix(root)
                .is_ok_and(|rel| GLOBAL_IGNORE.matched(rel, is_dir).is_ignore())
        });
        if ignored {
            out.insert(name.to_string());
        }
    }
    out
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
pub fn stat(path: &Path) -> Result<Stat, CoreError> {
    let lmeta = std::fs::symlink_metadata(path)?;
    let symlink = lmeta.file_type().is_symlink();
    let meta = if symlink {
        std::fs::metadata(path).ok()
    } else {
        Some(lmeta)
    };
    let (is_dir, size, mtime) = describe(meta.as_ref());
    Ok(Stat {
        is_dir,
        size,
        mtime,
        symlink,
    })
}

/// The base hash of some file contents: lowercase hex SHA-256.
pub fn content_hash(bytes: &[u8]) -> String {
    hex(Sha256::digest(bytes).as_slice())
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// [`content_hash`] of everything `r` yields, streamed through the hasher
/// in chunks so a file of any size hashes in constant memory.
fn hash_stream(mut r: impl Read) -> std::io::Result<String> {
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match r.read(&mut buf) {
            Ok(0) => return Ok(hex(hasher.finalize().as_slice())),
            Ok(n) => hasher.update(&buf[..n]),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
}

/// The error for a file that exists but isn't a regular one (a named pipe,
/// a socket, a device), which nothing here opens.
fn not_regular() -> std::io::Error {
    std::io::Error::other("not a regular file")
}

/// Stat `path` (following symlinks) as a file about to be opened: a
/// directory is `IsADirectory`, and anything else that isn't a regular file
/// is refused before an open could block on it.
fn regular_file(path: &Path) -> Result<std::fs::Metadata, CoreError> {
    let meta = std::fs::metadata(path)?;
    if meta.is_dir() {
        return Err(CoreError::IsADirectory);
    }
    if !meta.is_file() {
        return Err(not_regular().into());
    }
    Ok(meta)
}

/// The base hash of the file at `path` now. A directory is `IsADirectory`;
/// other non-regular files are refused.
pub fn hash_file(path: &Path) -> Result<String, CoreError> {
    regular_file(path)?;
    Ok(hash_stream(std::fs::File::open(path)?)?)
}

/// Read a whole file after the kind and size checks the readers share.
fn read_capped(path: &Path, max: u64) -> Result<Vec<u8>, CoreError> {
    let meta = regular_file(path)?;
    if meta.len() > max {
        return Err(CoreError::TooLarge(meta.len()));
    }
    Ok(std::fs::read(path)?)
}

/// Read a UTF-8 text file for the editor: directories, files over
/// [`READ_TEXT_MAX`] (checked by size before reading) and non-UTF-8 files
/// are refused.
pub fn read_text(path: &Path) -> Result<String, CoreError> {
    String::from_utf8(read_capped(path, READ_TEXT_MAX)?).map_err(|_| CoreError::NotUtf8)
}

/// Read a file's raw bytes (previews, hex view), up to [`READ_BYTES_MAX`].
pub fn read_bytes(path: &Path) -> Result<Vec<u8>, CoreError> {
    read_capped(path, READ_BYTES_MAX)
}

/// Default for [`read_head`]: 2 MiB of a huge log is plenty to look at.
pub const READ_HEAD_DEFAULT: u64 = 2 * 1024 * 1024;

/// The start of a file too big for [`read_text`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Head {
    pub text: String,
    /// The file goes on past `text`.
    pub truncated: bool,
    /// The whole file's size in bytes.
    pub size: u64,
}

/// NUL sniff over the first 8 KiB: git's own test for a binary file.
pub fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8192).any(|&b| b == 0)
}

/// Read the first `max` bytes (default [`READ_HEAD_DEFAULT`], at most
/// [`READ_TEXT_MAX`]) of a file, for the editor's read-only "showing the
/// first N MB" view. A binary head is `NotUtf8` (the caller shows the hex
/// view instead). The cut can split a multi-byte character, so the decode
/// is lossy: one replacement glyph at the very end beats refusing the file.
pub fn read_head(path: &Path, max: Option<u64>) -> Result<Head, CoreError> {
    let max = max.unwrap_or(READ_HEAD_DEFAULT).min(READ_TEXT_MAX);
    let size = regular_file(path)?.len();
    let mut buf = Vec::with_capacity(max.min(size) as usize);
    std::fs::File::open(path)?.take(max).read_to_end(&mut buf)?;
    if looks_binary(&buf) {
        return Err(CoreError::NotUtf8);
    }
    Ok(Head {
        text: String::from_utf8_lossy(&buf).into_owned(),
        truncated: size > buf.len() as u64,
        size,
    })
}

/// A save that landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Written {
    /// The base hash of the contents now on disk, for the editor's next save.
    pub hash: String,
}

/// Save the editor buffer over an existing regular file. Never creates a
/// file, never clobbers a directory, and refuses other non-regular files.
/// With `base_hash`, the save is refused with `Conflict` when the file's
/// current hash differs (hashed as a stream, whatever the file's size), and
/// the file is left untouched. The file is truncated to exactly `contents`,
/// written through a symlink rather than replacing it, keeps its mode, and
/// is fsynced before this returns.
pub fn write_text(
    path: &Path,
    contents: &str,
    base_hash: Option<&str>,
) -> Result<Written, CoreError> {
    regular_file(path)?;
    // Opened in place, never created or replaced: the write follows a
    // symlink to its target and the inode keeps its mode.
    // Read access only when the base hash needs the old bytes, so a
    // write-only file still saves.
    let mut f = std::fs::OpenOptions::new()
        .read(base_hash.is_some())
        .write(true)
        .open(path)?;
    if let Some(base) = base_hash {
        let current_hash = hash_stream(&mut f)?;
        if current_hash != base {
            return Err(CoreError::Conflict { current_hash });
        }
        f.rewind()?;
    }
    f.set_len(0)?;
    f.write_all(contents.as_bytes())?;
    f.sync_all()?;
    Ok(Written {
        hash: content_hash(contents.as_bytes()),
    })
}

/// Create an empty file or a directory. Never clobbers: an existing path is
/// `Exists`, whatever its kind.
pub fn create(path: &Path, is_dir: bool) -> Result<(), CoreError> {
    let (p, _) = resolve_dest(path, None, OnConflict::Refuse)?;
    let made = if is_dir {
        std::fs::create_dir(&p)
    } else {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&p)
            .map(|_| ())
    };
    // create_new closes the race with anything that appeared since the check.
    made.map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => CoreError::Exists(name_of(&p)),
        _ => e.into(),
    })
}

/// The final component of a path already validated by [`resolve_dest`].
fn name_of(p: &Path) -> String {
    p.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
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
pub fn keep_both_name(name: &str, is_dir: bool, n: u32) -> String {
    if !is_dir {
        if let Some(dot) = name.rfind('.').filter(|&i| i > 0) {
            return format!("{} {n}{}", &name[..dot], &name[dot..]);
        }
    }
    format!("{name} {n}")
}

/// How a replaced destination goes away under `OnConflict::Overwrite`: the
/// server passes a [`remove`]; the local app passes its Finder trash.
pub type Discard<'a> = &'a dyn Fn(&Path) -> Result<(), CoreError>;

/// Whether an entry exists at `p` itself: an lstat, so a dangling symlink
/// counts as present, the way a listing shows it.
fn present(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// The (device, inode) pair naming one file.
fn identity(m: &std::fs::Metadata) -> (u64, u64) {
    (m.dev(), m.ino())
}

/// Whether the directory `dir` (by identity) is `path` or one of its real
/// ancestors, symlinks resolved.
fn is_within(dir: (u64, u64), path: &Path) -> bool {
    let Ok(real) = std::fs::canonicalize(path) else {
        return false;
    };
    real.ancestors()
        .filter_map(|a| std::fs::metadata(a).ok())
        .any(|m| identity(&m) == dir)
}

/// Whether `to` reaches the very entry `from` is, rather than another one:
/// `from == to`, or a case-only (or normalization-only) rename on a
/// case-insensitive volume such as APFS's default, where looking up
/// "foo.txt" finds "Foo.txt". Such a rename is no conflict, and discarding
/// "the target" would discard the source.
fn same_entry(from: &Path, to: &Path) -> bool {
    let (Ok(a), Ok(b)) = (
        std::fs::symlink_metadata(from),
        std::fs::symlink_metadata(to),
    ) else {
        return false;
    };
    if identity(&a) != identity(&b) {
        return false;
    }
    if a.is_dir() || a.nlink() <= 1 {
        return true;
    }
    // A file with several hard links: `to` is the source itself only when
    // its name is the source's, or when no entry is spelled exactly like it
    // (the lookup folded case to reach the source).
    let Some(name) = to.file_name() else {
        return false;
    };
    let same_dir = |a: Option<&Path>, b: Option<&Path>| match (a, b) {
        (Some(a), Some(b)) => std::fs::canonicalize(a).ok() == std::fs::canonicalize(b).ok(),
        _ => false,
    };
    if from.file_name() == Some(name) && same_dir(from.parent(), to.parent()) {
        return true;
    }
    let spelled = to
        .parent()
        .and_then(|p| std::fs::read_dir(p).ok())
        .is_some_and(|mut rd| rd.any(|e| e.is_ok_and(|e| e.file_name() == name)));
    !spelled
}

/// `path`'s final component and parent, once the name is usable and the
/// parent exists.
fn dest_parts(path: &Path) -> Result<(&str, &Path), CoreError> {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(CoreError::InvalidName)?;
    if name.is_empty() || name == "." || name == ".." {
        return Err(CoreError::InvalidName);
    }
    let parent = path.parent().ok_or(CoreError::InvalidName)?;
    if !parent.is_dir() {
        return Err(CoreError::NoParent);
    }
    Ok((name, parent))
}

/// Where a new entry named by `path`'s final component goes, and whether an
/// existing entry there is to be discarded first. The name must be usable
/// and the parent must exist ([`dest_parts`]); a free path is used as-is,
/// and a taken one (a dangling symlink included) is resolved by
/// `on_conflict`. `src` is the entry being moved or copied there, if any: it
/// picks the keep-both suffix style, and Overwrite is refused when the
/// target is `src` or holds it, since discarding the target would discard
/// the source. Nothing is discarded here; the caller does that once the
/// replacement is ready ([`place`]).
fn resolve_dest(
    path: &Path,
    src: Option<&Path>,
    on_conflict: OnConflict,
) -> Result<(PathBuf, bool), CoreError> {
    resolve_dest_as(path, src, src.is_some_and(|s| s.is_dir()), on_conflict)
}

/// [`resolve_dest`] for an entry whose kind is known without a source path
/// on this machine (a drop from another one): `is_dir` picks the keep-both
/// suffix style.
fn resolve_dest_as(
    path: &Path,
    src: Option<&Path>,
    src_is_dir: bool,
    on_conflict: OnConflict,
) -> Result<(PathBuf, bool), CoreError> {
    let (name, parent) = dest_parts(path)?;
    let Ok(taken) = std::fs::symlink_metadata(path) else {
        return Ok((path.to_path_buf(), false));
    };
    match on_conflict {
        OnConflict::KeepBoth => (2..1000)
            .map(|n| parent.join(keep_both_name(name, src_is_dir, n)))
            .find(|cand| !present(cand))
            .map(|p| (p, false))
            .ok_or(CoreError::NoAvailableName),
        OnConflict::Overwrite => {
            let holds_src = src.is_some_and(|s| {
                std::fs::symlink_metadata(s).is_ok_and(|m| identity(&m) == identity(&taken))
                    || s.parent().is_some_and(|p| is_within(identity(&taken), p))
            });
            if holds_src {
                return Err(CoreError::Refused(
                    "refusing to replace an item with itself or something inside it".into(),
                ));
            }
            Ok((path.to_path_buf(), true))
        }
        OnConflict::Refuse => Err(CoreError::Exists(name.to_string())),
    }
}

/// EXDEV, the "invalid cross-device link" errno a rename reports when source
/// and destination live on different filesystems (18 on macOS and Linux).
fn is_cross_device(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::CrossesDevices || e.raw_os_error() == Some(18)
}

/// A scratch path beside `dest` for building its replacement:
/// `.<name>.hut-<pid>-<n>`, the name cut short enough to stay under the
/// 255-byte name limit. Callers claim it with an exclusive create, so a
/// collision is an error rather than a clobber.
fn scratch_path(dest: &Path) -> PathBuf {
    static N: AtomicU32 = AtomicU32::new(0);
    let name = name_of(dest);
    let mut cut = name.len().min(200);
    while !name.is_char_boundary(cut) {
        cut -= 1;
    }
    let n = N.fetch_add(1, Ordering::Relaxed);
    dest.with_file_name(format!(".{}.hut-{}-{n}", &name[..cut], std::process::id()))
}

/// Run `build` on a freshly claimed scratch path beside `dest`, removing
/// whatever it left there if it fails. Returns the scratch path.
fn stage(
    dest: &Path,
    build: impl FnOnce(&Path) -> std::io::Result<()>,
) -> Result<PathBuf, CoreError> {
    let scratch = scratch_path(dest);
    if let Err(e) = build(&scratch) {
        // An AlreadyExists here is the exclusive claim failing: that entry
        // isn't ours to remove.
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            let _ = remove_entry(&scratch);
        }
        return Err(e.into());
    }
    Ok(scratch)
}

/// Move a finished `scratch` entry to `dest`. With `replace`, the existing
/// target is discarded first, only now that its replacement is complete;
/// otherwise a `dest` that became taken meanwhile is `Exists`. On any
/// failure the scratch entry is removed and the destination is as it was
/// (short of a discard that already ran).
fn place(
    scratch: &Path,
    dest: &Path,
    replace: bool,
    discard: Discard<'_>,
) -> Result<(), CoreError> {
    let placed = if replace {
        discard(dest).and_then(|()| Ok(std::fs::rename(scratch, dest)?))
    } else if present(dest) {
        Err(CoreError::Exists(name_of(dest)))
    } else {
        std::fs::rename(scratch, dest).map_err(CoreError::from)
    };
    if placed.is_err() {
        let _ = remove_entry(scratch);
    }
    placed
}

/// Copy `src` to the scratch path `dest`, claiming it exclusively. A
/// non-regular file is refused before anything is claimed.
fn copy_claimed(src: &Path, dest: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        std::fs::create_dir(dest)?;
        copy_children(src, dest)
    } else {
        if !std::fs::metadata(src)?.is_file() {
            return Err(not_regular());
        }
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dest)?;
        // Onto the empty file just claimed; the copy brings the mode along.
        std::fs::copy(src, dest).map(|_| ())
    }
}

/// Recursive copy of a directory's contents into a directory this call
/// created. Follows symlinks, so a linked directory arrives as a real one,
/// as a Finder drag-copy does. A non-regular file anywhere in the tree fails
/// the copy (the caller clears the partial tree).
fn copy_children(src: &Path, dest: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let (from, to) = (entry.path(), dest.join(entry.file_name()));
        let meta = std::fs::metadata(&from)?;
        if meta.is_dir() {
            std::fs::create_dir(&to)?;
            copy_children(&from, &to)?;
        } else if meta.is_file() {
            std::fs::copy(&from, &to)?;
        } else {
            return Err(not_regular());
        }
    }
    Ok(())
}

/// Whether `a` and `b` live on the same device, so a rename between them
/// can work. Unknown counts as the same: the rename then finds out.
fn same_device(a: &Path, b: &Path) -> bool {
    match (std::fs::symlink_metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => a.dev() == b.dev(),
        _ => true,
    }
}

/// Remove a file or a whole directory tree (a symlink as the link).
fn remove_entry(p: &Path) -> std::io::Result<()> {
    if std::fs::symlink_metadata(p)?.is_dir() {
        std::fs::remove_dir_all(p)
    } else {
        std::fs::remove_file(p)
    }
}

/// Rename or move `from` to `to`, returning the destination actually used
/// (keep-both may change it). `from` is the entry itself, so a dangling
/// symlink moves as the link. A `to` that reaches `from` itself (the same
/// path, or a case-only rename on a case-insensitive volume) is a plain
/// rename whatever `on_conflict` says. A move across filesystems falls back
/// to copy then delete, the copy built beside the destination and moved into
/// place (and any target discarded) only once complete.
pub fn rename(
    from: &Path,
    to: &Path,
    on_conflict: OnConflict,
    discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    if !present(from) {
        return Err(CoreError::SourceGone);
    }
    let (dest, mut replace) = if same_entry(from, to) {
        // Validated like any destination, but never a conflict: the only
        // entry there is the source.
        dest_parts(to)?;
        (to.to_path_buf(), false)
    } else {
        resolve_dest(to, Some(from), on_conflict)?
    };
    let parent = dest.parent().ok_or(CoreError::InvalidName)?;
    if same_device(from, parent) {
        if replace {
            discard(&dest)?;
            replace = false;
        }
        match std::fs::rename(from, &dest) {
            Ok(()) => return Ok(dest),
            // One device, two mounts (a Linux bind mount): copy after all.
            Err(e) if is_cross_device(&e) => {}
            Err(e) => return Err(e.into()),
        }
    }
    let scratch = stage(&dest, |s| copy_claimed(from, s))?;
    place(&scratch, &dest, replace, discard)?;
    remove_entry(from)?;
    Ok(dest)
}

/// Copy `src` (a file or a directory tree on this machine, symlinks
/// followed) into `dest_dir` under its own name: the tree's drag-in. Same
/// conflict rules as [`rename`]. A directory copied into itself or one of
/// its descendants is refused (it would recurse until the path is too
/// long). The copy is built beside the destination and moved into place
/// (and any target discarded) only once complete, so one that fails partway
/// leaves the destination as it was. Returns the path actually used.
pub fn copy_in(
    src: &Path,
    dest_dir: &Path,
    on_conflict: OnConflict,
    discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    let name = src.file_name().ok_or(CoreError::InvalidName)?;
    if !present(src) {
        return Err(CoreError::SourceGone);
    }
    if let Ok(m) = std::fs::metadata(src) {
        if m.is_dir() && is_within(identity(&m), dest_dir) {
            return Err(CoreError::Refused(
                "refusing to copy a folder into itself".into(),
            ));
        }
    }
    let (target, replace) = resolve_dest(&dest_dir.join(name), Some(src), on_conflict)?;
    let scratch = stage(&target, |s| copy_claimed(src, s))?;
    place(&scratch, &target, replace, discard)?;
    Ok(target)
}

/// One entry of a file or folder dropped from another machine: its path
/// relative to the dropped item (`""` for the item itself, `/`-separated
/// below it) and what it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DropEntry {
    pub path: String,
    pub kind: DropKind,
}

/// A dropped directory, a file with its contents, or a file whose contents
/// were already sent to this host and staged at a path (a file too large to
/// travel with the rest of the drop). A staged file is moved into the drop
/// when it can be, else copied; either way it is used up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DropKind {
    Dir,
    File(Vec<u8>),
    Staged(PathBuf),
}

/// Lay out a file or folder dropped from another machine as `dest_dir/name`:
/// the receiving end of a remote tree's drag-in, whose source is on the
/// client. `entries` holds the item itself (path `""`) first, then, for a
/// folder, everything under it with parents before children. The same
/// conflict rules as [`rename`] apply to `name`. Everything is checked
/// before anything is written: `name` must be one plain path component,
/// every entry path must stay inside the drop (no `..`, `.`, empty or
/// absolute components) and name a child of a folder listed before it, and
/// nothing may be listed twice. The tree is built beside the destination and
/// moved into place only once complete, so the whole drop lands or none of
/// it does. Returns the path actually used.
pub fn drop_in(
    dest_dir: &Path,
    name: &str,
    entries: &[DropEntry],
    on_conflict: OnConflict,
    discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(CoreError::InvalidName);
    }
    let root_is_dir = check_drop(entries)?;
    let (target, replace) = resolve_dest_as(&dest_dir.join(name), None, root_is_dir, on_conflict)?;
    let scratch = stage(&target, |s| {
        for entry in entries {
            let at = if entry.path.is_empty() { s.to_path_buf() } else { s.join(&entry.path) };
            match &entry.kind {
                DropKind::Dir => std::fs::create_dir(&at)?,
                DropKind::File(bytes) => {
                    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&at)?;
                    f.write_all(bytes)?;
                    f.sync_all()?;
                }
                DropKind::Staged(from) => {
                    // A rename across filesystems fails; the copy covers it.
                    if std::fs::rename(from, &at).is_err() {
                        std::fs::copy(from, &at)?;
                    }
                    std::fs::File::open(&at)?.sync_all()?;
                }
            }
        }
        Ok(())
    })?;
    place(&scratch, &target, replace, discard)?;
    Ok(target)
}

/// Validate a drop's entries (see [`drop_in`]); whether the item is a
/// folder.
fn check_drop(entries: &[DropEntry]) -> Result<bool, CoreError> {
    let bad = |why: String| CoreError::Invalid(format!("bad drop: {why}"));
    let (root, rest) = entries.split_first().ok_or_else(|| bad("no entries".into()))?;
    if !root.path.is_empty() {
        return Err(bad(format!("the first entry must be the dropped item itself, not {:?}", root.path)));
    }
    let root_is_dir = root.kind == DropKind::Dir;
    let mut dirs: HashSet<&str> = HashSet::from([""]);
    let mut seen: HashSet<&str> = HashSet::new();
    for entry in rest {
        if !root_is_dir {
            return Err(bad(format!("{:?} is listed under a file", entry.path)));
        }
        let path = entry.path.as_str();
        if path.split('/').any(|c| c.is_empty() || c == "." || c == ".." || c.contains('\0')) {
            return Err(bad(format!("{path:?} is not a path inside the drop")));
        }
        let parent = path.rsplit_once('/').map_or("", |(p, _)| p);
        if !dirs.contains(parent) {
            return Err(bad(format!("{path:?} comes before its folder")));
        }
        if !seen.insert(path) {
            return Err(bad(format!("{path:?} is listed twice")));
        }
        if entry.kind == DropKind::Dir {
            dirs.insert(path);
        }
    }
    Ok(root_is_dir)
}

/// Write `bytes` as a new file at `dest`: the receiving end of an upload
/// from another machine. Same conflict rules as [`rename`]. The bytes are
/// written and fsynced under a scratch name beside the destination, then
/// moved into place (and any target discarded), so a write that fails (a
/// full disk) leaves the destination exactly as it was. Returns the path
/// actually used.
pub fn upload(
    dest: &Path,
    bytes: &[u8],
    on_conflict: OnConflict,
    discard: Discard<'_>,
) -> Result<PathBuf, CoreError> {
    let (target, replace) = resolve_dest(dest, None, on_conflict)?;
    let scratch = stage(&target, |s| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(s)?;
        f.write_all(bytes)?;
        f.sync_all()
    })?;
    place(&scratch, &target, replace, discard)?;
    Ok(target)
}

/// Why deleting `path` must be refused, or None. Purely lexical, as the SSH
/// arm's guard always was (it runs this one; [`remove`] adds a check on the
/// real path): `/`, `~` and the empty path are roots; relative
/// paths are refused; a path whose `..`-folded form escapes its root is
/// refused; and anything shallower than three components under `/` (one
/// under `~`) is a top-level path.
pub fn trash_refusal(path: &str) -> Option<String> {
    let p = if path == "/" {
        path
    } else {
        path.trim_end_matches('/')
    };
    if p.is_empty() || p == "~" || p == "/" {
        return Some("refusing to delete a root path".into());
    }
    let (min_depth, rest) = if let Some(r) = p.strip_prefix("~/") {
        (1, r)
    } else if let Some(r) = p.strip_prefix('/') {
        (3, r)
    } else {
        return Some("refusing to delete a relative path".into());
    };
    let mut depth: usize = 0;
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => match depth.checked_sub(1) {
                Some(d) => depth = d,
                None => return Some("refusing to delete a path that escapes its root".into()),
            },
            _ => depth += 1,
        }
    }
    if depth < min_depth {
        return Some("refusing to delete a top-level path".into());
    }
    None
}

/// `path` with a leading `~` (alone or as `~/…`) expanded against `home`.
fn expand_tilde(path: &str, home: &Path) -> PathBuf {
    match path.strip_prefix('~') {
        Some("") => home.to_path_buf(),
        Some(rest) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
        _ => PathBuf::from(path),
    }
}

/// Where the entry `path` names really is: its parent canonicalized, with the
/// final component kept, so a symlink is still the link (not its target)
/// while a symlinked parent can't disguise where the link lives. A path
/// ending in `..` names a directory, canonicalized whole.
fn real_location(path: &Path) -> std::io::Result<PathBuf> {
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => Ok(std::fs::canonicalize(parent)?.join(name)),
        _ => std::fs::canonicalize(path),
    }
}

/// Why deleting the entry at `real` (from [`real_location`]) must be
/// refused, or None: the filesystem root, `home` or any ancestor of it
/// (however deep the home is), or anything shallower than three components
/// under `/`.
fn real_refusal(real: &Path, home: &Path) -> Option<String> {
    if real.parent().is_none() {
        return Some("refusing to delete a root path".into());
    }
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_path_buf());
    if home.starts_with(real) {
        return Some("refusing to delete the home directory or an ancestor of it".into());
    }
    if real.components().count() < 4 {
        return Some("refusing to delete a top-level path".into());
    }
    None
}

/// Permanently delete `path` (recursively for a directory; a symlink goes as
/// the link, never its target). A leading `~` means `home`. Refused by
/// [`trash_refusal`] on the path as given, then on its real location:
/// symlinked parents resolved, `home` and its ancestors refused, the depth
/// rule applied again. A path that is already gone succeeds, `rm -rf` style.
pub fn remove(path: &str, home: &Path) -> Result<(), CoreError> {
    if let Some(why) = trash_refusal(path) {
        return Err(CoreError::Refused(why));
    }
    let gone = |e: &std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
    let real = match real_location(&expand_tilde(path, home)) {
        Ok(real) => real,
        Err(e) if gone(&e) => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    if let Some(why) = real_refusal(&real, home) {
        return Err(CoreError::Refused(why));
    }
    // The real location, not the path as given: what was checked is what
    // goes, even if a parent link is swapped meanwhile.
    match remove_entry(&real) {
        Err(e) if gone(&e) => Ok(()),
        r => Ok(r?),
    }
}

/// Resolve a user-typed path to an absolute, canonical one: `~` and `~/…`
/// are relative to `home`, and so is any other relative path (the SFTP
/// session's cwd was the login home). Symlinks and `..` are resolved.
pub fn realpath(path: &str, home: &Path) -> Result<PathBuf, CoreError> {
    Ok(std::fs::canonicalize(resolve(path, home))?)
}

/// Lexical cleanup of an absolute path: `//`, trailing `/`, `.` and `..`. No
/// symlink resolution (`canonicalize`): the native folder picker doesn't
/// canonicalize either, and rewriting /tmp → /private/tmp behind the user's
/// back would make the same folder spell differently across entry points.
pub fn lexical_abs(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop();
            }
            // windows: discarding Prefix drops the drive letter — revisit before any windows port
            Component::RootDir | Component::Prefix(_) => {}
            Component::Normal(p) => parts.push(p.to_os_string()),
        }
    }
    let mut norm = PathBuf::from(std::path::MAIN_SEPARATOR.to_string());
    for p in &parts {
        norm.push(p);
    }
    norm
}

/// Expand, validate and normalize a folder typed for a workspace on this
/// host (a browser has no native folder picker, so the path arrives typed,
/// with `~` prefilled). This host is where the folder lives, so it decides
/// what `~` means and whether the directory exists:
///  - `~` and `~/...` expand against `home`; `~user` forms are refused
///    rather than stored verbatim;
///  - the result must be absolute: a relative path is refused;
///  - trailing slashes and `.` / `..` components normalize away lexically
///    ([`lexical_abs`]), so one folder has one spelling;
///  - the path must name an existing directory (a symlink to one is fine),
///    so a typo never becomes a permanently broken workspace.
pub fn resolve_dir(raw: &str, home: Option<&Path>) -> Result<String, CoreError> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err(CoreError::Invalid("folder path is empty".to_string()));
    }
    let expanded: PathBuf = if raw == "~" || raw.starts_with("~/") {
        let home = home.ok_or_else(|| {
            CoreError::Invalid("cannot expand '~': no home directory is known for the server user".to_string())
        })?;
        if raw == "~" {
            home.to_path_buf()
        } else {
            home.join(&raw[2..])
        }
    } else if raw.starts_with('~') {
        return Err(CoreError::Invalid(format!("'~user' paths are not supported ({raw}); use an absolute path")));
    } else {
        PathBuf::from(raw)
    };
    if !expanded.is_absolute() {
        return Err(CoreError::Invalid(format!(
            "folder path must be absolute ({raw}); relative paths would depend on the server's \
             working directory"
        )));
    }
    let norm = lexical_abs(&expanded);
    match std::fs::metadata(&norm) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err(CoreError::Invalid(format!("not a directory: {}", norm.display()))),
        Err(e) => return Err(CoreError::Invalid(format!("no such directory: {} ({e})", norm.display()))),
    }
    Ok(norm.to_string_lossy().to_string())
}

/// A client-sent path on this host, lexically: `~` and `~/…` are relative to
/// `home`, and so is any other relative path (and the empty path is `home`
/// itself), as over the SFTP session whose cwd was the login home. Nothing
/// is followed or canonicalized.
pub fn resolve(path: &str, home: &Path) -> PathBuf {
    // `home.join` keeps an absolute path as-is and anchors a relative one.
    if path.is_empty() {
        home.to_path_buf()
    } else {
        home.join(expand_tilde(path, home))
    }
}
