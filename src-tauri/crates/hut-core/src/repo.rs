// repo: the rest of the git capability, the commands behind the git view
// (diffs, history, blame, staging, commits, branches, stashes, remotes) and
// Claude's worktrees, for conch-server to serve on the host that holds the
// repo.
//
// Each is the app's local arm (src-tauri/src/worktrees.rs) with the same
// git invocations, parsers and reply shapes, field names included, so the
// frontend can't tell which one answered. The app's own copies move over to
// these in a later B4.1 slice; until then a fix to one belongs in both.
//
// Every git failure is `CoreError::Git` with git's trimmed stderr, the text
// the app has always shown. What the app computes locally (the status
// service's pushed snapshots, the worktree watcher's events) stays out.

use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::fs::looks_binary;
use crate::git::{run, run_input, Output};
use crate::vcs::{self, Backend};
use crate::CoreError;

/// Whether `path` is a jj workspace on this host: then the writes below run jj (`crate::jj`) instead of git.
fn is_jj(path: &Path) -> bool {
    vcs::detect(path) == Backend::Jj
}

/// `git -C <path> <args>`, its stdout on success, `Git(stderr)` otherwise.
fn git_out(path: &Path, args: &[&str]) -> Result<String, CoreError> {
    let o = run(path, args)?;
    if o.success {
        Ok(o.stdout)
    } else {
        Err(git_error(&o))
    }
}

/// A failed run's error: git's trimmed stderr.
fn git_error(o: &Output) -> CoreError {
    CoreError::Git(o.stderr.trim().to_string())
}

/// Whether `rev` names a commit (`rev-parse --verify --quiet`).
fn rev_exists(path: &Path, rev: &str) -> bool {
    run(path, &["rev-parse", "--verify", "--quiet", rev]).is_ok_and(|o| o.success)
}

/// A user-supplied `what` (a revision, a branch name) that git takes where
/// no `--` can fence it off: empty or option-like is refused, so `-f` can
/// never become `git checkout -f` and discard the work tree's edits.
fn check_arg(what: &str, value: &str) -> Result<(), CoreError> {
    if value.is_empty() || value.starts_with('-') {
        return Err(CoreError::Refused(format!("invalid {what}: {value:?}")));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------

/// How many untracked files get individual line counts; past it,
/// `untracked_capped` says so.
const MAX_UNTRACKED: usize = 64;

/// One file's line churn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileStat {
    pub path: String,
    pub added: u64,
    pub deleted: u64,
}

/// The titlebar's `+N −M` and the git view's per-row badges. snake_case on
/// the wire, as the app has always sent it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DiffStat {
    pub files: Vec<FileStat>,
    pub added: u64,
    pub deleted: u64,
    pub files_changed: usize,
    pub untracked_capped: bool,
    pub untracked_total: usize,
}

/// Per-file and total added/deleted lines for the working tree: one
/// `diff --numstat HEAD` (staged and unstaged together) plus the first
/// [`MAX_UNTRACKED`] untracked files counted by reading them. Lenient: a
/// non-repo or an unborn HEAD is "nothing changed", never an error.
pub fn diff_stat(path: &Path) -> DiffStat {
    let untracked: Vec<String> = run(path, &["ls-files", "--others", "--exclude-standard", "-z"])
        .ok()
        .filter(|o| o.success)
        .map(|o| {
            o.stdout
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect()
        })
        .unwrap_or_default();
    diff_stat_with(path, &untracked)
}

/// [`diff_stat`] for a caller that already has the untracked paths (the
/// status service's snapshot lists them in its status pass), so git isn't
/// asked twice.
pub fn diff_stat_with(path: &Path, untracked: &[String]) -> DiffStat {
    let mut files = Vec::new();
    if let Ok(o) = run(path, &["diff", "--numstat", "HEAD"]) {
        if o.success {
            parse_numstat(&o.stdout, &mut files);
        }
    }
    for rel in untracked.iter().take(MAX_UNTRACKED) {
        files.push(FileStat {
            path: rel.clone(),
            added: untracked_adds(path, rel),
            deleted: 0,
        });
    }
    DiffStat {
        added: files.iter().map(|f| f.added).sum(),
        deleted: files.iter().map(|f| f.deleted).sum(),
        files_changed: files.len(),
        untracked_capped: untracked.len() > MAX_UNTRACKED,
        untracked_total: untracked.len(),
        files,
    }
}

