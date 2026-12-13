// vcs: which version control a workspace is under, git or jj (Jujutsu).
//
// A repo adopted to jj is colocated: `.jj/` sits next to `.git/`, and git's
// HEAD is jj's `@-`, detached. Every read (status, gutter, numstat, blame,
// file diffs) stays on git, which is correct in a colocated repo; what jj
// changes is the name of where you are (a detached HEAD reads as the
// bookmarks on `@-`, else its short change id) and which of git's writes make
// sense at all (nothing is staged in jj, and there is no stash).
//
// A workspace uses jj iff `<workspace root>/.jj` is a directory, jj 0.48 or
// newer is on this host's PATH, and the user's `vcsBackend` setting isn't
// "git" ([`Mode`]). Each workspace is checked on its own: a jj workspace
// (`.worktrees/<name>`) has its own `.jj` beside its own `.git` pointer file.
//
// jj snapshots the working copy into `@` on every command, and every
// snapshot is an operation in the op log. A poll runs every few seconds, so
// every jj read here passes `--ignore-working-copy`: a poll must never fill
// the op log.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::git::{drain, Output};
use crate::sync::LockExt;
use crate::CoreError;

/// The oldest jj whose CLI and templates this module speaks.
pub const MIN_JJ: (u32, u32) = (0, 48);

/// How long a jj read may run before it's declared hung: everything here is
/// local (`--ignore-working-copy` skips even the snapshot), so 15 s already
/// means something is wedged.
pub const JJ_TIMEOUT: Duration = Duration::from_secs(15);

/// How long `jj --version` may take.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a failed probe is believed: jj installed while the app runs is
/// picked up on the next probe after this, without a restart.
const PROBE_RETRY: Duration = Duration::from_secs(60);

/// The template behind [`head_label`]: `@-`'s local bookmarks, a tab, its
/// short change id. One line per parent (a merge has several).
pub const LABEL_TEMPLATE: &str = r#"local_bookmarks.map(|b| b.name()).join(" ") ++ "\t" ++ change_id.short(8) ++ "\n""#;

/// Which version control a workspace is under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    Git,
    Jj,
}

impl Backend {
    /// The name the snapshot's `vcs` field carries: "git" or "jj".
    pub fn name(self) -> &'static str {
        match self {
            Backend::Git => "git",
            Backend::Jj => "jj",
        }
    }
}

/// The user's `vcsBackend` setting: `Auto` uses jj wherever `.jj` exists,
/// `Git` never does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Auto,
    Git,
}

impl Mode {
    /// The setting's value: "git" is `Git`, anything else (missing, "auto",
    /// a value from a newer build) is `Auto`.
    pub fn parse(s: &str) -> Mode {
        if s.eq_ignore_ascii_case("git") {
            Mode::Git
        } else {
            Mode::Auto
        }
    }
}

/// This process's mode: 0 Auto, 1 Git. One per host: the app's for local
/// workspaces, each hut-server's for its own.
static MODE: AtomicU8 = AtomicU8::new(0);

/// Set this process's mode (the window sends its `vcsBackend` setting with
/// `git_status_watch`). Returns whether it changed.
pub fn set_mode(mode: Mode) -> bool {
    let v = match mode {
        Mode::Auto => 0,
        Mode::Git => 1,
    };
    MODE.swap(v, Ordering::Relaxed) != v
}

/// This process's mode.
pub fn mode() -> Mode {
    match MODE.load(Ordering::Relaxed) {
        1 => Mode::Git,
        _ => Mode::Auto,
    }
}

// --- detection -----------------------------------------------------------------------

/// The workspace `path` is in: the nearest ancestor (or `path` itself)
/// holding a `.jj` directory or a `.git` (a directory, or a linked
/// worktree's pointer file). None outside any repo.
pub fn workspace_root(path: &Path) -> Option<PathBuf> {
    path.ancestors()
        .find(|d| d.join(".jj").is_dir() || d.join(".git").exists())
        .map(Path::to_path_buf)
}

/// Whether `root` is a jj workspace: `<root>/.jj` is a directory.
pub fn has_jj_dir(root: &Path) -> bool {
    root.join(".jj").is_dir()
}

