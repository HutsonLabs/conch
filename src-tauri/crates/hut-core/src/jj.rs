// jj: the git view's writes in a jj workspace (`vcs::detect` says Jj).
//
// Reads stay on git (a colocated repo's git HEAD is jj's `@-`); what changes
// is every command that writes. There is no index in jj: the working copy is
// a change, `@`, and "commit" describes it and starts the next one. Each
// function here is the jj twin of one in `repo` (and of the app's local
// command in src-tauri/src/worktrees.rs), and both call it, so the app and
// conch-server can't drift apart.
//
// Unlike the reads in `vcs`, these let jj snapshot the working copy: a write
// must see the edits it's about to commit, restore or rebase. Only the
// follow-up reads that run after a write already snapshotted pass
// `--ignore-working-copy`.
//
// Every failure is `CoreError::Git` with jj's trimmed stderr ("Error: Commit
// 1a2b3c is immutable", …), shown verbatim like git's.

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::branches::grouped;
use crate::git::Output;
use crate::land::Tools;
use crate::repo::{CreatedWorktree, Pushed, RemovedWorktree};
use crate::vcs;
use crate::CoreError;

/// How long a command that reaches a remote may run (`jj git fetch`, `jj git
/// push`, `kit push`, a submodule checkout).
pub const NET_TIMEOUT: Duration = Duration::from_secs(120);

/// The error a push returns when `@-` carries no bookmark: the UI matches it
/// and asks for a name to create on `@-` (then pushes again with it).
pub const NEEDS_BOOKMARK: &str = "No bookmark on @- to push: name one to create it there";

/// The workspace dirs git must ignore: kit's and Claude Code's.
pub const EXCLUDES: [&str; 2] = ["/.worktrees/", "/.claude/worktrees/"];

/// Landing a workspace on its target bookmark (`crate::land`): `jj::land`.
pub use crate::land::{land, land_native};

// --- running jj --------------------------------------------------------------------

/// A failed run's error: jj's trimmed stderr (else stdout, else a generic
/// line naming the command).
fn jj_error(args: &[&str], o: &Output) -> CoreError {
    let msg = [o.stderr.trim(), o.stdout.trim()]
        .into_iter()
        .find(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("jj {} failed", args.first().copied().unwrap_or("")));
    CoreError::Git(msg)
}

/// `jj <args>` in `path`; the whole output on success, `Git(stderr)` otherwise.
pub(crate) fn jj(path: &Path, args: &[&str]) -> Result<Output, CoreError> {
    let o = vcs::run(path, args)?;
    if o.success {
        Ok(o)
    } else {
        Err(jj_error(args, &o))
    }
}

/// A file's exact content in `rev` (a revset), without a snapshot. `at`: in
/// the repo as a [`Trial`] would leave it.
pub(crate) fn file_bytes(path: &Path, rev: &str, file: &str, at: Option<&Trial>) -> Result<Vec<u8>, CoreError> {
    file_bytes_with(path, rev, file, at, &[])
}

/// [`file_bytes`] with more global arguments (`--config …`).
pub(crate) fn file_bytes_with(
    path: &Path,
    rev: &str,
    file: &str,
    at: Option<&Trial>,
    global: &[&str],
) -> Result<Vec<u8>, CoreError> {
    let mut args = vec!["--ignore-working-copy"];
    args.extend_from_slice(global);
    if let Some(t) = at {
        args.extend(["--at-operation", &t.op]);
    }
    let fs = exact_file(file);
    args.extend(["file", "show", "-r", rev, "--", &fs]);
    let (bytes, o) = vcs::run_bytes(path, &args)?;
    if o.success {
        Ok(bytes)
    } else {
        Err(jj_error(&args, &o))
    }
}

/// One file as a fileset, and nothing under it if it is a directory.
pub(crate) fn exact_file(rel: &str) -> String {
    format!("root-file:{}", quote(rel))
}

/// `--config` for a tool of Conch's own, for this one call: `program` run
/// with `args` as the merge-tool's `kind` (`edit-args`, `merge-args`).
pub(crate) fn tool_config(name: &str, program: &str, kind: &str, args: &[&str]) -> [String; 2] {
    // JSON's strings and arrays of them are TOML's too.
    let json = |v: serde_json::Value| v.to_string();
    [
        format!("merge-tools.{name}.program={}", json(program.into())),
        format!("merge-tools.{name}.{kind}={}", json(args.into())),
    ]
}

/// A private directory that goes away with this value.
pub(crate) struct Stage(pub(crate) std::path::PathBuf);

impl Stage {
    pub(crate) fn new() -> Result<Stage, CoreError> {
        use std::os::unix::fs::DirBuilderExt;
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let dir = std::env::temp_dir().join(format!("conch-stage-{}-{nanos}-{n}", std::process::id()));
        // `create` fails on a directory that is already there.
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(Stage(dir))
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// What a command would do ([`try_out`]).
pub(crate) enum Tried {
    /// It changes nothing.
    Nothing,
    Would(Trial),
}

/// The operation a command would have been: written, but in no operation log.
pub(crate) struct Trial {
    op: String,
}

/// Run a write without it taking effect: jj computes the result and leaves
/// the repo and the disk as they are. The working copy is taken as last
/// recorded, so record it first where the answer decides a write.
pub(crate) fn try_out(path: &Path, args: &[&str]) -> Result<Tried, CoreError> {
    let mut all = vec!["--ignore-working-copy", "--no-integrate-operation"];
    all.extend_from_slice(args);
    let o = jj(path, &all)?;
    let op = o.stderr.lines().find_map(|l| l.split_once("--no-integrate-operation was requested: ")).map(|(_, id)| id.trim());
    Ok(match op {
        Some(id) if !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit()) => Tried::Would(Trial { op: id.into() }),
        _ => Tried::Nothing,
    })
}

impl Trial {
    /// The repo as it was at operation `op`.
    pub(crate) fn at(op: &str) -> Trial {
        Trial { op: op.to_string() }
    }