/// Parse `diff --numstat` onto `files`. A binary file's `-` counts are 0:
/// it's still a changed file.
fn parse_numstat(out: &str, files: &mut Vec<FileStat>) {
    for line in out.lines() {
        let mut f = line.splitn(3, '\t');
        let (Some(a), Some(d), Some(p)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        files.push(FileStat {
            path: numstat_path(p),
            added: a.parse().unwrap_or(0),
            deleted: d.parse().unwrap_or(0),
        });
    }
}

/// numstat spells a rename `old => new` or `pre{a => b}post`; the git view
/// keys rows on the new path, so both collapse to it.
fn numstat_path(p: &str) -> String {
    let Some(arrow) = p.find(" => ") else {
        return p.to_string();
    };
    if let (Some(open), Some(close)) = (p.find('{'), p.find('}')) {
        if open < arrow && arrow < close {
            let joined = format!("{}{}{}", &p[..open], &p[arrow + 4..close], &p[close + 1..]);
            return joined.replace("//", "/");
        }
    }
    p[arrow + 4..].to_string()
}

/// Lines an all-additions diff of an untracked file would count, read
/// directly instead of a git run per file. Binary or over 1 MB is 0, like
/// numstat's `-`.
fn untracked_adds(root: &Path, rel: &str) -> u64 {
    let p = root.join(rel);
    let Ok(md) = std::fs::metadata(&p) else {
        return 0;
    };
    if !md.is_file() || md.len() > 1_000_000 {
        return 0;
    }
    let Ok(bytes) = std::fs::read(&p) else {
        return 0;
    };
    if looks_binary(&bytes) || bytes.is_empty() {
        return 0;
    }
    // git counts a final line without its newline too.
    let nl = bytes.iter().filter(|&&b| b == b'\n').count() as u64;
    if bytes.ends_with(b"\n") {
        nl
    } else {
        nl + 1
    }
}

/// One changed file's unified diff: index vs HEAD when `staged`, work tree
/// vs index otherwise. An untracked file has no index side, so it gets an
/// all-additions diff against /dev/null (which exits 1 whenever it prints,
/// so its stdout is taken whatever the status).
pub fn file_diff(path: &Path, file: &str, staged: bool) -> Result<String, CoreError> {
    let text = if staged {
        git_out(path, &["diff", "--cached", "--", file])?
    } else {
        git_out(path, &["diff", "--", file])?
    };
    if !text.is_empty() || staged {
        return Ok(text);
    }
    Ok(run(path, &["diff", "--no-index", "--", "/dev/null", file])?.stdout)
}

/// How many changed files an agent review lists; past it, `capped` says so.
pub const REVIEW_MAX_FILES: usize = 300;

/// A HEAD side larger than this (2 MiB, local history's own limit) isn't
/// shipped: the review names the file and leaves it to the git view.
pub const REVIEW_MAX_BYTES: usize = 2 * 1024 * 1024;

/// One changed file of an agent review. `path` is relative to the directory
/// asked about. `head` is the file at HEAD, sent only when it was asked for
/// (None when it is new there, when it wasn't asked for, or when `skip`
/// says why it isn't sent: "binary" or "large"). `mtime` / `btime` are the
/// work tree file's modification and birth times in Unix milliseconds (None
/// when it is gone or the filesystem keeps no such time): the review's
/// evidence of who touched a file its local history knows nothing about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReviewFile {
    pub path: String,
    /// "modified", "added", "deleted" or "untracked".
    pub status: &'static str,
    pub head: Option<String>,
    pub skip: Option<&'static str>,
    pub mtime: Option<u64>,
    pub btime: Option<u64>,
}

/// The work tree's changes against HEAD under one directory: what an agent
/// review (#3) diffs against when the file's local history has no version
/// from before the agent touched it. `head_oid` names the commit any HEAD
/// texts come from, so the review can cache them across its live re-reads.
/// `vcs` is "jj" in a jj workspace (`vcs::detect`), which has no index to
/// stage into; its detached HEAD's `branch` is `@-`'s bookmarks or change id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReviewBase {
    pub files: Vec<ReviewFile>,
    pub capped: bool,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub vcs: &'static str,
    /// What may be written there (`vcs::Access`).
    pub access: &'static str,
}

/// [`ReviewBase`] for `path`: staged and unstaged changes against HEAD
/// (`--relative`, so a subdirectory's review stays inside it; renames as a
/// delete and an add, which is what the work tree holds) plus untracked
/// files. An unborn HEAD has nothing to compare against: everything in the
/// index is added.
///
/// With `heads` None this is the listing alone (paths, statuses, times):
/// cheap enough for every live re-read. With `heads` it is only the listed
/// files named there, each with its HEAD text: the review asks for just the
/// files its local history can't supply a base for, so a remote review is
/// one round trip, or two when some file needs HEAD's side.
pub fn review_base(path: &Path, heads: Option<&[String]>) -> Result<ReviewBase, CoreError> {
    let head = rev_exists(path, "HEAD");
    let listed = if head {
        git_out(
            path,
            &[
                "diff",
                "--name-status",
                "--no-renames",
                "--relative",
                "-z",
                "HEAD",
            ],
        )?
    } else {
        git_out(
            path,
            &[
                "diff",
                "--cached",
                "--name-status",
                "--no-renames",
                "--relative",
                "-z",
            ],
        )?
    };
    let mut changed: Vec<(String, &'static str)> = Vec::new();
    let mut fields = listed.split('\0').filter(|s| !s.is_empty());
    while let (Some(letter), Some(file)) = (fields.next(), fields.next()) {
        let status = match letter.chars().next() {
            Some('A') => "added",
            Some('D') => "deleted",
            _ => "modified",
        };
        changed.push((file.to_string(), status));
    }
    let untracked = git_out(path, &["ls-files", "--others", "--exclude-standard", "-z"])?;
    changed.extend(
        untracked
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|f| (f.to_string(), "untracked")),
    );
    let capped = changed.len() > REVIEW_MAX_FILES;
    changed.truncate(REVIEW_MAX_FILES);
    if let Some(want) = heads {
        let want: std::collections::HashSet<&str> = want.iter().map(String::as_str).collect();
        changed.retain(|(f, _)| want.contains(f.as_str()));
    }

    let files = changed
        .into_iter()
        .map(|(file, status)| {
            let (text, skip) = if heads.is_some() && head && matches!(status, "modified" | "deleted") {
                review_head(path, &file)
            } else {
                (None, None)
            };
            let (mtime, btime) = file_times(&path.join(&file));
            ReviewFile {
                path: file,
                status,
                head: text,
                skip,
                mtime,
                btime,
            }
        })
        .collect();
    let backend = crate::vcs::detect(path);
    let branch = git_out(path, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .map(|b| b.trim().to_string())
        .and_then(|b| match backend {
            crate::vcs::Backend::Jj if b == "HEAD" => crate::vcs::detached_label(path).or(Some(b)),
            _ => Some(b),
        });
    let head_oid = if head {
        git_out(path, &["rev-parse", "HEAD"])
            .ok()
            .map(|o| o.trim().to_string())
    } else {
        None
    };
    Ok(ReviewBase {
        files,
        capped,
        branch,
        head_oid,
        vcs: backend.name(),
        access: vcs::access(path).name(),
    })
}

/// A work tree file's (mtime, birth time) in Unix milliseconds, without
/// following a symlink; None for whichever the file or filesystem lacks.
fn file_times(p: &Path) -> (Option<u64>, Option<u64>) {
    let Ok(md) = std::fs::symlink_metadata(p) else {
        return (None, None);
    };
    let ms = |t: std::io::Result<std::time::SystemTime>| {
        t.ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
    };
    (ms(md.modified()), ms(md.created()))
}

/// One file's HEAD text, or why it isn't sent. `./` makes the path relative
/// to `path` (git's own `HEAD:<path>` is relative to the repo's top).
fn review_head(path: &Path, file: &str) -> (Option<String>, Option<&'static str>) {
    let Ok(o) = run(path, &["show", &format!("HEAD:./{file}")]) else {
        return (None, None);
    };
    if !o.success {
        return (None, None);
    }
    if o.stdout.len() > REVIEW_MAX_BYTES {
        (None, Some("large"))
    } else if looks_binary(o.stdout.as_bytes()) {
        (None, Some("binary"))
    } else {
        (Some(o.stdout), None)
    }
}

/// `diff -U0` of one file, work tree vs index, for the editor's gutter
/// marks: no context lines, and no pager, color or external diff tool
/// whatever the user's config says. An untracked file yields "".
pub fn gutter_diff(path: &Path, file: &str) -> Result<String, CoreError> {
    git_out(
        path,
        &["diff", "--no-color", "--no-ext-diff", "-U0", "--", file],
    )
}

// ---------------------------------------------------------------------------
// History and blame
// ---------------------------------------------------------------------------

/// The per-commit fields, NUL-separated: hash, short hash, author, email,
/// author time, subject, decorations.
const LOG_FIELDS: &str = "%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x00%D";

/// One history entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub email: String,
    /// Author time, unix seconds.
    pub date: i64,
    pub subject: String,
    /// Decorations ("HEAD -> main", "origin/main", "tag: v1"), verbatim.
    pub refs: Vec<String>,
}