/// [`detect`] with the mode and the probe given: jj iff `mode` allows it,
/// jj is usable, and `path`'s workspace root holds a `.jj` directory.
pub fn detect_with(path: &Path, mode: Mode, jj_usable: bool) -> Backend {
    if mode == Mode::Git || !jj_usable {
        return Backend::Git;
    }
    match workspace_root(path) {
        Some(root) if has_jj_dir(&root) => Backend::Jj,
        _ => Backend::Git,
    }
}

/// Which version control `path`'s workspace is under, on this host and in
/// this process's mode. The `.jj` check comes first, so a plain git repo
/// never pays for the jj probe.
pub fn detect(path: &Path) -> Backend {
    if mode() == Mode::Git {
        return Backend::Git;
    }
    match workspace_root(path) {
        Some(root) if has_jj_dir(&root) && jj_available() => Backend::Jj,
        _ => Backend::Git,
    }
}

// --- the probe -----------------------------------------------------------------------

/// `jj --version`'s output → (major, minor, patch): "jj 0.48.0", with or
/// without a build suffix ("jj 0.49.0-1a2b3c", "jj 0.50.0+dev"). A missing
/// patch reads as 0. None for anything else.
pub fn parse_version(out: &str) -> Option<Version> {
    let line = out.lines().next()?.trim();
    let v = line.strip_prefix("jj ")?.trim();
    let core: String = v.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
    let mut parts = core.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

/// Whether a version is one this module speaks ([`MIN_JJ`] or newer).
pub fn version_ok(v: Version) -> bool {
    (v.0, v.1) >= MIN_JJ
}

/// A jj version: (major, minor, patch).
pub type Version = (u32, u32, u32);

/// The probe's last answer and when it was taken.
static PROBE: Mutex<Option<(Instant, Option<Version>)>> = Mutex::new(None);

/// This host's jj version, from `jj --version` on PATH (the login shell's
/// PATH, as git's helpers get: a GUI app's own is bare). A found version is
/// kept for the process's life; a miss is re-probed after [`PROBE_RETRY`].
pub fn jj_version() -> Option<Version> {
    if let Some((at, v)) = *PROBE.lock_unpoisoned() {
        if v.is_some() || at.elapsed() < PROBE_RETRY {
            return v;
        }
    }
    let v = spawn(None, &["--version"], PROBE_TIMEOUT)
        .ok()
        .filter(|o| o.success)
        .and_then(|o| parse_version(&o.stdout));
    *PROBE.lock_unpoisoned() = Some((Instant::now(), v));
    v
}

/// Whether jj is installed on this host and new enough.
pub fn jj_available() -> bool {
    jj_version().is_some_and(version_ok)
}

/// [`jj_available`] as the last probe found it, without probing: false
/// before the first probe has answered. For a caller that must not wait on
/// the login shell or on jj (a daemon's `Hello`, answered on its main loop).
pub fn jj_probed() -> bool {
    PROBE.lock_unpoisoned().is_some_and(|(_, v)| v.is_some_and(version_ok))
}

/// Probe now, in the background, so [`jj_probed`] has an answer by the time
/// a client asks.
pub fn warm() {
    std::thread::spawn(jj_version);
}

// --- the runner ----------------------------------------------------------------------

/// Run `jj --no-pager --color=never <args>` in `path` under [`JJ_TIMEOUT`],
/// stdin closed. A non-zero exit is an `Output`, not an error; failing to
/// spawn, or running past the deadline, is `Process`. Anything called from a
/// watcher or a poll must pass `--ignore-working-copy` among `args`.
pub fn run(path: &Path, args: &[&str]) -> Result<Output, CoreError> {
    spawn(Some(path), args, JJ_TIMEOUT)
}

/// The body of [`run`] and the probe: `jj` in `dir` (or here), killed once
/// `limit` has passed. Pipes drain off-thread so a chatty command can't
/// deadlock against a full pipe buffer.
fn spawn(dir: Option<&Path>, args: &[&str], limit: Duration) -> Result<Output, CoreError> {
    let mut cmd = Command::new("jj");
    if let Some(p) = crate::toolpath::own_path() {
        cmd.env("PATH", p);
    }
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    let mut child = cmd
        .args(["--no-pager", "--color=never"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Process(format!("jj: {e}")))?;
    let out_h = drain(child.stdout.take());
    let err_h = drain(child.stderr.take());
    let deadline = Instant::now() + limit;
    let status = loop {
        match child.try_wait().map_err(|e| CoreError::Process(e.to_string()))? {
            Some(s) => break s,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(CoreError::Process(format!(
                    "jj {} timed out after {}s",
                    args.iter().find(|a| !a.starts_with('-')).unwrap_or(&""),
                    limit.as_secs()
                )));
            }
            None => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    let stdout = out_h.join().unwrap_or_default();
    let stderr = err_h.join().unwrap_or_default();
    Ok(Output {
        stdout: String::from_utf8_lossy(&stdout).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        success: status.success(),
    })
}

// --- where you are -------------------------------------------------------------------

/// The jj repo dir a workspace's `.jj/repo` names: the directory itself in
/// the default workspace, or, in a secondary one, a file holding its path
/// (relative to that `.jj`).
pub fn repo_dir(root: &Path) -> Option<PathBuf> {
    let dot_jj = root.join(".jj");
    let repo = dot_jj.join("repo");
    if repo.is_dir() {
        return Some(repo);
    }
    let named = std::fs::read_to_string(&repo).ok()?;
    let named = Path::new(named.trim());
    let dir = if named.is_absolute() { named.to_path_buf() } else { dot_jj.join(named) };
    dir.is_dir().then_some(dir)
}

/// `.jj/repo/op_heads/heads`: one file per op head, replaced by every jj
/// operation from any workspace, so a watch on it sees a terminal's or an
/// agent's `jj new` without polling jj.
pub fn op_heads_dir(root: &Path) -> Option<PathBuf> {
    let dir = repo_dir(root)?.join("op_heads").join("heads");
    dir.is_dir().then_some(dir)
}

/// The git dir a workspace's `.git` names: the directory, or a linked
/// worktree's `gitdir:` pointer (relative to the workspace).
fn git_dir(root: &Path) -> Option<PathBuf> {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    let s = std::fs::read_to_string(&dot_git).ok()?;
    let p = Path::new(s.trim().strip_prefix("gitdir:")?.trim());
    Some(if p.is_absolute() { p.to_path_buf() } else { root.join(p) })
}

/// What [`head_label`]'s cache is keyed on: the op heads (every jj
/// operation replaces them) and git's HEAD (a git checkout moves it). Equal
/// fingerprints mean `@-` can't have moved.
fn fingerprint(root: &Path) -> String {
    let mut heads: Vec<String> = op_heads_dir(root)
        .and_then(|d| std::fs::read_dir(d).ok())
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    heads.sort();
    let head = git_dir(root).and_then(|d| std::fs::read_to_string(d.join("HEAD")).ok()).unwrap_or_default();
    format!("{}\n{}", heads.join(","), head.trim())
}

/// [`LABEL_TEMPLATE`]'s output → the name a detached HEAD shows: `@-`'s
/// bookmarks (", "-joined), else its short change id. Only the first line
/// counts: a merge's first parent. None for empty output.
pub fn parse_label(out: &str) -> Option<String> {
    let line = out.lines().find(|l| !l.trim().is_empty())?;
    let (bookmarks, change) = line.split_once('\t').unwrap_or(("", line));
    let names: Vec<&str> = bookmarks.split_whitespace().collect();
    if !names.is_empty() {
        return Some(names.join(", "));
    }
    let change = change.trim();
    (!change.is_empty()).then(|| change.to_string())
}

/// A cached label and the fingerprint it was read under.
type Labeled = (String, Option<String>);

/// root → (fingerprint, label): one `jj log` per jj operation or git
/// checkout, not one per poll.
static LABELS: Mutex<Option<HashMap<PathBuf, Labeled>>> = Mutex::new(None);

/// The name of where a jj workspace is, for a detached git HEAD: the
/// bookmarks on `@-`, else `@-`'s short change id. From
/// `jj --ignore-working-copy log -r @-` (no snapshot: this runs from polls),
/// cached until the op heads or git's HEAD change. None when jj fails.
pub fn head_label(root: &Path) -> Option<String> {
    let fp = fingerprint(root);
    if let Some((f, label)) = LABELS.lock_unpoisoned().as_ref().and_then(|m| m.get(root)) {
        if *f == fp {
            return label.clone();
        }
    }
    let label = run(root, &["--ignore-working-copy", "log", "-r", "@-", "--no-graph", "-T", LABEL_TEMPLATE])
        .ok()
        .filter(|o| o.success)
        .and_then(|o| parse_label(&o.stdout));
    LABELS.lock_unpoisoned().get_or_insert_with(HashMap::new).insert(root.to_path_buf(), (fp, label.clone()));
    label
}

/// The branch to show for `path` when git's says it's detached ("HEAD", or
/// none): the jj label in a jj workspace, else None (keep git's answer).
pub fn detached_label(path: &Path) -> Option<String> {
    if detect(path) != Backend::Jj {
        return None;
    }
    head_label(&workspace_root(path)?)
}

/// Scratch dirs and real jj repos for this crate's tests.
#[cfg(test)]
pub(crate) mod fixture {
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    /// A fresh scratch dir under the system temp dir.
    pub fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hut-vcs-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// `jj` with a throwaway identity, in `dir`; panics on failure.
    pub fn jj_in(dir: &Path, args: &[&str]) {
        let o = Command::new("jj")
            .current_dir(dir)
            .args(["--config", "user.name=t", "--config", "user.email=t@example.com"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    /// A colocated jj repo in a fresh scratch dir with one described
    /// change, `@-`, under git's detached HEAD. None (the test skips) where
    /// jj isn't installed.
    pub fn colocated(name: &str) -> Option<PathBuf> {
        if !super::jj_available() {
            eprintln!("jj not installed; skipped");
            return None;
        }
        let d = scratch(name);
        jj_in(&d, &["git", "init", "--colocate"]);
        std::fs::write(d.join("a.txt"), "a\n").unwrap();
        jj_in(&d, &["commit", "-m", "one"]);
        Some(d)
    }
}

#[cfg(test)]
mod tests {
    use super::fixture::{colocated, jj_in, scratch};
    use super::*;

    #[test]
    fn versions_parse_with_and_without_a_suffix() {
        assert_eq!(parse_version("jj 0.48.0\n"), Some((0, 48, 0)));
        assert_eq!(parse_version("jj 0.49.1-1a2b3c4d\n"), Some((0, 49, 1)));
        assert_eq!(parse_version("jj 1.0.0+dev"), Some((1, 0, 0)));
        assert_eq!(parse_version("jj 0.50"), Some((0, 50, 0)));
        assert_eq!(parse_version("git version 2.47.0"), None);
        assert_eq!(parse_version("jj"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn the_minimum_is_0_48() {
        assert!(version_ok((0, 48, 0)));
        assert!(version_ok((0, 49, 0)));
        assert!(version_ok((1, 0, 0)));
        assert!(!version_ok((0, 47, 9)));
    }

    #[test]
    fn modes_parse_and_anything_but_git_is_auto() {
        assert_eq!(Mode::parse("git"), Mode::Git);
        assert_eq!(Mode::parse("GIT"), Mode::Git);
        assert_eq!(Mode::parse("auto"), Mode::Auto);
        assert_eq!(Mode::parse(""), Mode::Auto);
        assert_eq!(Mode::parse("jj"), Mode::Auto);
    }

    #[test]
    fn a_dot_jj_directory_at_the_workspace_root_is_jj() {
        let d = scratch("colocated");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join(".jj")).unwrap();
        std::fs::create_dir_all(d.join("src/deep")).unwrap();
        assert_eq!(workspace_root(&d.join("src/deep")), Some(d.clone()));
        assert_eq!(detect_with(&d, Mode::Auto, true), Backend::Jj);
        assert_eq!(detect_with(&d.join("src/deep"), Mode::Auto, true), Backend::Jj);
        // The setting, or no usable jj, falls back to git.
        assert_eq!(detect_with(&d, Mode::Git, true), Backend::Git);
        assert_eq!(detect_with(&d, Mode::Auto, false), Backend::Git);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn each_workspace_is_checked_on_its_own() {
        let d = scratch("nested");
        // A jj repo holding a plain git worktree (a `.git` pointer file, no
        // `.jj`): the worktree is git, its parent's `.jj` notwithstanding.
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join(".jj")).unwrap();
        let wt = d.join(".worktrees/plain");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: ../../.git/worktrees/plain\n").unwrap();
        assert_eq!(workspace_root(&wt), Some(wt.clone()));
        assert_eq!(detect_with(&wt, Mode::Auto, true), Backend::Git);
        // A `.jj` that is a file is not a workspace.
        let odd = d.join("odd");
        std::fs::create_dir_all(odd.join(".git")).unwrap();
        std::fs::write(odd.join(".jj"), "").unwrap();
        assert_eq!(detect_with(&odd, Mode::Auto, true), Backend::Git);
        // A plain git repo, and no repo at all.
        let git = d.join("git");
        std::fs::create_dir_all(git.join(".git")).unwrap();
        assert_eq!(detect_with(&git, Mode::Auto, true), Backend::Git);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_secondary_workspace_finds_the_repos_op_heads() {
        let d = scratch("workspace");
        let heads = d.join(".jj/repo/op_heads/heads");
        std::fs::create_dir_all(&heads).unwrap();
        assert_eq!(op_heads_dir(&d), Some(heads.clone()));
        // `.worktrees/w/.jj/repo` is a file naming the repo, relative to
        // that `.jj`.
        let ws = d.join(".worktrees/w");
        std::fs::create_dir_all(ws.join(".jj")).unwrap();
        std::fs::write(ws.join(".jj/repo"), "../../../.jj/repo").unwrap();
        let got = op_heads_dir(&ws).unwrap();
        assert_eq!(std::fs::canonicalize(got).unwrap(), std::fs::canonicalize(&heads).unwrap());
        // An absolute path works too; a dangling one is None.
        std::fs::write(ws.join(".jj/repo"), d.join(".jj/repo").to_string_lossy().as_bytes()).unwrap();
        assert_eq!(op_heads_dir(&ws), Some(heads));
        std::fs::write(ws.join(".jj/repo"), "../nowhere").unwrap();
        assert_eq!(op_heads_dir(&ws), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn the_fingerprint_moves_with_op_heads_and_git_head() {
        let d = scratch("fingerprint");
        let heads = d.join(".jj/repo/op_heads/heads");
        std::fs::create_dir_all(&heads).unwrap();
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::write(d.join(".git/HEAD"), "0123abcd\n").unwrap();
        std::fs::write(heads.join("aaaa"), "").unwrap();
        let a = fingerprint(&d);
        assert_eq!(a, fingerprint(&d));
        std::fs::remove_file(heads.join("aaaa")).unwrap();
        std::fs::write(heads.join("bbbb"), "").unwrap();
        let b = fingerprint(&d);
        assert_ne!(a, b);
        std::fs::write(d.join(".git/HEAD"), "4567ef01\n").unwrap();
        assert_ne!(b, fingerprint(&d));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn labels_are_bookmarks_else_the_change_id() {
        assert_eq!(parse_label("main\tuynstnmo\n").as_deref(), Some("main"));
        assert_eq!(parse_label("feature main\tuynstnmo\n").as_deref(), Some("feature, main"));
        assert_eq!(parse_label("\tpzrtoylx\n").as_deref(), Some("pzrtoylx"));
        // A merge's first parent wins.
        assert_eq!(parse_label("\tkkkkkkkk\nmain\tllllllll\n").as_deref(), Some("kkkkkkkk"));
        assert_eq!(parse_label(""), None);
        assert_eq!(parse_label("\t\n"), None);
    }

    #[test]
    fn a_real_colocated_repo_labels_its_detached_head() {
        // Only where jj is installed: CI without it has nothing to run.
        let Some(d) = colocated("real") else { return };
        let id = head_label(&d).expect("a change id");
        assert_eq!(id.len(), 8, "{id}");
        assert!(id.chars().all(|c| ('k'..='z').contains(&c)), "{id}");
        // A bookmark is a jj operation: the op heads move, the cache misses.
        jj_in(&d, &["bookmark", "create", "feat", "-r", "@-"]);
        assert_eq!(head_label(&d).as_deref(), Some("feat"));
        assert_eq!(detect_with(&d, Mode::Auto, true), Backend::Jj);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn backends_name_themselves_for_the_snapshot() {
        assert_eq!(Backend::Git.name(), "git");
        assert_eq!(Backend::Jj.name(), "jj");
    }
}