    /// A read of the repo as it would be.
    pub(crate) fn read(&self, path: &Path, args: &[&str]) -> Result<String, CoreError> {
        let mut all = vec!["--ignore-working-copy", "--at-operation", &self.op];
        all.extend_from_slice(args);
        jj(path, &all).map(|o| o.stdout)
    }

    /// The files it would change on this workspace's disk.
    pub(crate) fn disk(&self, path: &Path) -> Result<Vec<String>, CoreError> {
        let at = ["log", "--no-graph", "-r", "@", "-T", "commit_id"];
        let mut now = vec!["--ignore-working-copy"];
        now.extend(at);
        let (old, new) = (jj(path, &now)?.stdout, self.read(path, &at)?);
        let (old, new) = (format!("commit_id({})", old.trim()), format!("commit_id({})", new.trim()));
        // Whichever is the newer operation knows both commits.
        let args = ["diff", "--from", &old, "--to", &new, "-T", r#"stringify(path) ++ "\n""#];
        let mut here = vec!["--ignore-working-copy"];
        here.extend(args);
        let out = self.read(path, &args).or_else(|_| jj(path, &here).map(|o| o.stdout))?;
        Ok(out.lines().map(str::to_string).collect())
    }
}

/// [`jj`] under [`NET_TIMEOUT`].
pub(crate) fn jj_net(path: &Path, args: &[&str]) -> Result<Output, CoreError> {
    let o = vcs::run_for(path, args, NET_TIMEOUT)?;
    if o.success {
        Ok(o)
    } else {
        Err(jj_error(args, &o))
    }
}

/// A read after a write already snapshotted: `--ignore-working-copy`, its
/// stdout, empty on failure.
pub(crate) fn read(path: &Path, args: &[&str]) -> String {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    vcs::run(path, &all).ok().filter(|o| o.success).map(|o| o.stdout).unwrap_or_default()
}

/// The first line jj wrote to stderr (where it reports what it did), else
/// `fallback`.
pub(crate) fn first_line(o: &Output, fallback: &str) -> String {
    o.stderr
        .lines()
        .chain(o.stdout.lines())
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

/// A string literal for a revset or fileset: quoted, `\` and `"` escaped, so
/// a name with `-`, `/` or `@` is one symbol.
pub fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

/// A repo-relative path (as git status lists it, an untracked dir with its
/// trailing slash) as a fileset: `root:"<path>"`, the path and everything
/// under it, whatever characters it holds.
pub fn fileset(rel: &str) -> String {
    let rel = rel.trim_end_matches('/');
    format!("root:{}", quote(rel))
}

/// A user-supplied `what` (a revision, a bookmark name) that jj takes where
/// no `--` can fence it off: empty or option-like is refused.
fn check_arg(what: &str, value: &str) -> Result<(), CoreError> {
    if value.is_empty() || value.starts_with('-') {
        return Err(CoreError::Refused(format!("invalid {what}: {value:?}")));
    }
    Ok(())
}

/// Whether a git ref exists (a read: colocated jj exports its bookmarks to
/// git refs, so git can answer for both).
fn git_ref(path: &Path, r: &str) -> bool {
    crate::git::run(path, &["rev-parse", "--verify", "--quiet", r]).is_ok_and(|o| o.success)
}

/// `rev`'s short change id and first description line, for a summary.
fn summary(path: &Path, rev: &str) -> String {
    read(path, &["log", "-r", rev, "--no-graph", "-T", r#"change_id.short(8) ++ " " ++ description.first_line()"#])
        .trim()
        .to_string()
}

// --- committing ----------------------------------------------------------------------

/// The args behind [`commit`]: `commit -m MSG [-- filesets]`, or for an
/// amend `squash -m MSG [-- filesets]`, `-u` instead of `-m` when the
/// message is blank (keep `@-`'s description).
pub fn commit_args(message: &str, amend: bool, paths: &[String]) -> Result<Vec<String>, CoreError> {
    let message = message.trim();
    let mut args: Vec<String> = Vec::new();
    if amend {
        args.push("squash".into());
        if message.is_empty() {
            args.push("-u".into());
        } else {
            args.extend(["-m".into(), message.into()]);
        }
    } else {
        if message.is_empty() {
            return Err(CoreError::Refused("a commit needs a message".into()));
        }
        args.extend(["commit".into(), "-m".into(), message.into()]);
    }
    if !paths.is_empty() {
        args.push("--".into());
        args.extend(paths.iter().map(|p| fileset(p)));
    }
    Ok(args)
}

/// Commit the working copy: `jj commit -m MSG` (only `paths` when given; the
/// rest stays in the new `@`), or amend: `jj squash` folds `@` into `@-`
/// with a new message, or `-u` to keep `@-`'s. The branch you're on moves up to
/// the new commit (`crate::branches::commit`). Returns "[<change>] <subject>"
/// for the new commit. jj's own refusal (an immutable `@-`, …) is the error.
pub fn commit(path: &Path, message: &str, amend: bool, paths: &[String]) -> Result<String, CoreError> {
    let args = commit_args(message, amend, paths)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let note = crate::branches::commit(&root(path), &refs, message.trim().lines().next().unwrap_or(""), amend)?;
    let s = summary(path, "@-");
    let done = if s.is_empty() {
        if amend { "Amended".into() } else { "Committed".into() }
    } else {
        let (id, subject) = s.split_once(' ').unwrap_or((&s, ""));
        format!("[{id}] {subject}")
    };
    Ok(match note {
        Some(n) => format!("{done} ({n})"),
        None => done,
    })
}

/// The workspace root `path` is in, or `path`.
fn root(path: &Path) -> PathBuf {
    vcs::workspace_root(path).unwrap_or_else(|| path.to_path_buf())
}

/// Throw away the working copy's changes to `file` (a path, or "." / "" for
/// everything): `jj restore` from `@-`.
pub fn discard(path: &Path, file: &str) -> Result<(), CoreError> {
    if file.is_empty() || file == "." {
        return grouped(&root(path), "Discarded every edit", || jj(path, &["restore"]).map(drop));
    }
    let fs = fileset(file);
    grouped(&root(path), &format!("Discarded edits to {file}"), || jj(path, &["restore", "--", &fs]).map(drop))
}

/// Revert `rev` (a commit id from git's log works: jj takes hex commit-id
/// prefixes) in a new change just below `@`: `jj revert -r REV -B @`.
pub fn revert(path: &Path, rev: &str) -> Result<(), CoreError> {
    check_arg("revision", rev)?;
    grouped(&root(path), "Reverted a commit", || jj(path, &["revert", "-r", rev, "-B", "@"]).map(drop))
}

/// Undo this workspace's last operation: `jj undo`, unless that would take
/// file edits off the disk (`crate::changes::undo`). Returns jj's line about
/// what it undid.
pub fn undo(path: &Path) -> Result<String, CoreError> {
    crate::changes::undo(path, false)
}

// --- bookmarks -----------------------------------------------------------------------

/// Start a new change on `branch`, as git's checkout switches to it:
/// - a local bookmark: `jj new <bookmark>`, or back to the edits left on it
///   (`crate::branches::switch`);
/// - a remote-only `remote/name`: `jj bookmark track name@remote`, then
///   `jj new name`;
/// - a remote one whose local name exists already: `jj new name@remote`
///   (never moving the local one, as git detaches there).
pub fn checkout(path: &Path, branch: &str) -> Result<(), CoreError> {
    check_arg("branch", branch)?;
    if !git_ref(path, &format!("refs/heads/{branch}")) && git_ref(path, &format!("refs/remotes/{branch}")) {
        if let Some((remote, short)) = branch.split_once('/') {
            if !short.is_empty() {
                if git_ref(path, &format!("refs/heads/{short}")) {
                    let rev = format!("{}@{}", quote(short), quote(remote));
                    return jj(path, &["new", &rev]).map(drop);
                }
                jj(path, &["bookmark", "track", &format!("{short}@{remote}")])?;
                return crate::branches::switch(&root(path), short);
            }
        }
    }
    if !git_ref(path, &format!("refs/heads/{branch}")) {
        return jj(path, &["new", &quote(branch)]).map(drop);
    }
    crate::branches::switch(&root(path), branch)
}

/// `jj bookmark create NAME -r @`: the edits in the working copy and the next
/// commit are the new branch's, on top of the one you were on.
pub fn branch_create(path: &Path, name: &str) -> Result<(), CoreError> {
    check_arg("bookmark name", name)?;
    crate::branches::create(&root(path), name)
}

/// `jj bookmark delete NAME` (jj has no "unmerged" refusal to force past).
pub fn branch_delete(path: &Path, name: &str) -> Result<(), CoreError> {
    check_arg("bookmark name", name)?;
    grouped(&root(path), &format!("Deleted {name}"), || {
        jj(path, &["bookmark", "delete", &format!("exact:{name}")]).map(drop)
    })
}

/// `jj bookmark rename FROM TO`.
pub fn branch_rename(path: &Path, from: &str, to: &str) -> Result<(), CoreError> {
    check_arg("bookmark name", from)?;
    check_arg("bookmark name", to)?;
    grouped(&root(path), &format!("Renamed {from} to {to}"), || jj(path, &["bookmark", "rename", from, to]).map(drop))
}

// --- remotes -------------------------------------------------------------------------

/// `jj git fetch` from the default remote.
pub fn fetch(path: &Path) -> Result<(), CoreError> {
    jj_net(path, &["git", "fetch"]).map(drop)
}

/// Pull: fetch, then put the stack on what came (`crate::branches::pull`).
/// Conflicts don't stop a jj rebase: they're counted in the reply and left in
/// the commits for the user.
pub fn pull(path: &Path) -> Result<String, CoreError> {
    crate::branches::pull(&root(path))
}

/// Whether `name` may become a bookmark to push: a valid git branch name,
/// not the integration branch (kit lands and pushes that one) and not a
/// kit workspace's `worktree-*`. The error says why.
pub fn validate_push_name(name: &str, integration: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("a bookmark needs a name".into());
    }
    if name == integration {
        return Err(format!("{name} is the integration branch: kit lands and pushes it, so push work on a branch of its own"));
    }
    if name.starts_with("worktree-") {
        return Err("worktree-* names belong to kit's agent worktrees; pick another".into());
    }
    let bad_char = name.chars().any(|c| c.is_whitespace() || c.is_control() || "~^:?*[\\".contains(c));
    if bad_char
        || name.starts_with('-')
        || name.starts_with('/')
        || name.ends_with('/')
        || name.ends_with('.')
        || name.ends_with(".lock")
        || name.contains("..")
        || name.contains("@{")
        || name.contains("//")
        || name == "@"
        || name.split('/').any(|part| part.starts_with('.'))
    {
        return Err(format!("{name:?} isn't a valid branch name"));
    }
    Ok(())
}

/// One step of a push.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushStep {
    /// `kit push`: the integration branch, which kit publishes.
    Kit,
    /// `jj <args>`: `git push -b B…`.
    Jj(Vec<String>),
}

/// How `bookmarks` get pushed: the integration branch by `kit push`
/// when kit is installed, the rest (and the integration branch without kit)
/// by `jj git push -b`, never `--change`. No bookmark is [`NEEDS_BOOKMARK`].
pub fn push_plan(bookmarks: &[String], integration: &str, kit: bool) -> Result<Vec<PushStep>, CoreError> {
    if bookmarks.is_empty() {
        return Err(CoreError::Refused(NEEDS_BOOKMARK.into()));
    }
    let mut steps = Vec::new();
    let by_kit = kit && bookmarks.iter().any(|b| b == integration);
    if by_kit {
        steps.push(PushStep::Kit);
    }
    let rest: Vec<&String> = bookmarks.iter().filter(|b| !(by_kit && *b == integration)).collect();
    if !rest.is_empty() {
        let mut args: Vec<String> = vec!["git".into(), "push".into()];
        for b in rest {
            args.extend(["-b".into(), format!("exact:{b}")]);
        }
        steps.push(PushStep::Jj(args));
    }
    Ok(steps)
}

/// Push the stack's branches (`crate::branches::prepare_push`, [`push_plan`]).
/// With `create`, first make that bookmark on the newest commit, once
/// [`validate_push_name`] allows it: the UI's answer to [`NEEDS_BOOKMARK`].
pub fn push(path: &Path, create: Option<&str>) -> Result<Pushed, CoreError> {
    let integration = vcs::integration_branch(path);
    let bookmarks = crate::branches::prepare_push(&root(path), create)?;
    let kit = crate::toolpath::resolve("kit");
    for step in push_plan(&bookmarks, &integration, kit.is_some())? {
        match step {
            PushStep::Kit => {
                let kit = kit.as_deref().unwrap_or(Path::new("kit"));
                let o = vcs::run_program(kit, path, &["push"], NET_TIMEOUT)?;
                if !o.success {
                    return Err(jj_error(&["kit push"], &o));
                }
            }
            PushStep::Jj(args) => {
                let refs: Vec<&str> = args.iter().map(String::as_str).collect();
                jj_net(path, &refs)?;
            }
        }
    }
    crate::branches::pushed(&root(path));
    Ok(Pushed::Direct { fallback: false })
}

// --- workspaces ----------------------------------------------------------------------

/// The lines of [`EXCLUDES`] an `info/exclude` doesn't have yet.
pub fn missing_excludes(content: &str) -> Vec<&'static str> {
    EXCLUDES
        .into_iter()
        .filter(|want| !content.lines().any(|l| l.trim() == *want))
        .collect()
}

/// Make sure git's `info/exclude` (in the common git dir) ignores the
/// workspace dirs, so a new workspace never shows up as untracked files.
pub fn ensure_excludes(repo: &Path) -> Result<(), CoreError> {
    let o = crate::git::run(repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    if !o.success {
        return Err(CoreError::Git(o.stderr.trim().to_string()));
    }
    let info = PathBuf::from(o.stdout.trim()).join("info");
    std::fs::create_dir_all(&info)?;
    let file = info.join("exclude");
    let content = std::fs::read_to_string(&file).unwrap_or_default();
    let missing = missing_excludes(&content);
    if missing.is_empty() {
        return Ok(());
    }
    let mut out = content;
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    for line in missing {
        out.push_str(line);
        out.push('\n');
    }
    std::fs::write(&file, out)?;
    Ok(())
}

/// The workspaces jj knows: (name, root).
pub(crate) fn workspaces(repo: &Path) -> Vec<(String, String)> {
    read(repo, &["workspace", "list", "-T", r#"name ++ "\t" ++ if(root, root) ++ "\n""#])
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .map(|(n, r)| (n.to_string(), r.to_string()))
        .collect()
}

/// What a new workspace starts from: the integration branch, local or on
/// origin, whichever contains the other (local when they've diverged, or
/// when there's no remote one); `@-` when neither exists.
pub fn workspace_base(repo: &Path) -> String {
    let main = vcs::integration_branch(repo);
    let local = git_ref(repo, &format!("refs/heads/{main}"));
    let remote = git_ref(repo, &format!("refs/remotes/origin/{main}"));
    let remote_rev = format!("{}@{}", quote(&main), quote("origin"));
    match (local, remote) {
        (true, true) => {
            let local_has_remote = crate::git::run(
                repo,
                &["merge-base", "--is-ancestor", &format!("refs/remotes/origin/{main}"), &format!("refs/heads/{main}")],
            )
            .is_ok_and(|o| o.success);
            let remote_has_local = crate::git::run(
                repo,
                &["merge-base", "--is-ancestor", &format!("refs/heads/{main}"), &format!("refs/remotes/origin/{main}")],
            )
            .is_ok_and(|o| o.success);
            if !local_has_remote && remote_has_local {
                remote_rev
            } else {
                quote(&main)
            }
        }
        (true, false) => quote(&main),
        (false, true) => remote_rev,
        (false, false) => "@-".into(),
    }
}

/// Why jj can't be set up in a repo now: a git operation its main checkout is in the middle of, as
/// (slug, sentence). `git_dir` is the main checkout's.
pub fn mid_operation(git_dir: &Path) -> Option<(&'static str, &'static str)> {
    if git_dir.join("rebase-merge").is_dir() || git_dir.join("rebase-apply").is_dir() {
        return Some(("mid-rebase", "a rebase is in progress in the main checkout; finish or abort it first"));
    }
    [
        ("MERGE_HEAD", "a merge is in progress in the main checkout; finish or abort it first"),
        ("CHERRY_PICK_HEAD", "a cherry-pick is in progress in the main checkout; finish or abort it first"),
        ("REVERT_HEAD", "a revert is in progress in the main checkout; finish or abort it first"),
    ]
    .into_iter()
    .find(|(f, _)| git_dir.join(f).exists())
    .map(|(_, what)| ("mid-merge", what))
}

/// The oldest git jj makes a colocated workspace with (`git worktree add --orphan`).
const GIT_MIN: (u32, u32) = (2, 42);

/// Why this host's git is too old for agents' workspaces: found out before a repo is changed for them.
pub fn old_git(tools: &dyn Tools, dir: &Path) -> Option<String> {
    let o = tools.git(dir, &["--version"]).ok().filter(|o| o.success)?;
    let have = o.stdout.split_whitespace().nth(2)?;
    (git_version(have)? < GIT_MIN)
        .then(|| format!("jj needs git {}.{} or newer for agents' workspaces, and this host has {have}", GIT_MIN.0, GIT_MIN.1))
}

/// "2.39.5" or "2.50.1.windows.1" as (2, 39).
fn git_version(text: &str) -> Option<(u32, u32)> {
    let mut n = text.split('.').map(|p| p.parse().ok());
    Some((n.next()??, n.next()??))
}

/// Colocate jj in the main checkout `root` (`jj git init --colocate`), keeping git on its branch and
/// writing nothing into the tree. Where jj has no user.name or user.email, the repo's jj takes git's:
/// jj would make commits without an author, and refuse to push them. Err: jj's words, nothing left behind.
pub fn colocate(tools: &dyn Tools, root: &Path) -> Result<(), CoreError> {
    let git = |args: &[&str]| tools.git(root, args).ok().filter(|o| o.success).map(|o| o.stdout.trim().to_string());
    let mut identity: Vec<(&str, String)> = Vec::new();
    for key in ["user.name", "user.email"] {
        let have = tools
            .jj(root, &["--ignore-working-copy", "config", "get", key])
            .is_ok_and(|o| o.success && !o.stdout.trim().is_empty());
        if let (false, Some(v)) = (have, git(&["config", key]).filter(|v| !v.is_empty())) {
            identity.push((key, v));
        }
    }
    let head = git(&["symbolic-ref", "-q", "HEAD"]).filter(|h| !h.is_empty()).zip(git(&["rev-parse", "-q", "--verify", "HEAD"]));
    let had = root.join(".jj").symlink_metadata().is_ok();
    let config: Vec<String> = identity.iter().map(|(k, v)| format!("{k}={}", quote(v))).collect();
    let mut args: Vec<&str> = config.iter().flat_map(|c| ["--config", c.as_str()]).collect();
    args.extend(["git", "init", "--colocate"]);
    let made = tools.jj(root, &args).and_then(|o| if o.success { Ok(()) } else { Err(jj_error(&["git"], &o)) });
    if let Err(e) = made {
        // A half-made .jj would pass for a repo that uses jj. One that was there before is somebody's.
        if !had {
            let _ = std::fs::remove_dir_all(root.join(".jj"));
        }
        return Err(e);
    }
    for (k, v) in &identity {
        let _ = tools.jj(root, &["config", "set", "--repo", k, &quote(v)]);
    }
    if let Some((branch, at)) = head {
        crate::land::reattach(root, &branch, &at, true);
    }
    Ok(())
}

/// The main checkout of the repo `path` is in, with jj set up in it if it wasn't: agents work in jj
/// workspaces, so a repo starts using jj when it first needs one. Refused, saying why, where that
/// can't be done.
pub fn ensure_adopted(path: &Path) -> Result<PathBuf, CoreError> {
    let refuse = |why: String| Err(CoreError::Refused(why));
    let Some(root) = vcs::main_checkout(path).filter(|r| r.join(".git").is_dir()) else {
        return refuse(format!("{} is not in a git repo", path.display()));
    };
    if !vcs::jj_available() {
        return refuse(
            "agents work in jj workspaces, and jj 0.48 or newer isn't on this host's PATH: install it \
             (brew install jj, or cargo install --locked --bin jj jj-cli)"
                .into(),
        );
    }
    if vcs::has_jj_dir(&root) {
        return Ok(root);
    }
    if let Some((_, why)) = mid_operation(&root.join(".git")) {
        return refuse(format!("can't set up jj in {}: {why}", root.display()));
    }
    if let Some(why) = old_git(&crate::land::Native, &root) {
        return refuse(why);
    }
    colocate(&crate::land::Native, &root)?;
    ensure_excludes(&root)?;
    let trunk = format!("bookmarks(exact:{})", quote(&vcs::integration_branch(&root)));
    jj(&root, &["config", "set", "--repo", "revset-aliases.\"trunk()\"", &trunk])?;
    Ok(root)
}

/// `jj workspace add --colocate -r REV --name NAME DIR`: the one way Conch and kit make a workspace.
/// `-r` is always given: without it jj starts at the last immutable commit, which can be `root()`. A
/// workspace jj still lists under `name`, but whose directory is gone, makes way. A repo with
/// submodules gets them checked out: jj leaves them empty.
pub fn add_workspace(tools: &dyn Tools, repo: &Path, name: &str, dir: &Path, rev: &str) -> Result<(), CoreError> {
    let list = tools
        .jj(repo, &["--ignore-working-copy", "workspace", "list", "-T", r#"name ++ "\t" ++ if(root, root) ++ "\n""#])
        .map(|o| o.stdout)
        .unwrap_or_default();
    let stale = list.lines().filter_map(|l| l.split_once('\t')).any(|(n, at)| n == name && !Path::new(at).is_dir());
    if stale {
        let _ = tools.jj(repo, &["workspace", "forget", name]);
    }
    if let Some(parent) = dir.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let dir_s = dir.to_string_lossy();
    let o = tools.jj(repo, &["workspace", "add", "--colocate", "-r", rev, "--name", name, &dir_s])?;
    if !o.success {
        if o.stderr.contains("--colocate") {
            return Err(CoreError::Refused(
                "this jj can't make a colocated workspace (`jj workspace add --colocate`); upgrade jj".into(),
            ));
        }
        return Err(jj_error(&["workspace"], &o));
    }
    if dir.join(".gitmodules").is_file() {
        // A read of the gitlinks the workspace's commit already holds.
        let _ = crate::git::run_with(Path::new("git"), dir, &["submodule", "update", "--init"], NET_TIMEOUT);
    }
    Ok(())
}

/// Make a jj workspace for a background agent at `<new_worktree_root>/<slug>`, on
/// [`workspace_base`], with no branch. The slug is numbered until both the directory and the
/// workspace name are free. A repo that doesn't use jj yet starts to ([`ensure_adopted`]).
pub fn create_workspace(repo: &Path, name: &str) -> Result<CreatedWorktree, CoreError> {
    let repo = &ensure_adopted(repo)?;
    let base = match crate::repo::slugify(name) {
        s if s.is_empty() => "task".to_string(),
        s => s,
    };
    let root = crate::repo::new_worktree_root(repo);
    let taken: Vec<String> = workspaces(repo).into_iter().map(|(n, _)| n).collect();
    let (slug, dir) = (0..100)
        .map(|n| if n == 0 { base.clone() } else { format!("{base}-{n}") })
        .map(|slug| (root.join(&slug), slug))
        .find(|(dir, slug)| !dir.exists() && !taken.contains(slug))
        .map(|(dir, slug)| (slug, dir))
        .ok_or_else(|| CoreError::Refused("too many workspaces with this name".into()))?;
    ensure_excludes(repo)?;
    add_workspace(&crate::land::Native, repo, &slug, &dir, &workspace_base(repo))?;
    Ok(CreatedWorktree { path: dir.to_string_lossy().into_owned(), name: slug, branch: String::new() })
}

/// Remove a jj workspace: refused while it has uncommitted edits unless
/// `force` (git's own wording, so the UI's force offer still matches), then
/// `jj workspace forget <name>` and the directory goes. Its changes stay in
/// the repo; nothing jj forgets is lost.
pub fn remove_workspace(repo: &Path, worktree: &str, force: bool) -> Result<RemovedWorktree, CoreError> {
    let dir = Path::new(worktree);
    if !force {
        let dirty = crate::git::run(dir, &["status", "--porcelain"])
            .map(|o| !o.success || !o.stdout.trim().is_empty())
            .unwrap_or(true);
        if dirty {
            return Err(CoreError::Git(format!(
                "fatal: '{worktree}' contains modified or untracked files, use --force to delete it"
            )));
        }
    }
    let want = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let name = workspaces(repo)
        .into_iter()
        .find(|(_, root)| std::fs::canonicalize(root).unwrap_or_else(|_| PathBuf::from(root)) == want)
        .map(|(n, _)| n)
        .ok_or_else(|| CoreError::Refused(format!("{worktree} is not a jj workspace of this repo")))?;
    if name == "default" {
        return Err(CoreError::Refused("refusing to forget the default workspace".into()));
    }
    jj(repo, &["workspace", "forget", &name])?;
    std::fs::remove_dir_all(dir)?;
    // The colocated git worktree's admin dir now points nowhere.
    let _ = crate::git::run(repo, &["worktree", "prune"]);
    Ok(RemovedWorktree { branch: None, branch_deleted: false })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcs::fixture::{colocated, jj_in, scratch};
    use std::process::{Command, Stdio};

    fn git_in(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn jj_read(dir: &Path, args: &[&str]) -> String {
        let o = Command::new("jj")
            .current_dir(dir)
            .args(["--ignore-working-copy", "--no-pager", "--color=never"])
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(o.status.success(), "jj {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    fn desc(dir: &Path, rev: &str) -> String {
        jj_read(dir, &["log", "-r", rev, "--no-graph", "-T", "description"])
    }

    fn files(dir: &Path, rev: &str) -> String {
        jj_read(dir, &["diff", "-r", rev, "--name-only"])
    }

    #[test]
    fn a_git_too_old_for_workspaces_is_named() {
        struct Git(&'static str);
        impl Tools for Git {
            fn jj(&self, _: &Path, _: &[&str]) -> Result<Output, CoreError> {
                unreachable!()
            }
            fn git(&self, _: &Path, _: &[&str]) -> Result<Output, CoreError> {
                Ok(Output { stdout: format!("git version {}\n", self.0), stderr: String::new(), success: true })
            }
        }
        let old = |v| old_git(&Git(v), Path::new("/"));
        assert_eq!(old("2.39.5").unwrap(), "jj needs git 2.42 or newer for agents' workspaces, and this host has 2.39.5");
        for v in ["2.42.0", "2.54.0 (Apple Git-157)", "2.50.1.windows.1", "3.0.0", "odd"] {
            assert_eq!(old(v), None, "{v}");
        }
    }

    #[test]
    fn a_plain_git_repo_starts_using_jj_when_it_needs_a_workspace() {
        if !vcs::jj_available() {
            eprintln!("jj not installed; skipped");
            return;
        }
        let d = scratch("adopts");
        git_in(&d, &["init", "-q", "-b", "main"]);
        git_in(&d, &["config", "user.name", "Ann \"A\" Lee"]);
        git_in(&d, &["config", "user.email", "ann@example.com"]);
        std::fs::write(d.join("a.txt"), "a\n").unwrap();
        git_in(&d, &["add", "-A"]);
        git_in(&d, &["commit", "-q", "-m", "one"]);
        std::fs::write(d.join("a.txt"), "edited\n").unwrap();

        std::fs::write(d.join(".git/MERGE_HEAD"), "x").unwrap();
        let e = create_workspace(&d, "fix it").unwrap_err().to_string();
        assert!(e.contains("a merge is in progress"), "{e}");
        assert!(!d.join(".jj").exists());
        std::fs::remove_file(d.join(".git/MERGE_HEAD")).unwrap();

        let made = create_workspace(&d, "fix it").unwrap();
        assert_eq!((made.name.as_str(), made.branch.as_str()), ("fix-it", ""));
        let ws = Path::new(&made.path);
        assert!(ws.join(".jj").is_dir() && ws.join(".git").is_file());
        assert_eq!(std::fs::read_to_string(ws.join("a.txt")).unwrap(), "a\n");
        assert_eq!(git_in(&d, &["symbolic-ref", "HEAD"]), "refs/heads/main");
        assert_eq!(git_in(&d, &["status", "--porcelain"]), "M a.txt", "the edit stays, nothing is added");
        assert_eq!(git_in(&d, &["branch", "--list"]), "* main", "no branch is made");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn filesets_and_revsets_quote_awkward_names() {
        assert_eq!(fileset("a.txt"), r#"root:"a.txt""#);
        assert_eq!(fileset("d d/f (1).txt"), r#"root:"d d/f (1).txt""#);
        assert_eq!(fileset("new/"), r#"root:"new""#);
        assert_eq!(fileset(r#"q"\.txt"#), r#"root:"q\"\\.txt""#);
        assert_eq!(quote("feat/x-1"), r#""feat/x-1""#);
    }

    #[test]
    fn commit_args_are_commit_or_squash() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        assert_eq!(commit_args("fix: x", false, &[]).unwrap(), s(&["commit", "-m", "fix: x"]));
        assert_eq!(
            commit_args(" fix ", false, &["a.txt".into()]).unwrap(),
            s(&["commit", "-m", "fix", "--", r#"root:"a.txt""#])
        );
        assert_eq!(commit_args("new msg", true, &[]).unwrap(), s(&["squash", "-m", "new msg"]));
        assert_eq!(commit_args("  ", true, &[]).unwrap(), s(&["squash", "-u"]));
        assert!(commit_args("", false, &[]).is_err());
    }

    #[test]
    fn push_names_are_checked() {
        assert!(validate_push_name("feat/parser", "main").is_ok());
        assert!(validate_push_name("fix-1", "main").is_ok());
        let main = validate_push_name("main", "main").unwrap_err();
        assert!(main.contains("integration branch"), "{main}");
        assert!(validate_push_name("dev", "dev").unwrap_err().contains("integration"));
        let wt = validate_push_name("worktree-foo", "main").unwrap_err();
        assert!(wt.contains("worktree-"), "{wt}");
        for bad in ["", " ", "a b", "-x", "a..b", "a~1", "a^", "a:b", "x?", "x*", "[x", "a.lock", "a/", "/a", "a.", ".a", "a/.b", "@", "a@{1}", "a//b"] {
            assert!(validate_push_name(bad, "main").is_err(), "{bad:?} passed");
        }
    }

    #[test]
    fn push_plans_use_kit_for_the_integration_branch_only() {
        let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let err = push_plan(&[], "main", true).unwrap_err().to_string();
        assert_eq!(err, NEEDS_BOOKMARK);
        assert_eq!(push_plan(&s(&["main"]), "main", true).unwrap(), vec![PushStep::Kit]);
        assert_eq!(
            push_plan(&s(&["main"]), "main", false).unwrap(),
            vec![PushStep::Jj(s(&["git", "push", "-b", "exact:main"]))]
        );
        assert_eq!(
            push_plan(&s(&["feat", "main"]), "main", true).unwrap(),
            vec![PushStep::Kit, PushStep::Jj(s(&["git", "push", "-b", "exact:feat"]))]
        );
        assert_eq!(
            push_plan(&s(&["a", "b"]), "main", true).unwrap(),
            vec![PushStep::Jj(s(&["git", "push", "-b", "exact:a", "-b", "exact:b"]))]
        );
        for plan in [push_plan(&s(&["a"]), "main", true).unwrap(), push_plan(&s(&["main"]), "main", false).unwrap()] {
            for step in plan {
                if let PushStep::Jj(args) = step {
                    assert!(!args.iter().any(|a| a == "--change" || a == "-c"), "{args:?}");
                }
            }
        }
    }

    #[test]
    fn excludes_are_added_once() {
        assert_eq!(missing_excludes(""), vec!["/.worktrees/", "/.claude/worktrees/"]);
        assert_eq!(missing_excludes("# x\n/.worktrees/\n"), vec!["/.claude/worktrees/"]);
        assert!(missing_excludes("/.claude/worktrees/\n /.worktrees/ \n").is_empty());
    }

    #[test]
    fn commit_takes_the_selected_paths_and_amend_squashes() {
        let Some(d) = colocated("jj-commit") else { return };
        std::fs::write(d.join("a.txt"), "a2\n").unwrap();
        std::fs::create_dir_all(d.join("d d")).unwrap();
        std::fs::write(d.join("d d/f (1).txt"), "x\n").unwrap();
        let out = commit(&d, "two", false, &["d d/f (1).txt".into()]).unwrap();
        assert!(out.starts_with('[') && out.ends_with("] two"), "{out}");
        assert_eq!(desc(&d, "@-"), "two");
        assert_eq!(files(&d, "@-"), "d d/f (1).txt");
        // The rest stayed in the working copy.
        assert_eq!(files(&d, "@"), "a.txt");
        // Amend with a message: @ folds into @- under the new message.
        commit(&d, "two, amended", true, &[]).unwrap();
        assert_eq!(desc(&d, "@-"), "two, amended");
        let mut got: Vec<String> = files(&d, "@-").lines().map(str::to_string).collect();
        got.sort();
        assert_eq!(got, vec!["a.txt", "d d/f (1).txt"]);
        assert_eq!(files(&d, "@"), "");
        // Amend without one keeps @-'s description.
        std::fs::write(d.join("b.txt"), "b\n").unwrap();
        commit(&d, "", true, &[]).unwrap();
        assert_eq!(desc(&d, "@-"), "two, amended");
        assert!(files(&d, "@-").contains("b.txt"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn amending_an_immutable_commit_is_jjs_refusal() {
        let Some(d) = colocated("jj-immutable") else { return };
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        jj_in(&d, &["config", "set", "--repo", r#"revset-aliases."immutable_heads()""#, "main"]);
        std::fs::write(d.join("a.txt"), "changed\n").unwrap();
        let err = commit(&d, "x", true, &[]).unwrap_err().to_string();
        assert!(err.to_lowercase().contains("immutable"), "{err}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn discard_restores_one_file_or_all() {
        let Some(d) = colocated("jj-discard") else { return };
        std::fs::write(d.join("a.txt"), "edited\n").unwrap();
        std::fs::write(d.join("b.txt"), "new\n").unwrap();
        discard(&d, "a.txt").unwrap();
        assert_eq!(std::fs::read_to_string(d.join("a.txt")).unwrap(), "a\n");
        assert!(d.join("b.txt").exists());
        discard(&d, ".").unwrap();
        assert!(!d.join("b.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn revert_lands_below_the_working_copy_and_undo_takes_it_back() {
        let Some(d) = colocated("jj-revert") else { return };
        let hash = git_in(&d, &["rev-parse", "HEAD"]);
        revert(&d, &hash).unwrap();
        assert!(desc(&d, "@-").starts_with("Revert \"one\""), "{}", desc(&d, "@-"));
        assert!(!d.join("a.txt").exists());
        let said = undo(&d).unwrap();
        assert!(!said.is_empty());
        assert_eq!(desc(&d, "@-"), "one");
        assert!(d.join("a.txt").exists());
        assert!(revert(&d, "-x").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn bookmarks_create_on_the_right_change_rename_and_delete() {
        let Some(d) = colocated("jj-bookmarks") else { return };
        // On @, whether or not it has edits yet: the next commit is the branch's.
        branch_create(&d, "feat").unwrap();
        assert_eq!(jj_read(&d, &["log", "-r", "feat & @", "--no-graph", "-T", "\"at\""]), "at");
        std::fs::write(d.join("c.txt"), "c\n").unwrap();
        commit(&d, "on feat", false, &[]).unwrap();
        assert_eq!(desc(&d, "feat"), "on feat");
        std::fs::write(d.join("c.txt"), "c2\n").unwrap();
        branch_create(&d, "wip").unwrap();
        let at = jj_read(&d, &["log", "-r", "@", "--no-graph", "-T", "commit_id"]);
        let wip = jj_read(&d, &["log", "-r", "wip", "--no-graph", "-T", "commit_id"]);
        assert_eq!(at, wip);
        branch_rename(&d, "feat", "feature").unwrap();
        let list = jj_read(&d, &["bookmark", "list", "-T", r#"name ++ "\n""#]);
        assert!(list.lines().any(|l| l == "feature") && !list.lines().any(|l| l == "feat"), "{list}");
        branch_delete(&d, "feature").unwrap();
        let list = jj_read(&d, &["bookmark", "list", "-T", r#"name ++ "\n""#]);
        assert!(!list.contains("feature"), "{list}");
        assert!(branch_create(&d, "-f").is_err());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn push_without_a_bookmark_asks_for_one_and_checks_the_name() {
        let Some(d) = colocated("jj-push") else { return };
        // A local bare remote: nothing leaves this machine.
        let bare = scratch("jj-push-remote");
        git_in(&bare, &["init", "-q", "--bare"]);
        git_in(&d, &["remote", "add", "origin", &bare.to_string_lossy()]);
        git_in(&d, &["config", "devkit.mainPinned", "main"]);
        let err = push(&d, None).unwrap_err().to_string();
        assert_eq!(err, NEEDS_BOOKMARK);
        let err = push(&d, Some("main")).unwrap_err().to_string();
        assert!(err.contains("integration branch"), "{err}");
        let err = push(&d, Some("worktree-x")).unwrap_err().to_string();
        assert!(err.contains("worktree-"), "{err}");
        // Neither refusal created anything.
        assert_eq!(jj_read(&d, &["bookmark", "list", "-T", r#"name ++ "\n""#]), "");
        // A good name is made on @- and pushed to the bare remote.
        assert_eq!(push(&d, Some("feat/x")).unwrap(), Pushed::Direct { fallback: false });
        let head = git_in(&d, &["rev-parse", "HEAD"]);
        assert_eq!(git_in(&bare, &["rev-parse", "refs/heads/feat/x"]), head);
        // Again: @- has its bookmark now, so a plain push works.
        push(&d, None).unwrap();
        let _ = std::fs::remove_dir_all(&d);
        let _ = std::fs::remove_dir_all(&bare);
    }

    #[test]
    fn a_workspace_is_added_without_a_branch_and_forgotten() {
        let Some(d) = colocated("jj-workspace") else { return };
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        let made = create_workspace(&d, "Fix the parser!").unwrap();
        assert_eq!(made.name, "fix-the-parser");
        assert_eq!(made.branch, "");
        let ws = PathBuf::from(&made.path);
        assert!(ws.join(".jj").is_dir() && ws.join(".git").exists(), "{}", made.path);
        assert!(ws.join("a.txt").exists());
        // Started on main; no hut/ branch.
        let parent = jj_read(&ws, &["log", "-r", "@-", "--no-graph", "-T", r#"local_bookmarks.map(|b| b.name()).join(" ")"#]);
        assert_eq!(parent, "main");
        assert_eq!(git_in(&d, &["branch", "--list", "hut/*"]), "");
        let exclude = std::fs::read_to_string(d.join(".git/info/exclude")).unwrap();
        assert!(exclude.lines().any(|l| l == "/.worktrees/"), "{exclude}");
        assert!(exclude.lines().any(|l| l == "/.claude/worktrees/"), "{exclude}");
        assert!(workspaces(&d).iter().any(|(n, _)| n == "fix-the-parser"));
        // A second one with the same name is numbered.
        let again = create_workspace(&d, "fix the parser").unwrap();
        assert_eq!(again.name, "fix-the-parser-1");
        // Dirty: refused without force.
        std::fs::write(ws.join("dirty.txt"), "x\n").unwrap();
        let err = remove_workspace(&d, &made.path, false).unwrap_err().to_string();
        assert!(err.contains("use --force"), "{err}");
        assert!(ws.exists());
        let gone = remove_workspace(&d, &made.path, true).unwrap();
        assert_eq!(gone, RemovedWorktree { branch: None, branch_deleted: false });
        assert!(!ws.exists());
        assert!(!workspaces(&d).iter().any(|(n, _)| n == "fix-the-parser"));
        remove_workspace(&d, &again.path, false).unwrap();
        // The exclude lines aren't duplicated by a second add.
        let exclude = std::fs::read_to_string(d.join(".git/info/exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|l| *l == "/.worktrees/").count(), 1);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn pull_rebases_the_stack_onto_the_moved_remote_bookmark() {
        let Some(d) = colocated("jj-pull") else { return };
        let bare = scratch("jj-pull-remote");
        git_in(&bare, &["init", "-q", "--bare"]);
        jj_in(&d, &["git", "remote", "add", "origin", &bare.to_string_lossy()]);
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        // Publish main to the bare remote with git (a test-only write).
        git_in(&d, &["push", "-q", "origin", "refs/heads/main:refs/heads/main"]);
        jj_in(&d, &["git", "fetch"]);
        jj_in(&d, &["bookmark", "track", "main@origin"]);
        // Nothing moved yet.
        assert_eq!(pull(&d).unwrap(), "Already up to date");
        // Someone else pushes to main.
        let other = scratch("jj-pull-other");
        git_in(&other, &["clone", "-q", &bare.to_string_lossy(), "."]);
        std::fs::write(other.join("z.txt"), "z\n").unwrap();
        git_in(&other, &["add", "z.txt"]);
        git_in(&other, &["commit", "-q", "-m", "upstream"]);
        git_in(&other, &["push", "-q", "origin", "HEAD:main"]);
        // Local work on top of main.
        std::fs::write(d.join("w.txt"), "w\n").unwrap();
        jj_in(&d, &["commit", "-m", "mine"]);
        let said = pull(&d).unwrap();
        assert_eq!(said, "Pulled 1 commit from main");
        assert_eq!(desc(&d, "@-"), "mine");
        assert_eq!(desc(&d, "@--"), "upstream");
        assert!(d.join("z.txt").exists());
        for p in [&d, &bare, &other] {
            let _ = std::fs::remove_dir_all(p);
        }
    }
}