/// The seven [`LOG_FIELDS`] values as a [`Commit`].
fn commit_from(f: &[&str]) -> Commit {
    Commit {
        hash: f[0].to_string(),
        short_hash: f[1].to_string(),
        author: f[2].to_string(),
        email: f[3].to_string(),
        date: f[4].trim().parse().unwrap_or(0),
        subject: f[5].to_string(),
        refs: f[6]
            .split(", ")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
    }
}

/// Commit history, newest first: `limit` (default 50) from `skip` (default
/// 0), or one file's with `--follow` so a rename doesn't end the trail. An
/// unborn HEAD is empty history. `rev` is what to walk instead of HEAD — a
/// range like `HEAD..@{u}`, the commits a pull would bring in (the commit
/// guard's list, ui/src/pullGuard.js); one that could parse as an option is
/// refused.
pub fn log(
    path: &Path,
    limit: Option<u32>,
    skip: Option<u32>,
    file: Option<&str>,
    rev: Option<&str>,
) -> Result<Vec<Commit>, CoreError> {
    // \x01 separates records: a subject can hold anything but NUL and SOH.
    let fmt = format!("--format={LOG_FIELDS}%x01");
    let n = format!("-n{}", limit.unwrap_or(50));
    let sk = format!("--skip={}", skip.unwrap_or(0));
    let mut args = vec!["log", &n, &sk, &fmt];
    if let Some(r) = rev {
        if r.is_empty() || r.starts_with('-') {
            return Err(CoreError::Refused(format!("invalid revision: {r:?}")));
        }
        args.push(r);
    }
    if let Some(f) = file {
        args.extend(["--follow", "--", f]);
    }
    let o = run(path, &args)?;
    if !o.success {
        if o.stderr.contains("does not have any commits") {
            return Ok(Vec::new());
        }
        return Err(git_error(&o));
    }
    Ok(o.stdout
        .split('\u{1}')
        // git prints a newline after each record's expansion.
        .map(|r| r.trim_start_matches(['\n', '\r']))
        .filter(|r| !r.is_empty())
        .filter_map(|rec| {
            let f: Vec<&str> = rec.splitn(7, '\0').collect();
            (f.len() == 7).then(|| commit_from(&f))
        })
        .collect())
}

/// One commit in full.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Shown {
    pub meta: Commit,
    /// The message body, "" for a subject-only commit.
    pub body: String,
    /// The commit's unified diff, or only `file`'s hunks.
    pub diff: String,
}

/// A commit's meta, body and diff (only `file`'s part when given).
pub fn show(path: &Path, hash: &str, file: Option<&str>) -> Result<Shown, CoreError> {
    check_arg("revision", hash)?;
    let fmt = format!("--format={LOG_FIELDS}%x00%b");
    let out = git_out(path, &["show", "--no-patch", &fmt, hash])?;
    // splitn(8) keeps every byte after the seventh NUL in the body.
    let f: Vec<&str> = out.splitn(8, '\0').collect();
    if f.len() != 8 {
        return Err(CoreError::Git("unparseable git show output".into()));
    }
    let mut args = vec!["show", "--format=", "--patch", hash];
    if let Some(file) = file {
        args.extend(["--", file]);
    }
    let diff = git_out(path, &args)?;
    Ok(Shown {
        meta: commit_from(&f[..7]),
        body: f[7].trim().to_string(),
        diff,
    })
}

/// Who last touched one line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blame {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    /// Author time, unix seconds.
    pub date: i64,
    pub subject: String,
    /// The line isn't committed yet (git's all-zero hash).
    pub is_uncommitted: bool,
}

/// `blame --porcelain` of 1-based `line` of `file`.
pub fn blame_line(path: &Path, file: &str, line: u32) -> Result<Blame, CoreError> {
    let range = format!("{line},{line}");
    let out = git_out(path, &["blame", "--porcelain", "-L", &range, "--", file])?;
    parse_blame(&out).ok_or_else(|| CoreError::Git("unparseable blame output".into()))
}

