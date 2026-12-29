// vcs: which version control a workspace is under, git or jj (Jujutsu).
//
// A repo adopted to jj is colocated: `.jj/` sits next to `.git/`, and git's
// HEAD is jj's `@-`, detached. Every read (status, gutter, numstat, blame,
// file diffs) stays on git, which is correct in a colocated repo; what jj
// changes is the name of where you are (a detached HEAD reads as your branch,
// else the workspace, else main: `head_label`) and which of git's writes make
// sense at all (nothing is staged in jj, and there is no stash).
//
// A workspace uses jj iff `<workspace root>/.jj` is a directory and jj 0.48 or
// newer is on this host's PATH. Each workspace is checked on its own: a jj
// workspace (`.worktrees/<name>`) has its own `.jj` beside its own `.git`
// pointer file. What the app may write there is [`access`]: jj writes in a jj
// workspace, git writes only in a git worktree an adopted repo still has,
// and nothing in a plain git repo.
//
// jj snapshots the working copy into `@` on every command, and every
// snapshot is an operation in the op log. A poll runs every few seconds, so
// every jj read here passes `--ignore-working-copy`: a poll must never fill
// the op log.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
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

/// What [`head_label`] asks jj for: the local bookmarks on each change it
/// matches, space-separated, one line per change.
pub const LABEL_TEMPLATE: &str = r#"local_bookmarks.map(|b| b.name()).join(" ") ++ "\n""#;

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

/// [`detect`] with the probe given: jj iff jj is usable and `path`'s
/// workspace root holds a `.jj` directory.
pub fn detect_with(path: &Path, jj_usable: bool) -> Backend {
    match workspace_root(path) {
        Some(root) if has_jj_dir(&root) && jj_usable => Backend::Jj,
        _ => Backend::Git,
    }
}

/// Which version control `path`'s workspace is under, on this host. The
/// `.jj` check comes first, so a plain git repo never pays for the jj probe.
pub fn detect(path: &Path) -> Backend {
    match workspace_root(path) {
        Some(root) if has_jj_dir(&root) && jj_available() => Backend::Jj,
        _ => Backend::Git,
    }
}

// --- what may be written -----------------------------------------------------------

/// What the app may do to the workspace a path is in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// A jj workspace: every write is jj's.
    Jj,
    /// A `.jj` directory, but no usable jj on this host: read-only, since
    /// git's writes would go behind jj's back.
    NeedsJj,
    /// A git worktree, with no `.jj` of its own, of a repo that uses jj (one
    /// made before the repo was adopted): git's writes work until it lands.
    Legacy,
    /// Plain git: status, diffs and history, no writes.
    ReadOnly,
}

/// The refusal of a write in a plain git repo.
pub const READ_ONLY: &str =
    "Conch only reads plain git repos: use jj for this repo to make changes here, or run git in a terminal";

/// The refusal of a write in a jj repo on a host without a usable jj.
pub const NEEDS_JJ: &str = "This repo uses jj, and jj 0.48 or newer isn't on this host's PATH: \
install it (brew install jj, or cargo install --locked --bin jj jj-cli)";

impl Access {
    /// The snapshot's `access` field.
    pub fn name(self) -> &'static str {
        match self {
            Access::Jj => "jj",
            Access::NeedsJj => "needs-jj",
            Access::Legacy => "legacy",
            Access::ReadOnly => "read-only",
        }
    }
}

/// [`access`] with the probe given.
pub fn access_with(path: &Path, jj_usable: impl FnOnce() -> bool) -> Access {
    let Some(root) = workspace_root(path) else { return Access::ReadOnly };
    if has_jj_dir(&root) {
        return if jj_usable() { Access::Jj } else { Access::NeedsJj };
    }
    match linked_from(&root) {
        Some(main) if has_jj_dir(&main) => Access::Legacy,
        _ => Access::ReadOnly,
    }
}

/// What the app may write in `path`'s workspace. Only `stat`s and one small
/// file read (and jj's cached probe): the status poll asks every tick.
pub fn access(path: &Path) -> Access {
    access_with(path, jj_available)
}