/// One porcelain blame block: the header's first token is the hash, then
/// `author`/`author-time`/`summary` fields up to the tab-led content line.
fn parse_blame(out: &str) -> Option<Blame> {
    let mut lines = out.lines();
    let hash = lines.next()?.split(' ').next()?.to_string();
    if hash.is_empty() || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let (mut author, mut date, mut subject) = (String::new(), 0, String::new());
    for l in lines {
        if let Some(v) = l.strip_prefix("author ") {
            author = v.to_string();
        } else if let Some(v) = l.strip_prefix("author-time ") {
            date = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = l.strip_prefix("summary ") {
            subject = v.to_string();
        } else if l.starts_with('\t') {
            break;
        }
    }
    Some(Blame {
        short_hash: hash.get(..7).unwrap_or(&hash).to_string(),
        is_uncommitted: hash.bytes().all(|b| b == b'0'),
        hash,
        author,
        date,
        subject,
    })
}

// ---------------------------------------------------------------------------
// Staging and committing
// ---------------------------------------------------------------------------

/// Stage one path (a file, or an untracked directory).
pub fn stage(path: &Path, file: &str) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    git_out(path, &["add", "--", file]).map(drop)
}

/// Unstage one path. Only an unborn HEAD falls back to dropping the path
/// from the index: with commits, `rm --cached` would untrack the file.
pub fn unstage(path: &Path, file: &str) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    match git_out(path, &["restore", "--staged", "--", file]) {
        Ok(_) => Ok(()),
        Err(e) if rev_exists(path, "HEAD") => Err(e),
        Err(_) => git_out(path, &["rm", "-r", "--cached", "-q", "--", file]).map(drop),
    }
}

/// Throw away a tracked path's unstaged changes. (Untracked files are
/// discarded through the fs cap instead.) In jj, `jj restore`.
pub fn discard(path: &Path, file: &str) -> Result<(), CoreError> {
    if is_jj(path) {
        return crate::jj::discard(path, file);
    }
    vcs::git_writable(path)?;
    git_out(path, &["restore", "--", file]).map(drop)
}

/// Apply `patch` (one hunk with its file headers) to the index only,
/// reversed to unstage it.
fn apply_to_index(path: &Path, patch: &str, reverse: bool) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    // git apply wants a final newline; hunks cut from a diff view may lack it.
    let patch = if patch.ends_with('\n') {
        patch.to_string()
    } else {
        format!("{patch}\n")
    };
    let mut args = vec!["apply", "--cached"];
    if reverse {
        args.push("-R");
    }
    args.extend(["--unidiff-zero", "-"]);
    let o = run_input(path, &args, patch.as_bytes())?;
    if o.success {
        Ok(())
    } else if o.stderr.trim().is_empty() {
        Err(CoreError::Git("git apply failed".into()))
    } else {
        Err(git_error(&o))
    }
}

/// Stage one hunk.
pub fn stage_hunk(path: &Path, patch: &str) -> Result<(), CoreError> {
    apply_to_index(path, patch, false)
}

/// Unstage one hunk; the work tree is untouched.
pub fn unstage_hunk(path: &Path, patch: &str) -> Result<(), CoreError> {
    apply_to_index(path, patch, true)
}

/// Commit the index; returns git's summary. `amend` rewrites HEAD, but
/// never a HEAD some remote-tracking branch already contains. A failure
/// carries stdout and stderr both: hooks report on either.
///
/// In jj there's no index: `jj commit` (only `paths`, when given) or, to
/// amend, `jj squash` (`crate::jj::commit`); jj itself refuses to rewrite
/// an immutable commit. git ignores `paths`.
pub fn commit(path: &Path, message: &str, amend: bool, paths: &[String]) -> Result<String, CoreError> {
    if is_jj(path) {
        return crate::jj::commit(path, message, amend, paths);
    }
    vcs::git_writable(path)?;
    if amend {
        let published = run(path, &["branch", "--remotes", "--contains", "HEAD"])
            .is_ok_and(|o| o.success && !o.stdout.trim().is_empty());
        if published {
            return Err(CoreError::Refused(
                "HEAD is already pushed; amend would rewrite published history".into(),
            ));
        }
    }
    let args: &[&str] = if amend {
        &["commit", "--amend", "-m", message]
    } else {
        &["commit", "-m", message]
    };
    let o = run(path, args)?;
    if o.success {
        return Ok(o.stdout.trim().to_string());
    }
    let msg = [o.stdout.trim(), o.stderr.trim()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    Err(CoreError::Git(if msg.is_empty() {
        "git commit failed".into()
    } else {
        msg
    }))
}

/// `revert --no-edit <hash>`.
pub fn revert(path: &Path, hash: &str) -> Result<(), CoreError> {
    check_arg("revision", hash)?;
    if is_jj(path) {
        return crate::jj::revert(path, hash);
    }
    vcs::git_writable(path)?;
    git_out(path, &["revert", "--no-edit", hash]).map(drop)
}

/// `reset --soft|--mixed <hash>`. `--hard` is not offered: nothing in the
/// app destroys work-tree edits without a way back.
pub fn reset(path: &Path, hash: &str, mode: &str) -> Result<(), CoreError> {
    check_arg("revision", hash)?;
    if is_jj(path) {
        return Err(CoreError::Refused("a jj workspace has no reset; use Undo".into()));
    }
    vcs::git_writable(path)?;
    let flag = match mode {
        "soft" => "--soft",
        "mixed" => "--mixed",
        _ => {
            return Err(CoreError::Refused(format!(
                "reset mode must be \"soft\" or \"mixed\", got {mode:?}"
            )))
        }
    };
    git_out(path, &["reset", flag, hash]).map(drop)
}

/// Undo the workspace's last jj operation (`jj undo`): jj's answer to
/// reset. Only in a jj workspace; returns jj's line about what it undid.
pub fn undo(path: &Path) -> Result<String, CoreError> {
    if !is_jj(path) {
        return Err(CoreError::Refused("undo is for jj workspaces; this repo is git".into()));
    }
    crate::jj::undo(path)
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

/// One `for-each-ref` line per ref, NUL between fields: refname, short
/// name, HEAD marker, upstream, upstream track.
const BRANCH_FMT: &str =
    "%(refname)%00%(refname:short)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)";

/// A local branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LocalBranch {
    pub name: String,
    pub current: bool,
    pub upstream: Option<String>,
    /// None without an upstream (or with one that's gone); 0 when in sync.
    pub ahead: Option<i64>,
    pub behind: Option<i64>,
}

/// The branch selector's list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Branches {
    pub local: Vec<LocalBranch>,
    /// Remote-tracking names ("origin/main"), symrefs left out.
    pub remote: Vec<String>,
}

/// Local and remote-tracking branches, from one `for-each-ref`.
pub fn branches(path: &Path) -> Result<Branches, CoreError> {
    let fmt = format!("--format={BRANCH_FMT}");
    let out = git_out(path, &["for-each-ref", &fmt, "refs/heads", "refs/remotes"])?;
    let mut b = Branches {
        local: Vec::new(),
        remote: Vec::new(),
    };
    for line in out.lines() {
        let f: Vec<&str> = line.splitn(5, '\0').collect();
        let [refname, short, head, upstream, track] = f[..] else {
            continue;
        };
        if refname.starts_with("refs/heads/") {
            let (ahead, behind) = if upstream.is_empty() {
                (None, None)
            } else {
                parse_track(track)
            };
            b.local.push(LocalBranch {
                name: short.to_string(),
                current: head == "*",
                upstream: (!upstream.is_empty()).then(|| upstream.to_string()),
                ahead,
                behind,
            });
        } else if refname.starts_with("refs/remotes/") && !refname.ends_with("/HEAD") {
            b.remote.push(short.to_string());
        }
    }
    Ok(b)
}

/// `%(upstream:track)` as (ahead, behind): "" is in sync, `[gone]` unknown.
fn parse_track(track: &str) -> (Option<i64>, Option<i64>) {
    if track.contains("gone") {
        return (None, None);
    }
    let (mut ahead, mut behind) = (0, 0);
    for part in track
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split(',')
    {
        let part = part.trim();
        if let Some(v) = part.strip_prefix("ahead ") {
            ahead = v.parse().unwrap_or(0);
        } else if let Some(v) = part.strip_prefix("behind ") {
            behind = v.parse().unwrap_or(0);
        }
    }
    (Some(ahead), Some(behind))
}

/// Switch to `branch`. A remote-tracking name with no local branch of its
/// short name makes a local tracking branch; anything else is a plain
/// checkout (so an existing local `feat` is never hijacked).
pub fn checkout(path: &Path, branch: &str) -> Result<(), CoreError> {
    check_arg("branch", branch)?;
    if is_jj(path) {
        return crate::jj::checkout(path, branch);
    }
    vcs::git_writable(path)?;
    if !rev_exists(path, &format!("refs/heads/{branch}"))
        && rev_exists(path, &format!("refs/remotes/{branch}"))
    {
        if let Some((_, short)) = branch.split_once('/') {
            if !short.is_empty() && !rev_exists(path, &format!("refs/heads/{short}")) {
                return git_out(path, &["checkout", "-b", short, "--track", branch]).map(drop);
            }
        }
    }
    git_out(path, &["checkout", branch]).map(drop)
}

/// Create a branch off HEAD, switching to it when `checkout`.
pub fn branch_create(path: &Path, name: &str, checkout: bool) -> Result<(), CoreError> {
    // `checkout -b <name>` has no `--` to put before the name.
    check_arg("branch name", name)?;
    if is_jj(path) {
        // A bookmark, on @ (or @- while @ is empty); nothing to switch to.
        return crate::jj::branch_create(path, name);
    }
    vcs::git_writable(path)?;
    let args: &[&str] = if checkout {
        &["checkout", "-b", name]
    } else {
        &["branch", "--", name]
    };
    git_out(path, args).map(drop)
}

/// Delete a local branch: `-d` refuses an unmerged one, `force` is `-D`.
pub fn branch_delete(path: &Path, name: &str, force: bool) -> Result<(), CoreError> {
    if is_jj(path) {
        return crate::jj::branch_delete(path, name);
    }
    vcs::git_writable(path)?;
    git_out(
        path,
        &["branch", if force { "-D" } else { "-d" }, "--", name],
    )
    .map(drop)
}

/// Rename a local branch.
pub fn branch_rename(path: &Path, from: &str, to: &str) -> Result<(), CoreError> {
    if is_jj(path) {
        return crate::jj::branch_rename(path, from, to);
    }
    vcs::git_writable(path)?;
    git_out(path, &["branch", "-m", "--", from, to]).map(drop)
}

// ---------------------------------------------------------------------------
// Stashes
// ---------------------------------------------------------------------------

/// One stash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Stash {
    pub index: u64,
    /// git's subject ("WIP on main: …", "On feat: <msg>").
    pub message: String,
    /// Unix seconds.
    pub date: i64,
}

/// Stashes, newest first.
pub fn stash_list(path: &Path) -> Result<Vec<Stash>, CoreError> {
    let out = git_out(path, &["stash", "list", "--format=%gd%x00%at%x00%s%x01"])?;
    Ok(out
        .split('\u{1}')
        .map(|r| r.trim_start_matches(['\n', '\r']))
        .filter(|r| !r.is_empty())
        .filter_map(|rec| {
            let f: Vec<&str> = rec.splitn(3, '\0').collect();
            let [sel, date, message] = f[..] else {
                return None;
            };
            Some(Stash {
                index: sel
                    .strip_prefix("stash@{")?
                    .strip_suffix('}')?
                    .parse()
                    .ok()?,
                message: message.to_string(),
                date: date.trim().parse().unwrap_or(0),
            })
        })
        .collect())
}