/// Refused in a jj workspace this host has no usable jj for, where git
/// would make or remove a worktree behind jj's back. (A plain git repo may
/// still have agent worktrees.)
pub fn not_missing_jj(path: &Path) -> Result<(), CoreError> {
    match access(path) {
        Access::NeedsJj => Err(CoreError::Refused(NEEDS_JJ.into())),
        _ => Ok(()),
    }
}

/// The main checkout of the linked git worktree at `root`, from its `.git`
/// pointer (`<main>/.git/worktrees/<name>`), without running git. None for
/// a main checkout, a submodule, or a bare repo's worktree.
fn linked_from(root: &Path) -> Option<PathBuf> {
    if !root.join(".git").is_file() {
        return None;
    }
    let dir = git_dir(root)?;
    let worktrees = dir.parent().filter(|d| d.file_name().is_some_and(|n| n == "worktrees"))?;
    let common = worktrees.parent().filter(|d| d.file_name().is_some_and(|n| n == ".git"))?;
    common.parent().map(Path::to_path_buf)
}

/// Ok when git may write in `path`'s workspace ([`Access::Legacy`]), else
/// why not. The caller has already sent a jj workspace's writes to jj;
/// what still gets here in one has no jj counterpart (the index, stashes).
pub fn git_writable(path: &Path) -> Result<(), CoreError> {
    match access(path) {
        Access::Legacy => Ok(()),
        Access::ReadOnly => Err(CoreError::Refused(READ_ONLY.into())),
        Access::NeedsJj => Err(CoreError::Refused(NEEDS_JJ.into())),
        Access::Jj => Err(CoreError::Refused(
            "a jj workspace has no staging area and no stash: edits are already in the working-copy change".into(),
        )),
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

/// Forget the last probe, so the next question asks again: after Conch has
/// installed jj itself.
pub fn reprobe() {
    *PROBE.lock_unpoisoned() = None;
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

/// [`run`], with stdout as the bytes jj wrote: a file's exact content.
pub fn run_bytes(path: &Path, args: &[&str]) -> Result<(Vec<u8>, Output), CoreError> {
    spawn_bytes(Path::new("jj"), &["--no-pager", "--color=never"], Some(path), args, JJ_TIMEOUT)
}

/// [`run`] under `limit` instead of [`JJ_TIMEOUT`]: for the commands that
/// reach a remote (`jj git fetch`, `jj git push`).
pub fn run_for(path: &Path, args: &[&str], limit: Duration) -> Result<Output, CoreError> {
    spawn(Some(path), args, limit)
}

/// `program <args>` in `dir` under `limit`, stdin closed, on the login
/// shell's PATH: a helper jj work calls out to (`kit push`). Same contract
/// as [`run`].
pub fn run_program(program: &Path, dir: &Path, args: &[&str], limit: Duration) -> Result<Output, CoreError> {
    spawn_program(program, &[], Some(dir), args, limit)
}

/// The body of [`run`] and the probe: `jj` in `dir` (or here), killed once
/// `limit` has passed.
fn spawn(dir: Option<&Path>, args: &[&str], limit: Duration) -> Result<Output, CoreError> {
    spawn_program(Path::new("jj"), &["--no-pager", "--color=never"], dir, args, limit)
}

/// `program <fixed> <args>` in `dir` (or here), killed once `limit` has
/// passed. Pipes drain off-thread so a chatty command can't deadlock
/// against a full pipe buffer.
fn spawn_program(
    program: &Path,
    fixed: &[&str],
    dir: Option<&Path>,
    args: &[&str],
    limit: Duration,
) -> Result<Output, CoreError> {
    let (stdout, o) = spawn_bytes(program, fixed, dir, args, limit)?;
    Ok(Output { stdout: String::from_utf8_lossy(&stdout).into_owned(), ..o })
}

/// [`spawn_program`]'s body: stdout as bytes, and the rest with its `stdout`
/// left empty.
fn spawn_bytes(
    program: &Path,
    fixed: &[&str],
    dir: Option<&Path>,
    args: &[&str],
    limit: Duration,
) -> Result<(Vec<u8>, Output), CoreError> {
    let name = program.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut cmd = Command::new(program);
    if let Some(p) = crate::toolpath::own_path() {
        cmd.env("PATH", p);
    }
    if let Some(d) = dir {
        cmd.current_dir(d);
    }
    let mut child = cmd
        .args(fixed)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| CoreError::Process(format!("{name}: {e}")))?;
    let out_h = drain(child.stdout.take());
    let err_h = drain(child.stderr.take());
    let status = match crate::git::wait_until(child, limit).map_err(|e| CoreError::Process(e.to_string()))? {
        Some(s) => s,
        None => {
            return Err(CoreError::Process(format!(
                "{name} {} timed out after {}s",
                args.iter().find(|a| !a.starts_with('-')).unwrap_or(&""),
                limit.as_secs()
            )))
        }
    };
    let stdout = out_h.join().unwrap_or_default();
    let stderr = err_h.join().unwrap_or_default();
    let o = Output { stdout: String::new(), stderr: String::from_utf8_lossy(&stderr).into_owned(), success: status.success() };
    Ok((stdout, o))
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
pub(crate) fn git_dir(root: &Path) -> Option<PathBuf> {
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

/// The jj workspace's op heads as one short token, for the status snapshot:
/// it changes with every jj operation (a describe or a squash changes no
/// file, so nothing else in the snapshot would), from any workspace. None
/// outside a jj repo.
pub fn op_token(path: &Path) -> Option<String> {
    let root = workspace_root(path).filter(|r| has_jj_dir(r))?;
    let mut heads: Vec<String> = std::fs::read_dir(op_heads_dir(&root)?)
        .ok()?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().chars().take(16).collect())
        .collect();
    heads.sort();
    Some(heads.join(","))
}

/// The bookmarks that can name where `@` is: the nearest ones on work not yet
/// in the integration branch, or any right on `@` or `@-` (a branch made on
/// main's tip has no work of its own yet). A bookmark further down, inside
/// main's history, is one that landed: it doesn't name anything here.
pub fn label_revset(integration: &str) -> String {
    let name = crate::jj::quote(integration);
    format!(
        "heads(((::@ ~ ::(bookmarks(exact:{name}) | remote_bookmarks(exact:{name}))) | @ | @-) & bookmarks())"
    )
}

/// [`LABEL_TEMPLATE`]'s output → the branch you're on: the first line's
/// bookmarks (", "-joined), leaving out the integration branch, which is the
/// answer only when there's nothing better ([`head_label`]).
pub fn parse_label(out: &str, integration: &str) -> Option<String> {
    out.lines()
        .map(|l| l.split_whitespace().filter(|n| *n != integration).collect::<Vec<_>>())
        .find(|names| !names.is_empty())
        .map(|names| names.join(", "))
}

/// The name of a workspace other than the repo's main checkout: its
/// directory's. Its `.jj/repo` is a file pointing at the main checkout's.
fn secondary_workspace(root: &Path) -> Option<String> {
    root.join(".jj/repo").is_file().then(|| root.file_name()?.to_str().map(str::to_string))?
}

/// A cached label and the fingerprint it was read under.
type Labeled = (String, Option<String>);

/// root → (fingerprint, label): one `jj log` per jj operation or git
/// checkout, not one per poll.
static LABELS: Mutex<Option<HashMap<PathBuf, Labeled>>> = Mutex::new(None);

/// The name of where a jj workspace is, for a detached git HEAD. The first of:
/// the branch you're on ([`label_revset`]), the workspace's name (a
/// `.worktrees/<name>` whose work has no bookmark), the integration branch.
/// None when the repo has none of them; never a change id, which names
/// nothing a reader knows. Read with `--ignore-working-copy` (no snapshot:
/// this runs from polls), cached until the op heads or git's HEAD change.
pub fn head_label(root: &Path) -> Option<String> {
    let fp = fingerprint(root);
    if let Some((f, label)) = LABELS.lock_unpoisoned().as_ref().and_then(|m| m.get(root)) {
        if *f == fp {
            return label.clone();
        }
    }
    let (integration, source) = integration_source(root, false);
    let label = run(root, &["--ignore-working-copy", "log", "-r", &label_revset(&integration), "--no-graph", "-T", LABEL_TEMPLATE])
        .ok()
        .filter(|o| o.success)
        .and_then(|o| parse_label(&o.stdout, &integration))
        .or_else(|| secondary_workspace(root))
        .or_else(|| (source != IntegrationSource::Default).then_some(integration));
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

// --- the integration branch --------------------------------------------------------

/// The main checkout of the repo `path` is in: the directory holding git's
/// common dir (a linked worktree's or a jj workspace's lives in the main
/// checkout's `.git`). None outside a repo.
pub fn main_checkout(path: &Path) -> Option<PathBuf> {
    let o = crate::git::run(path, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).ok()?;
    if !o.success {
        return None;
    }
    Path::new(o.stdout.trim()).parent().map(Path::to_path_buf)
}

/// `main = "…"` at the top level of a `.devkit.toml` (before any table),
/// quoted either way. None when absent or empty.
pub fn manifest_main(toml: &str) -> Option<String> {
    for line in toml.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            return None;
        }
        let Some((key, value)) = line.split_once('=') else { continue };
        if key.trim() != "main" {
            continue;
        }
        let value = value.split(" #").next().unwrap_or("").trim();
        let value = value
            .strip_prefix('"')
            .and_then(|v| v.strip_suffix('"'))
            .or_else(|| value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')))
            .unwrap_or(value)
            .trim();
        return (!value.is_empty()).then(|| value.to_string());
    }
    None
}

/// Where [`integration_source`] found the integration branch (kit main's
/// words for each, `kit main` prints them).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntegrationSource {
    /// git config `devkit.mainPinned` (`kit main BRANCH`).
    Pinned,
    /// `main =` in the main checkout's `.devkit.toml`.
    Manifest,
    /// git config `devkit.main`, naming a branch that exists.
    Cached,
    /// `origin/HEAD`, else a local `main`, then `master`.
    Detected,
    /// Nothing found: "main".
    Default,
}

impl IntegrationSource {
    /// kit main's words for the source.
    pub fn describe(self) -> &'static str {
        match self {
            IntegrationSource::Pinned => "pinned for this clone (kit main)",
            IntegrationSource::Manifest => ".devkit.toml",
            IntegrationSource::Cached => "devkit.main (cached)",
            IntegrationSource::Detected => "detected",
            IntegrationSource::Default => "default",
        }
    }
}

/// The branch work lands on, found the way kit finds it (`kit main`): a pin
/// for this clone (git config `devkit.mainPinned`), else `main =` in the
/// main checkout's `.devkit.toml`, else git config `devkit.main` when that
/// branch exists, else `origin/HEAD`, else a local `main`, then `master`,
/// else "main". Read-only: unlike kit, nothing is cached. (kit's epic flow,
/// where the active epic is the target, isn't followed.)
pub fn integration_branch(repo: &Path) -> String {
    integration_source(repo, false).0
}

/// [`integration_branch`] and where it came from. `cache`: write a detected
/// branch to git config `devkit.main`, as kit does.
pub fn integration_source(repo: &Path, cache: bool) -> (String, IntegrationSource) {
    // Both keys in one git call (kit's hooks ask this on every prompt): `devkit.mainPinned` and
    // `devkit.main`, the last value of each winning as `git config --get` reads it.
    let mut values: HashMap<String, String> = HashMap::new();
    if let Ok(o) = crate::git::run(repo, &["config", "-z", "--get-regexp", r"^devkit\.main(pinned)?$"]) {
        for rec in o.stdout.split('\0').filter(|r| !r.is_empty()) {
            let (key, val) = rec.split_once('\n').unwrap_or((rec, ""));
            values.insert(key.to_ascii_lowercase(), val.to_string());
        }
    }
    let config = |key: &str| values.get(&key.to_ascii_lowercase()).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let branch_exists = |name: &str| {
        crate::git::run(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{name}^{{commit}}")])
            .is_ok_and(|o| o.success)
    };
    if let Some(pinned) = config("devkit.mainPinned") {
        return (pinned, IntegrationSource::Pinned);
    }
    let root = main_checkout(repo).unwrap_or_else(|| repo.to_path_buf());
    if let Some(m) = std::fs::read_to_string(root.join(".devkit.toml")).ok().as_deref().and_then(manifest_main) {
        return (m, IntegrationSource::Manifest);
    }
    if let Some(cached) = config("devkit.main").filter(|b| branch_exists(b)) {
        return (cached, IntegrationSource::Cached);
    }
    let head = crate::git::run(repo, &["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"])
        .ok()
        .filter(|o| o.success)
        .and_then(|o| o.stdout.trim().strip_prefix("origin/").map(str::to_string))
        .filter(|b| !b.is_empty());
    let found = head.or_else(|| ["main", "master"].into_iter().find(|b| branch_exists(b)).map(str::to_string));
    match found {
        Some(b) => {
            if cache {
                let _ = crate::git::run(repo, &["config", "devkit.main", &b]);
            }
            (b, IntegrationSource::Detected)
        }
        None => ("main".to_string(), IntegrationSource::Default),
    }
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
    fn a_dot_jj_directory_at_the_workspace_root_is_jj() {
        let d = scratch("colocated");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        std::fs::create_dir_all(d.join(".jj")).unwrap();
        std::fs::create_dir_all(d.join("src/deep")).unwrap();
        assert_eq!(workspace_root(&d.join("src/deep")), Some(d.clone()));
        assert_eq!(detect_with(&d, true), Backend::Jj);
        assert_eq!(detect_with(&d.join("src/deep"), true), Backend::Jj);
        // No usable jj reads as git, but nothing may write there.
        assert_eq!(detect_with(&d, false), Backend::Git);
        assert_eq!(access_with(&d, || true), Access::Jj);
        assert_eq!(access_with(&d.join("src/deep"), || false), Access::NeedsJj);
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
        assert_eq!(detect_with(&wt, true), Backend::Git);
        // It predates the repo's jj: git's writes work in it until it lands,
        // whether or not this host has jj.
        assert_eq!(access_with(&wt, || false), Access::Legacy);
        // A `.jj` that is a file is not a workspace.
        let odd = d.join("odd");
        std::fs::create_dir_all(odd.join(".git")).unwrap();
        std::fs::write(odd.join(".jj"), "").unwrap();
        assert_eq!(detect_with(&odd, true), Backend::Git);
        // A plain git repo, and no repo at all.
        let git = d.join("git");
        std::fs::create_dir_all(git.join(".git")).unwrap();
        assert_eq!(detect_with(&git, true), Backend::Git);
        assert_eq!(access_with(&git, || true), Access::ReadOnly);
        // A worktree of a plain git repo, and a submodule of a jj one.
        let side = git.join("side");
        std::fs::create_dir_all(&side).unwrap();
        std::fs::write(side.join(".git"), "gitdir: ../.git/worktrees/side\n").unwrap();
        assert_eq!(access_with(&side, || true), Access::ReadOnly);
        let sub = d.join("sub");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(sub.join(".git"), "gitdir: ../.git/modules/sub\n").unwrap();
        assert_eq!(access_with(&sub, || true), Access::ReadOnly);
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
    fn labels_are_your_bookmarks_not_the_integration_branch() {
        assert_eq!(parse_label("feature\n", "main").as_deref(), Some("feature"));
        assert_eq!(parse_label("a main b\n", "main").as_deref(), Some("a, b"));
        // A merge: the first line with a branch of yours.
        assert_eq!(parse_label("main\nfeature\n", "main").as_deref(), Some("feature"));
        assert_eq!(parse_label("main\n", "main"), None);
        assert_eq!(parse_label("", "main"), None);
    }

    #[test]
    fn a_real_colocated_repo_is_named_by_branch_then_workspace_then_main() {
        // Only where jj is installed: CI without it has nothing to run.
        let Some(d) = colocated("real") else { return };
        let label = |p: &Path| head_label(p);
        // No bookmark anywhere: no name, and not a change id.
        assert_eq!(label(&d), None);
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        assert_eq!(label(&d).as_deref(), Some("main"));
        // Unlanded commits on top, with no branch of their own: still main.
        jj_in(&d, &["commit", "-m", "two"]);
        assert_eq!(label(&d).as_deref(), Some("main"));
        // A branch names the commits above it too.
        jj_in(&d, &["bookmark", "create", "feat", "-r", "@-"]);
        assert_eq!(label(&d).as_deref(), Some("feat"));
        jj_in(&d, &["commit", "-m", "three"]);
        assert_eq!(label(&d).as_deref(), Some("feat"));
        // Landed (main moved past it): main again.
        jj_in(&d, &["bookmark", "set", "main", "-r", "@-"]);
        assert_eq!(label(&d).as_deref(), Some("main"));
        // A branch just made on main's tip.
        jj_in(&d, &["bookmark", "create", "fresh", "-r", "@-"]);
        assert_eq!(label(&d).as_deref(), Some("fresh"));
        jj_in(&d, &["bookmark", "delete", "fresh"]);
        // A workspace goes by its name until its work has a branch.
        let ws = d.join(".worktrees/tidy-up");
        std::fs::create_dir_all(d.join(".worktrees")).unwrap();
        jj_in(&d, &["workspace", "add", "-r", "main", "--name", "tidy-up", &ws.to_string_lossy()]);
        assert_eq!(label(&ws).as_deref(), Some("tidy-up"));
        jj_in(&ws, &["bookmark", "create", "topic", "-r", "@"]);
        assert_eq!(label(&ws).as_deref(), Some("topic"));
        assert_eq!(detect_with(&d, true), Backend::Jj);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn manifests_name_main_at_the_top_level_only() {
        assert_eq!(manifest_main("main = \"trunk\"\n").as_deref(), Some("trunk"));
        assert_eq!(manifest_main("flow = \"main\"\nmain='dev' # pinned\n").as_deref(), Some("dev"));
        assert_eq!(manifest_main("main = \"\"\n"), None);
        assert_eq!(manifest_main("[jira]\nmain = \"x\"\n"), None);
        assert_eq!(manifest_main("mainline = \"x\"\n"), None);
        assert_eq!(manifest_main(""), None);
    }

    fn git_in(dir: &Path, args: &[&str]) {
        let o = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
    }

    #[test]
    fn the_integration_branch_is_found_the_way_kit_finds_it() {
        let d = scratch("integration");
        let repo = d.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "work"]);
        git_in(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
        // Nothing known: "main".
        assert_eq!(integration_branch(&repo), "main");
        // A local master, then a local main, which wins over master.
        git_in(&repo, &["branch", "master"]);
        assert_eq!(integration_branch(&repo), "master");
        git_in(&repo, &["branch", "main"]);
        assert_eq!(integration_branch(&repo), "main");
        // origin/HEAD beats the local guesses.
        git_in(&repo, &["update-ref", "refs/remotes/origin/develop", "HEAD"]);
        git_in(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"]);
        assert_eq!(integration_branch(&repo), "develop");
        // devkit.main, when that branch exists, beats origin/HEAD.
        git_in(&repo, &["config", "devkit.main", "nope"]);
        assert_eq!(integration_branch(&repo), "develop");
        git_in(&repo, &["config", "devkit.main", "master"]);
        assert_eq!(integration_branch(&repo), "master");
        // The main checkout's manifest beats the cache, from a worktree too.
        std::fs::write(repo.join(".devkit.toml"), "main = \"trunk\"\n").unwrap();
        assert_eq!(integration_branch(&repo), "trunk");
        let wt = d.join("wt");
        git_in(&repo, &["worktree", "add", "-q", "--detach", &wt.to_string_lossy()]);
        assert_eq!(integration_branch(&wt), "trunk");
        // A pin for this clone beats everything.
        git_in(&repo, &["config", "devkit.mainPinned", "dev"]);
        assert_eq!(integration_branch(&repo), "dev");
        assert_eq!(integration_branch(&wt), "dev");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn backends_name_themselves_for_the_snapshot() {
        assert_eq!(Backend::Git.name(), "git");
        assert_eq!(Backend::Jj.name(), "jj");
    }
}