/// `stash push [--include-untracked] [-m msg]`; a blank message keeps git's
/// "WIP on <branch>".
pub fn stash_push(
    path: &Path,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    let mut args = vec!["stash", "push"];
    if include_untracked {
        args.push("--include-untracked");
    }
    if let Some(m) = message.map(str::trim).filter(|m| !m.is_empty()) {
        args.extend(["-m", m]);
    }
    git_out(path, &args).map(drop)
}

/// `stash apply|pop stash@{index}`.
pub fn stash_apply(path: &Path, index: u32, pop: bool) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    let sel = format!("stash@{{{index}}}");
    git_out(path, &["stash", if pop { "pop" } else { "apply" }, &sel]).map(drop)
}

/// `stash drop stash@{index}`.
pub fn stash_drop(path: &Path, index: u32) -> Result<(), CoreError> {
    vcs::git_writable(path)?;
    let sel = format!("stash@{{{index}}}");
    git_out(path, &["stash", "drop", &sel]).map(drop)
}

// ---------------------------------------------------------------------------
// Remotes
// ---------------------------------------------------------------------------

/// Fetch from the default remote.
pub fn fetch(path: &Path) -> Result<(), CoreError> {
    if is_jj(path) {
        return crate::jj::fetch(path);
    }
    git_out(path, &["fetch"]).map(drop)
}

/// Pull, fast-forward only (a diverged branch is an error, never a surprise
/// merge); returns git's summary line.
pub fn pull(path: &Path) -> Result<String, CoreError> {
    if is_jj(path) {
        return crate::jj::pull(path);
    }
    vcs::git_writable(path)?;
    git_out(path, &["pull", "--ff-only"]).map(|s| s.trim().to_string())
}

/// Merge the current branch's upstream into it, as far as it was last
/// fetched, keeping what is staged staged: the commit guard's "Merge &
/// commit" on a branch that has diverged from its upstream
/// (ui/src/pullGuard.js), whose commit comes straight after. Returns git's
/// summary.
///
/// git refuses a merge while the index differs from HEAD at all ("Your local
/// changes … would be overwritten by merge", even for a file the merge never
/// touches), and `--autostash` hands the changes back unstaged, which would
/// leave the commit that follows with nothing in it. So the staged changes
/// leave as a binary patch, the index goes back to HEAD (the work tree keeps
/// every change, so a merge that would touch one of those files still
/// refuses, now with the right file named), the merge runs, and the patch
/// goes back onto the index — which at every path it names is the old HEAD's
/// content, since the merge didn't touch those paths. A merge that stops on
/// conflicts is aborted: a failed guard merge leaves the repo as it found
/// it, with git's words to show.
pub fn merge_upstream(path: &Path) -> Result<String, CoreError> {
    if is_jj(path) {
        return Err(CoreError::Refused("a jj workspace doesn't merge its upstream; Pull rebases onto it".into()));
    }
    vcs::git_writable(path)?;
    // No upstream (or an unborn branch): say so before anything moves.
    let up = run(path, &["rev-parse", "--verify", "--quiet", "@{u}"])?;
    if !up.success {
        return Err(CoreError::Refused("this branch has no upstream to merge".into()));
    }
    let staged = git_out(path, &["diff", "--cached", "--binary"])?;
    if !staged.is_empty() {
        git_out(path, &["reset", "-q"])?;
    }
    let merged = run(path, &["merge", "--no-edit", "@{u}"]).and_then(|o| {
        if o.success {
            return Ok(o.stdout.trim().to_string());
        }
        // Conflicts leave MERGE_HEAD behind; anything else (a refusal) left
        // nothing to undo.
        let mid = run(path, &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]).is_ok_and(|m| m.success);
        if mid {
            let _ = run(path, &["merge", "--abort"]);
        }
        let msg = [o.stdout.trim(), o.stderr.trim()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        Err(CoreError::Git(match (msg.is_empty(), mid) {
            (true, _) => "git merge failed".into(),
            (false, true) => format!("{msg}\nThe merge was aborted; nothing changed."),
            (false, false) => msg,
        }))
    });
    if !staged.is_empty() {
        let o = run_input(path, &["apply", "--cached", "--binary", "-"], staged.as_bytes())?;
        if !o.success {
            // The changes themselves are safe in the work tree; only which
            // of them were staged is lost.
            let why = o.stderr.trim();
            return Err(CoreError::Git(format!(
                "{}your staged changes couldn't be staged again; they are still in the working tree, unstaged ({why})",
                if merged.is_ok() { "The merge went in, but " } else { "" }
            )));
        }
    }
    merged
}

/// How a push landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Pushed {
    /// The current branch was pushed: `{ fallback: false }`.
    Direct { fallback: bool },
    /// The branch is protected, so HEAD went to `branch` instead, with the
    /// PR link the remote offered, if any: `{ fallback: true, branch, prUrl }`.
    Fallback {
        fallback: bool,
        branch: String,
        #[serde(rename = "prUrl")]
        pr_url: Option<String>,
    },
}

/// Push the current branch, setting `-u origin <branch>` on a first push.
/// When the remote refuses because the branch is protected, push HEAD to
/// `push/<branch>-<short sha>` instead (named from HEAD, so a retry of the
/// same commit is idempotent), leaving local refs alone.
///
/// In jj, `@-`'s bookmarks go (`crate::jj::push`); `bookmark` names one to
/// create on `@-` first, the answer to `crate::jj::NEEDS_BOOKMARK`. git
/// ignores it.
pub fn push(path: &Path, bookmark: Option<&str>) -> Result<Pushed, CoreError> {
    if is_jj(path) {
        return crate::jj::push(path, bookmark);
    }
    vcs::git_writable(path)?;
    let direct = git_out(path, &["push"]).map(drop).or_else(|first| {
        if !first.to_string().contains("no upstream") {
            return Err(first);
        }
        let branch = git_out(path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
        git_out(path, &["push", "-u", "origin", branch.trim()]).map(drop)
    });
    let err = match direct {
        Ok(()) => return Ok(Pushed::Direct { fallback: false }),
        Err(e) => e.to_string(),
    };
    if !looks_protected(&err) {
        return Err(CoreError::Git(err));
    }
    let branch = git_out(path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
    let short = git_out(path, &["rev-parse", "--short", "HEAD"])?;
    let fallback = format!("push/{}-{}", branch.trim(), short.trim());
    let o = run(
        path,
        &["push", "origin", &format!("HEAD:refs/heads/{fallback}")],
    )?;
    if !o.success {
        return Err(CoreError::Git(format!(
            "{err}\nfallback push to {fallback} also failed: {}",
            o.stderr.trim()
        )));
    }
    let pr_url = o
        .stderr
        .lines()
        .filter(|l| l.trim_start().starts_with("remote:"))
        .find_map(|l| l.find("https://").map(|i| l[i..].trim().to_string()));
    Ok(Pushed::Fallback {
        fallback: true,
        branch: fallback,
        pr_url,
    })
}

/// Does a push failure read as "the branch is protected"? Forges word it
/// differently; a plain non-fast-forward says "[rejected]", not "[remote
/// rejected]", so it stays a real error.
fn looks_protected(err: &str) -> bool {
    let lower = err.to_lowercase();
    lower.contains("protected")
        || lower.contains("gh006")
        || lower.contains("pre-receive hook declined")
        || lower.contains("[remote rejected]")
        || (lower.contains("refusing to update") && lower.contains("refs/heads"))
}

// ---------------------------------------------------------------------------
// Submodules and LFS
// ---------------------------------------------------------------------------

/// One submodule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Submodule {
    pub path: String,
    /// Checked out at another commit than the index records, or conflicted.
    pub dirty: bool,
    pub initialized: bool,
}

/// Submodule states; [] without running git when there's no `.gitmodules`.
pub fn submodule_status(path: &Path) -> Result<Vec<Submodule>, CoreError> {
    if !path.join(".gitmodules").is_file() {
        return Ok(Vec::new());
    }
    let out = git_out(path, &["submodule", "status", "--recursive"])?;
    Ok(out.lines().filter_map(parse_submodule_line).collect())
}

/// `<prefix><sha> <path>[ (describe)]`: prefix ' ' clean, '+' moved, '-'
/// uninitialized, 'U' conflicted.
fn parse_submodule_line(line: &str) -> Option<Submodule> {
    let prefix = *line.as_bytes().first()?;
    if !matches!(prefix, b' ' | b'+' | b'-' | b'U') {
        return None;
    }
    let (sha, mut sub) = line.get(1..)?.split_once(' ')?;
    if sha.is_empty() || sub.is_empty() {
        return None;
    }
    if sub.ends_with(')') {
        if let Some(i) = sub.rfind(" (") {
            sub = &sub[..i];
        }
    }
    Some(Submodule {
        path: sub.to_string(),
        dirty: matches!(prefix, b'+' | b'U'),
        initialized: prefix != b'-',
    })
}

/// Whether `file` (under `path`) is a Git LFS pointer, from its first 200
/// bytes. Missing or unreadable is false: the caller is deciding whether to
/// warn.
pub fn is_lfs_pointer(path: &Path, file: &str) -> bool {
    use std::io::Read;
    let Ok(f) = std::fs::File::open(path.join(file)) else {
        return false;
    };
    let mut head = Vec::with_capacity(200);
    if f.take(200).read_to_end(&mut head).is_err() {
        return false;
    }
    String::from_utf8_lossy(&head).contains("version https://git-lfs.github.com/spec")
}

// ---------------------------------------------------------------------------
// Worktrees
// ---------------------------------------------------------------------------

/// Where the worktrees the app follows live, relative to the repo root:
/// `.worktrees/` (the convention a repo opts into with its own Claude Code
/// WorktreeCreate hook) and `.claude/worktrees/` (Claude Code's default).
pub const WORKTREE_DIRS: [&str; 2] = [".worktrees", ".claude/worktrees"];

/// Whether `path` is a worktree under one of the [`WORKTREE_DIRS`].
pub fn is_followed_worktree(path: &str) -> bool {
    WORKTREE_DIRS.iter().any(|d| path.contains(&format!("/{d}/")))
}

/// Where a new worktree goes: `<repo>/.worktrees` once the repo uses it,
/// else Claude Code's default `<repo>/.claude/worktrees`.
pub fn new_worktree_root(repo: &Path) -> PathBuf {
    match repo.join(WORKTREE_DIRS[0]) {
        p if p.is_dir() => p,
        _ => repo.join(WORKTREE_DIRS[1]),
    }
}

/// What a non-recursive watch on `repo`'s worktrees should sit on now: for
/// each of the [`WORKTREE_DIRS`], the deepest existing dir on the way to it
/// (`.claude/worktrees`, else `.claude`, else the repo root), deduplicated.
/// Empty only if the repo itself is gone.
pub fn worktree_watch_paths(repo: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for dir in WORKTREE_DIRS {
        let found = Path::new(dir)
            .ancestors()
            .map(|a| if a.as_os_str().is_empty() { repo.to_path_buf() } else { repo.join(a) })
            .find(|p| p.exists());
        if let Some(p) = found {
            if !out.contains(&p) {
                out.push(p);
            }
        }
    }
    out
}

/// Whether a watch event on [`worktree_watch_paths`] can change the
/// worktree list: a change inside one of the [`WORKTREE_DIRS`], or one of
/// the dirs on the way to them appearing or going. Everything else a
/// fallback watch on `.claude` or the repo root sees (file saves, .git
/// churn) is noise.
pub fn worktree_event_matters(repo: &Path, path: &Path) -> bool {
    WORKTREE_DIRS.iter().any(|d| path.parent() == Some(&repo.join(d)))
        || matches!(
            path.file_name().and_then(|n| n.to_str()),
            Some(".worktrees" | ".claude" | "worktrees")
        )
}

/// A worktree Claude (or `create_worktree`) made under one of the
/// [`WORKTREE_DIRS`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Worktree {
    pub name: String,
    pub path: String,
    /// None for a detached worktree, and when git couldn't list them.
    pub branch: Option<String>,
}

/// The worktrees under the [`WORKTREE_DIRS`], from `git worktree list`; when
/// git can't say (the anchor isn't a repo yet), those directories'
/// subdirectories.
pub fn list_worktrees(repo: &Path) -> Vec<Worktree> {
    let Some(listed) = run(repo, &["worktree", "list", "--porcelain"])
        .ok()
        .filter(|o| o.success)
    else {
        return scan_worktrees(repo);
    };
    parse_worktree_list(&listed.stdout)
        .into_iter()
        .filter(|(p, _)| is_followed_worktree(p))
        .map(|(p, branch)| Worktree {
            name: p.rsplit('/').next().unwrap_or(&p).to_string(),
            path: p,
            branch,
        })
        .collect()
}

/// The subdirectories of each of `<repo>`'s [`WORKTREE_DIRS`].
pub fn scan_worktrees(repo: &Path) -> Vec<Worktree> {
    WORKTREE_DIRS
        .iter()
        .filter_map(|d| std::fs::read_dir(repo.join(d)).ok())
        .flat_map(|rd| rd.flatten())
        .filter(|e| e.path().is_dir())
        .map(|e| Worktree {
            name: e.file_name().to_string_lossy().into_owned(),
            path: e.path().to_string_lossy().into_owned(),
            branch: None,
        })
        .collect()
}

/// `git worktree list --porcelain` as (path, branch) pairs.
pub(crate) fn parse_worktree_list(out: &str) -> Vec<(String, Option<String>)> {
    let mut res = Vec::new();
    let (mut path, mut branch) = (None, None);
    for line in out.lines().chain(std::iter::once("")) {
        if line.is_empty() {
            if let Some(p) = path.take() {
                res.push((p, branch.take()));
            }
            branch = None;
        } else if let Some(p) = line.strip_prefix("worktree ") {
            path = Some(p.to_string());
        } else if let Some(b) = line.strip_prefix("branch ") {
            branch = Some(b.strip_prefix("refs/heads/").unwrap_or(b).to_string());
        }
    }
    res
}

/// A worktree just made.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CreatedWorktree {
    pub path: String,
    pub name: String,
    pub branch: String,
}

/// Make a worktree for a background agent at
/// `<new_worktree_root>/<slug>` on a new `hut/<slug>` branch off HEAD,
/// the slug taken from `name` and numbered until both the directory and
/// the branch are free.
///
/// In a jj repo it's a jj workspace instead (`crate::jj::create_workspace`),
/// with no branch.
pub fn create_worktree(repo: &Path, name: &str) -> Result<CreatedWorktree, CoreError> {
    if is_jj(repo) {
        return crate::jj::create_workspace(repo, name);
    }
    vcs::not_missing_jj(repo)?;
    let base = match slugify(name) {
        s if s.is_empty() => "task".to_string(),
        s => s,
    };
    let root = new_worktree_root(repo);
    std::fs::create_dir_all(&root)?;
    let (slug, dir, branch) = (0..100)
        .map(|n| {
            if n == 0 {
                base.clone()
            } else {
                format!("{base}-{n}")
            }
        })
        .map(|slug| (root.join(&slug), format!("hut/{slug}"), slug))
        .find(|(dir, branch, _)| {
            !dir.exists() && !rev_exists(repo, &format!("refs/heads/{branch}"))
        })
        .map(|(dir, branch, slug)| (slug, dir, branch))
        .ok_or_else(|| CoreError::Refused("too many worktrees with this name".into()))?;
    let dir_s = dir.to_string_lossy().into_owned();
    git_out(repo, &["worktree", "add", "-b", &branch, &dir_s, "HEAD"])?;
    Ok(CreatedWorktree {
        path: dir_s,
        name: slug,
        branch,
    })
}

/// Lowercase alphanumeric slug, runs of anything else collapsed to one
/// dash, capped near 40 bytes so a long task prompt still makes a tidy name.
pub(crate) fn slugify(s: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in s.chars() {
        if c.is_alphanumeric() {
            out.push(c.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    out.trim_matches('-').to_string()
}

/// What removing a worktree did to its branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemovedWorktree {
    pub branch: Option<String>,
    /// Only a merged `hut/` branch is deleted; user branches never are.
    pub branch_deleted: bool,
}

/// `worktree remove` (`--force` only when asked), `worktree prune`, then
/// `branch -d` of its branch when that's a merged `hut/` one.
pub fn remove_worktree(
    repo: &Path,
    worktree: &str,
    force: bool,
) -> Result<RemovedWorktree, CoreError> {
    // A jj workspace is forgotten, not `worktree remove`d; a plain git
    // worktree inside a jj repo still goes git's way.
    if Path::new(worktree).join(".jj").is_dir() && is_jj(Path::new(worktree)) {
        return crate::jj::remove_workspace(repo, worktree, force);
    }
    vcs::not_missing_jj(Path::new(worktree))?;
    // The branch is looked up first: once removed, git no longer knows it.
    let branch = run(repo, &["worktree", "list", "--porcelain"])
        .ok()
        .filter(|o| o.success)
        .and_then(|o| {
            parse_worktree_list(&o.stdout)
                .into_iter()
                .find(|(p, _)| p == worktree)
        })
        .and_then(|(_, b)| b);
    let mut args = vec!["worktree", "remove"];
    if force {
        args.push("--force");
    }
    args.extend(["--", worktree]);
    git_out(repo, &args)?;
    let _ = run(repo, &["worktree", "prune"]);
    let branch_deleted = match &branch {
        Some(b) if b.starts_with("hut/") => {
            run(repo, &["branch", "-d", "--", b]).is_ok_and(|o| o.success)
        }
        _ => false,
    };
    Ok(RemovedWorktree {
        branch,
        branch_deleted,
    })
}
