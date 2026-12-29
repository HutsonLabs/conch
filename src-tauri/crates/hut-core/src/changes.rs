// changes: the Changes panel's data and actions in a jj workspace.
//
// The panel shows the stack (`base..@`, each change with its files), the
// operation log, and the repo's other jj workspaces. [`list`] reads all of
// it and always passes `--ignore-working-copy`: the panel refreshes on every
// status event, and a read that snapshotted would add an operation, which
// would be another status event. The live files of `@` come from the git
// status snapshot instead.
//
// [`act`] is every edit of the stack. A change is named by its change id
// only ([`change_rev`]: letters k to z, so nothing a revset could read as an
// operator or an option), must be one of this workspace's stack, and jj
// itself refuses an immutable one (`--ignore-immutable` is never passed).

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::branches::{self, Base, Branch};
use crate::conflicts::Settled;
use crate::jj::{fileset, first_line, jj, quote};
use crate::pick::{self, Pick};
use crate::vcs;
use crate::CoreError;

/// The most changes one read lists: a repo with no remote trunk can have its
/// whole history above the base.
pub const MAX_STACK: usize = 60;

/// The most files listed per change (`more_files` counts the rest).
pub const MAX_FILES: usize = 400;

/// The operations the timeline shows.
pub const MAX_OPS: usize = 30;

/// How [`Action::Undo`]'s refusal starts when the operation to undo is jj's
/// snapshot of file edits: the UI matches it, asks, and sends `edits: true`.
pub const UNDO_EDITS: &str = "Undo would take back file edits";

/// The refusal of a write drawn from a version of a commit that isn't its
/// newest any more. The UI matches it and shows the new one.
pub const MOVED: &str = "This commit changed; showing the new version";

// --- what the panel shows ------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct ChangeFile {
    /// jj's status letter: A, M, D, R or C.
    pub status: String,
    pub path: String,
}

/// One change of the stack.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub change: String,
    pub commit: String,
    pub description: String,
    pub parents: Vec<String>,
    pub empty: bool,
    pub conflict: bool,
    pub immutable: bool,
    pub divergent: bool,
    /// This workspace's `@`.
    pub current: bool,
    pub files: Vec<ChangeFile>,
    pub more_files: usize,
    /// The paths with conflicts.
    pub conflicts: Vec<String>,
    /// The local bookmarks on it.
    pub bookmarks: Vec<String>,
    /// Some remote branch has it.
    pub pushed: bool,
    /// How far its review has got, once it has marks or notes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<crate::review::Summary>,
}

/// One operation of the log.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Operation {
    pub id: String,
    pub description: String,
    /// When it started, RFC 3339.
    pub time: String,
    /// jj's own snapshot of file edits.
    pub snapshot: bool,
    /// The workspace it ran in.
    pub workspace: String,
}

/// One of the repo's other jj workspaces.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Lane {
    pub name: String,
    pub root: String,
    /// The bookmark it lands on; None for one that isn't under
    /// `.worktrees/` (the main checkout), which can't land.
    pub target: Option<String>,
    /// Non-empty changes not in the target yet, as of its last snapshot.
    pub pending: usize,
    pub conflict: bool,
    /// Its top non-empty change's first line.
    pub subject: String,
    /// The files its pending changes touch, for the panel's overlap marks.
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub workspace: String,
    /// What the stack sits on, for its last row: "main", "trunk".
    pub base: String,
    /// `@` first.
    pub stack: Vec<Change>,
    pub truncated: bool,
    /// The newest first.
    pub ops: Vec<Operation>,
    pub workspaces: Vec<Lane>,
    /// The stack's branches, the top one first (`crate::branches`).
    pub branches: Vec<Branch>,
    /// The branch under the stack.
    pub under: Base,
    /// The host `origin` is on; None without a remote.
    pub remote: Option<String>,
    /// The steps undo takes back, in words, the next one first.
    pub undo: Vec<String>,
    /// The operation each of those steps ended at, for [`Action::GoBack`].
    pub undo_ops: Vec<String>,
}

// --- reads -----------------------------------------------------------------------------

/// A read: jj's stdout, its error on failure, never a snapshot.
fn read(path: &Path, args: &[&str]) -> Result<String, CoreError> {
    let mut all = vec!["--ignore-working-copy"];
    all.extend_from_slice(args);
    jj(path, &all).map(|o| o.stdout)
}

/// A stack row as one JSON array per line.
const TEMPLATE: &str = r#""[" ++ separate(",",
  stringify(change_id).escape_json(),
  stringify(commit_id).escape_json(),
  description.escape_json(),
  "[" ++ parents.map(|p| stringify(p.change_id()).escape_json()).join(",") ++ "]",
  if(empty, "true", "false"),
  if(conflict, "true", "false"),
  if(immutable, "true", "false"),
  if(divergent, "true", "false"),
  if(current_working_copy, "true", "false"),
  "[" ++ self.diff().files().map(|f| "[" ++ stringify(f.status_char()).escape_json() ++ "," ++ stringify(f.path()).escape_json() ++ "]").join(",") ++ "]",
  "[" ++ self.conflicted_files().map(|f| stringify(f.path()).escape_json()).join(",") ++ "]",
  "[" ++ local_bookmarks.map(|b| stringify(b.name()).escape_json()).join(",") ++ "]",
  if(self.contained_in("::remote_bookmarks()"), "true", "false"),
) ++ "]\n""#;

type Row =
    (String, String, String, Vec<String>, bool, bool, bool, bool, bool, Vec<(String, String)>, Vec<String>, Vec<String>, bool);

/// [`TEMPLATE`]'s output → changes; a line that doesn't parse is an error
/// rather than a change missing from the stack.
fn parse_stack(out: &str) -> Result<Vec<Change>, CoreError> {
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let r: Row = serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj log printed an unexpected line: {e}")))?;
            let total = r.9.len();
            Ok(Change {
                change: r.0,
                commit: r.1,
                description: r.2.trim_end().to_string(),
                parents: r.3,
                empty: r.4,
                conflict: r.5,
                immutable: r.6,
                divergent: r.7,
                current: r.8,
                files: r.9.into_iter().take(MAX_FILES).map(|(status, path)| ChangeFile { status, path }).collect(),
                more_files: total.saturating_sub(MAX_FILES),
                conflicts: r.10,
                bookmarks: r.11,
                pushed: r.12,
                review: None,
            })
        })
        .collect()
}

/// `jj op log`'s `json(self)` lines → operations.
fn parse_ops(out: &str) -> Vec<Operation> {
    out.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .map(|v| operation(&v))
        .collect()
}

/// One operation as jj's `json(self)` writes it.
pub(crate) fn operation(v: &Value) -> Operation {
    let s = |k: &str| v[k].as_str().unwrap_or("").to_string();
    Operation {
        id: s("id"),
        description: s("description").lines().next().unwrap_or("").to_string(),
        time: v["time"]["start"].as_str().unwrap_or("").to_string(),
        snapshot: v["is_snapshot"].as_bool().unwrap_or(false),
        workspace: s("workspace_name"),
    }
}

/// The jj workspace root `path` is in.
pub(crate) fn root_of(path: &Path) -> Result<std::path::PathBuf, CoreError> {
    match vcs::access(path) {
        vcs::Access::Jj => vcs::workspace_root(path).ok_or_else(|| CoreError::Refused("not a jj workspace".into())),
        vcs::Access::NeedsJj => Err(CoreError::Refused(vcs::NEEDS_JJ.into())),
        _ => Err(CoreError::Refused(format!("{} is not a jj workspace", path.display()))),
    }
}

/// A bookmark as a revset that is empty, not an error, where it's missing.
fn bookmark(name: &str) -> String {
    format!("bookmarks(exact:{})", quote(name))
}

/// Where a workspace's stack starts, and what to call it. The remote trunk
/// (the local integration branch in a repo with no remote); a workspace
/// that lands somewhere also leaves out what its target already has.
pub(crate) fn base_of(root: &Path) -> (String, String) {
    let main = vcs::integration_branch(root);
    let trunk = format!("coalesce(trunk() ~ root(), {}, root())", bookmark(&main));
    if lands(root) {
        let target = crate::land::target_of(root).0;
        return (format!("({trunk} | {})", bookmark(&target)), target);
    }
    (trunk, main)
}

/// Whether the workspace at `root` is one that lands (under `.worktrees/`).
fn lands(root: &Path) -> bool {
    root.join(".git").is_file() && crate::land::in_worktrees_dir(root)
}

/// Everything the panel shows for the workspace `path` is in.
pub fn list(path: &Path) -> Result<Changes, CoreError> {
    let root = root_of(path)?;
    let (base, label) = base_of(&root);
    let limit = (MAX_STACK + 1).to_string();
    let ops = MAX_OPS.to_string();
    let revset = format!("{base}..@");
    // Three independent reads of one repo.
    let (stack, ops, lanes) = std::thread::scope(|s| {
        let stack = s.spawn(|| read(&root, &["log", "--no-graph", "-n", &limit, "-r", &revset, "-T", TEMPLATE]));
        let ops = s.spawn(|| read(&root, &["op", "log", "--no-graph", "-n", &ops, "-T", r#"json(self) ++ "\n""#]));
        let lanes = lanes(&root);
        (stack.join(), ops.join(), lanes)
    });
    let gone = || CoreError::Git("reading the stack failed".into());
    let mut stack = parse_stack(&stack.map_err(|_| gone())??)?;
    let truncated = stack.len() > MAX_STACK;
    stack.truncate(MAX_STACK);
    let ids: Vec<(&str, &str)> = stack.iter().map(|c| (c.change.as_str(), c.commit.as_str())).collect();
    let mut reviews = crate::review::summaries(&root, &ids);
    for c in &mut stack {
        c.review = reviews.remove(&c.change);
    }
    let (workspace, workspaces) = lanes?;
    let (branches, under) = branches::describe(&root, &stack, &label);
    let undo = branches::undoable(&root);
    Ok(Changes {
        workspace,
        base: label,
        stack,
        truncated,
        ops: parse_ops(&ops.map_err(|_| gone())??),
        workspaces,
        branches,
        under,
        remote: branches::remote_host(&root),
        undo: undo.iter().map(|s| s.label.clone()).collect(),
        undo_ops: undo.into_iter().map(|s| s.after).collect(),
    })
}

/// The stack as it is on disk now: a read that snapshots first.
pub(crate) fn stack_rows(root: &Path) -> Result<Vec<Change>, CoreError> {
    let (base, _) = base_of(root);
    let o = jj(root, &["log", "--no-graph", "-r", &format!("{base}..@"), "-T", TEMPLATE])?;
    parse_stack(&o.stdout)
}

/// This workspace's name, and the others with what each has pending. One
/// `jj log` covers every workspace on the integration branch; one more runs
/// per workspace pinned to a target of its own.
fn lanes(root: &Path) -> Result<(String, Vec<Lane>), CoreError> {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let here = real(root);
    let main = vcs::integration_branch(root);
    let out = read(root, &["workspace", "list", "-T", r#"name ++ "\t" ++ if(root, root) ++ "\n""#])?;
    let (mut name, mut lanes) = (String::new(), Vec::new());
    for (n, dir) in out.lines().filter_map(|l| l.split_once('\t')) {
        let dir_path = Path::new(dir);
        if !dir.is_empty() && real(dir_path) == here {
            name = n.to_string();
        } else if !dir.is_empty() && dir_path.is_dir() {
            let target = lands(dir_path).then(|| crate::land::target_of(dir_path).0);
            lanes.push(Lane { name: n.into(), root: dir.into(), target, pending: 0, conflict: false, subject: String::new(), files: Vec::new() });
        }
    }
    let shared = |l: &Lane| l.target.as_deref().is_none_or(|t| t == main);
    let trunk = format!("coalesce(trunk() ~ root(), {}, root())", bookmark(&main));
    let base = format!("({trunk} | {})", bookmark(&main));
    let names: Vec<String> = lanes.iter().filter(|l| shared(l)).map(|l| at(&l.name)).collect();
    let mut rows = Vec::new();
    if !names.is_empty() {
        rows = pending_rows(root, &format!("{base}..({})", names.join(" | ")))?;
    }
    for lane in &mut lanes {
        let own;
        let from = if shared(lane) {
            &rows
        } else {
            let target = bookmark(lane.target.as_deref().unwrap_or(&main));
            own = pending_rows(root, &format!("({trunk} | {target})..{}", at(&lane.name)))?;
            &own
        };
        let mine = below(from, &lane.name);
        lane.pending = mine.iter().filter(|r| !r.empty).count();
        lane.conflict = mine.iter().any(|r| r.conflict);
        lane.files = mine.iter().flat_map(|r| r.files.iter().cloned()).take(MAX_FILES).collect();
        lane.subject = mine.iter().find(|r| !r.empty).map(|r| r.subject.clone()).unwrap_or_default();
    }
    lanes.sort_by(|a, b| (b.pending > 0).cmp(&(a.pending > 0)).then_with(|| a.name.cmp(&b.name)));
    Ok((name, lanes))
}

/// The name of the workspace at `root`.
pub(crate) fn workspace_name(root: &Path) -> Result<String, CoreError> {
    let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let here = real(root);
    let out = read(root, &["workspace", "list", "-T", r#"name ++ "\t" ++ if(root, root) ++ "\n""#])?;
    let name = out.lines().filter_map(|l| l.split_once('\t')).find(|(_, dir)| !dir.is_empty() && real(Path::new(dir)) == here);
    name.map(|(n, _)| n.to_string()).ok_or_else(|| CoreError::Git("jj doesn't list this checkout".into()))
}

/// A workspace's working copy, as a revset.
fn at(workspace: &str) -> String {
    format!("{}@", quote(workspace))
}

/// A change some workspace has pending.
#[derive(Debug, Deserialize)]
struct Pending {
    commit: String,
    parents: Vec<String>,
    empty: bool,
    conflict: bool,
    subject: String,
    /// The workspaces whose `@` this is.
    at: Vec<String>,
    files: Vec<String>,
}

fn pending_rows(root: &Path, revset: &str) -> Result<Vec<Pending>, CoreError> {
    let template = r#""{\"commit\":" ++ stringify(commit_id).escape_json()
      ++ ",\"parents\":[" ++ parents.map(|p| stringify(p.commit_id()).escape_json()).join(",")
      ++ "],\"empty\":" ++ if(empty, "true", "false")
      ++ ",\"conflict\":" ++ if(conflict, "true", "false")
      ++ ",\"subject\":" ++ description.first_line().escape_json()
      ++ ",\"at\":[" ++ working_copies.map(|w| stringify(w.name()).escape_json()).join(",")
      ++ "],\"files\":[" ++ self.diff().files().map(|f| stringify(f.path()).escape_json()).join(",") ++ "]}\n""#;
    let out = read(root, &["log", "--no-graph", "-n", "2000", "-r", revset, "-T", template])?;
    out.lines()
        .map(|l| serde_json::from_str(l).map_err(|e| CoreError::Git(format!("jj log printed an unexpected line: {e}"))))
        .collect()
}

/// The rows `workspace`'s `@` reaches (itself included), newest first.
/// `rows` is in jj's order: children before parents.
fn below<'a>(rows: &'a [Pending], workspace: &str) -> Vec<&'a Pending> {
    let mut want = std::collections::HashSet::new();
    let mut out = Vec::new();
    for r in rows {
        if r.at.iter().any(|w| w == workspace) || want.contains(r.commit.as_str()) {
            want.extend(r.parents.iter().map(String::as_str));
            out.push(r);
        }
    }
    out
}

/// One change's diff in git's format, whole or for one file. `path` stays
/// unsnapshotted; the working copy's live diff is `git_file_diff`'s.
pub fn diff(path: &Path, change: &str, file: Option<&str>) -> Result<String, CoreError> {
    let root = root_of(path)?;
    let rev = change_rev(change)?;
    let mut args = vec!["diff", "--git", "-r", &rev];
    let fs;
    if let Some(f) = file {
        fs = checked_fileset(f)?;
        args.extend(["--", &fs]);
    }
    read(&root, &args)
}

// --- actions -----------------------------------------------------------------------------

/// Where a change moves in the stack.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Dir {
    Up,
    Down,
}

/// One edit of the stack, as the `jj_change` command takes it.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Action {
    /// Start a new empty change on top of `@`.
    New,
    Describe { change: String, message: String },
    /// Fold a change into `into` (its parent when absent). The destination
    /// keeps its description unless `message` replaces it; a destination
    /// with none takes the folded change's.
    Squash { change: String, #[serde(default)] into: Option<String>, #[serde(default)] message: Option<String> },
    /// Move files between changes; both keep their descriptions, and the
    /// source stays even when nothing is left in it. With `picks`, some of
    /// its hunks or lines instead ([`crate::pick`]), as they were in the
    /// version `commit`.
    Move {
        change: String,
        into: String,
        #[serde(default)]
        files: Vec<String>,
        #[serde(default)]
        picks: Option<Vec<Pick>>,
        #[serde(default)]
        commit: Option<String>,
    },
    /// Move each of `change`'s hunks into the change that last touched it.
    Absorb { change: String },
    /// Put `files` in a change of their own, described `message`, below the
    /// rest; or `picks`, as in `Move`.
    Split {
        change: String,
        #[serde(default)]
        files: Vec<String>,
        message: String,
        #[serde(default)]
        picks: Option<Vec<Pick>>,
        #[serde(default)]
        commit: Option<String>,
    },
    Reorder { change: String, dir: Dir },
    /// Settle the conflicts of file `path` in `change`
    /// ([`crate::conflicts`]), as they were in the version `commit`.
    Resolve { change: String, commit: String, path: String, how: Settled },
    /// Keep one of the versions a commit has at once and drop the others
    /// ([`crate::versions::keep`]), all named by commit id.
    KeepVersion { change: String, keep: String, drop: Vec<String> },
    /// Put the files of an earlier version of `change` back into it
    /// ([`crate::versions`]); `commit` is the version that was on screen.
    RestoreVersion { change: String, commit: String, version: String },
    Abandon { change: String },
    /// Commit the working copy, or only `files` of it, on the branch you're on.
    Commit { message: String, #[serde(default)] files: Vec<String> },
    /// Fold the working copy, or only `files` of it, into a commit of the
    /// stack (the last one when absent), which keeps its message.
    Amend { #[serde(default)] into: Option<String>, #[serde(default)] files: Vec<String> },
    /// Merge the stack's lowest branch into main (`branches::merge`).
    Merge { branch: String },
    /// Undo the last step taken here ([`undo`]). `edits`: also when that takes
    /// file edits back off the disk ([`UNDO_EDITS`]).
    Undo { #[serde(default)] edits: bool },
    /// Put the repo back to operation `to`, if `newest` is still the last one
    /// ([`crate::go_back`]).
    GoBack { to: String, newest: String },
}

/// A change id as a revset. Only jj's own alphabet passes, at least eight
/// letters of it.
pub(crate) fn change_rev(id: &str) -> Result<String, CoreError> {
    if (8..=64).contains(&id.len()) && id.bytes().all(|b| (b'k'..=b'z').contains(&b)) {
        Ok(format!("change_id({})", quote(id)))
    } else {
        Err(CoreError::Refused(format!("not a change id: {id:?}")))
    }
}

/// A repo-relative path as a fileset: the whole repo, an absolute path or
/// one that climbs out is refused.
fn checked_fileset(file: &str) -> Result<String, CoreError> {
    let rel = file.trim_end_matches('/');
    if rel.is_empty() || rel.starts_with('/') || rel.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return Err(CoreError::Refused(format!("not a path in this repo: {file:?}")));
    }
    Ok(fileset(rel))
}

fn checked_filesets(files: &[String]) -> Result<Vec<String>, CoreError> {
    if files.is_empty() {
        return Err(CoreError::Refused("no files chosen".into()));
    }
    files.iter().map(|f| checked_fileset(f)).collect()
}

/// The stack's changes by id, to check an action against.
struct Stack {
    root: std::path::PathBuf,
    rows: Vec<Change>,
}

impl Stack {
    /// The stack as it is on disk now: the read snapshots first, so an
    /// action sees the edits made since the panel was drawn.
    fn load(root: &Path) -> Result<Stack, CoreError> {
        Ok(Stack { root: root.to_path_buf(), rows: stack_rows(root)? })
    }

    /// `id`'s revset, once it names one change of this stack. An immutable
    /// change passes: jj's own refusal says more than one of ours.
    fn rev(&self, id: &str) -> Result<String, CoreError> {
        let rev = change_rev(id)?;
        let hits = self.rows.iter().filter(|c| c.change.starts_with(id)).count();
        if hits == 1 {
            if self.rows.iter().any(|c| c.change.starts_with(id) && c.divergent) {
                return Err(CoreError::Refused(format!(
                    "commit {} has two versions: choose the one to keep first",
                    short(id)
                )));
            }
            return Ok(rev);
        }
        let immutable = read(&self.root, &["log", "--no-graph", "-r", &rev, "-T", r#"if(immutable, "1")"#])?;
        if immutable == "1" {
            return Ok(rev);
        }
        Err(CoreError::Refused(format!("change {} is not in this workspace's stack", short(id))))
    }

    /// After a part of `from` went to `to`: its marks and notes go too.
    fn follow(&self, from: &str, to: &str) {
        if let (Some(from), Some(to)) = (self.get(from), self.get(to)) {
            crate::review::follow(&self.root, &from.change, &to.change);
        }
    }

    /// [`Stack::follow`] after a split: the rest of `id` is the one commit
    /// this stack didn't have.
    fn follow_split(&self, id: &str) {
        let (base, _) = base_of(&self.root);
        let args = ["log", "--no-graph", "-r", &format!("{base}..@"), "-T", r#"change_id ++ "\n""#];
        let Ok(now) = read(&self.root, &args) else { return };
        let new: Vec<&str> = now.lines().filter(|c| self.get(c).is_none()).collect();
        if let (Some(from), [rest]) = (self.get(id), new.as_slice()) {
            crate::review::follow(&self.root, &from.change, rest);
        }
    }

    fn get(&self, id: &str) -> Option<&Change> {
        self.rows.iter().find(|c| c.change.starts_with(id))
    }
}

pub(crate) fn short(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

/// Run one [`Action`] in the workspace `path` is in; jj's first line about
/// what it did.
pub fn act(path: &Path, action: &Action) -> Result<String, CoreError> {
    let root = root_of(path)?;
    let label = match action {
        // These are steps of their own already.
        Action::Undo { .. } | Action::GoBack { .. } | Action::Commit { .. } | Action::Merge { .. } => return step(&root, action),
        Action::New => "Started a new commit",
        Action::Describe { .. } => "Reworded a commit",
        Action::Squash { .. } => "Squashed a commit",
        Action::Move { .. } => "Moved files between commits",
        Action::Absorb { .. } => "Sorted edits into their commits",
        Action::Split { .. } => "Split a commit",
        Action::Reorder { .. } => "Moved a commit",
        Action::Abandon { .. } => "Dropped a commit",
        Action::Resolve { .. } => "Fixed a conflict",
        Action::KeepVersion { .. } => "Kept one of two versions",
        Action::RestoreVersion { .. } => "Put an earlier version of a commit back",
        Action::Amend { into: None, .. } => "Amended the last commit",
        Action::Amend { .. } => "Added edits to a commit",
    };
    let moves = matches!(
        action,
        Action::Squash { .. } | Action::Split { .. } | Action::Reorder { .. } | Action::Abandon { .. }
    );
    branches::grouped(&root, label, || {
        let rows = if moves { stack_rows(&root)? } else { Vec::new() };
        let before = if moves { branches::segments(&root, &rows) } else { Vec::new() };
        let said = step(&root, action)?;
        if moves {
            branches::settle(&root, &rows, &before)?;
        }
        Ok(said)
    })
}

fn step(root: &Path, action: &Action) -> Result<String, CoreError> {
    let run = |args: &[&str], done: &str| jj(root, args).map(|o| first_line(&o, done));
    match action {
        Action::New => run(&["new"], "New change").map(|_| "New change".into()),
        Action::Undo { edits } => undo(root, *edits),
        Action::GoBack { to, newest } => crate::go_back::go(root, to, newest),
        Action::Describe { change, message } => {
            let rev = Stack::load(root)?.rev(change)?;
            run(&["describe", &rev, &format!("--message={}", message.trim())], "Described").map(|_| "Described".into())
        }
        Action::Squash { change, into, message } => {
            let stack = Stack::load(root)?;
            let from = stack.rev(change)?;
            let into = match into {
                Some(i) => i.clone(),
                None => only_parent(&stack, change)?,
            };
            if same(change, &into) {
                return Err(CoreError::Refused("a change can't be squashed into itself".into()));
            }
            let to = stack.rev(&into)?;
            let described = |id: &str| stack.get(id).map(|c| c.description.clone()).unwrap_or_default();
            let msg = message.clone().or_else(|| described(&into).is_empty().then(|| described(change)));
            let msg = msg.map(|m| format!("--message={}", m.trim()));
            let how = msg.as_deref().unwrap_or("--use-destination-message");
            run(&["squash", "--from", &from, "--into", &to, how], "Squashed")?;
            stack.follow(change, &into);
            Ok(format!("Squashed into {}", short(&into)))
        }
        Action::Move { change, into, files, picks, commit } => {
            if same(change, into) {
                return Err(CoreError::Refused("those files are already in that change".into()));
            }
            if let Some(picks) = picks {
                let stack = Stack::load(root)?;
                let (from, to) = (stack.rev(change)?, stack.rev(into)?);
                let ready = pick::prepare(root, change, commit.as_deref(), picks)?;
                ready.run(root, &["squash", "--from", &from, "--into", &to, "--use-destination-message", "--keep-emptied"], None)?;
                stack.follow(change, into);
                return Ok("Moved".into());
            }
            let sets = checked_filesets(files)?;
            let stack = Stack::load(root)?;
            let (from, to) = (stack.rev(change)?, stack.rev(into)?);
            let mut args =
                vec!["squash", "--from", &from, "--into", &to, "--use-destination-message", "--keep-emptied", "--"];
            args.extend(sets.iter().map(String::as_str));
            run(&args, "Moved")?;
            stack.follow(change, into);
            Ok(match files.as_slice() {
                [one] => format!("Moved {one} to {}", short(into)),
                many => format!("Moved {} files to {}", many.len(), short(into)),
            })
        }
        Action::Absorb { change } => {
            let rev = Stack::load(root)?.rev(change)?;
            run(&["absorb", "--from", &rev], "Nothing to absorb")
        }
        Action::Split { change, message, picks: Some(picks), commit, .. } => {
            let stack = Stack::load(root)?;
            let rev = stack.rev(change)?;
            let ready = pick::prepare(root, change, commit.as_deref(), picks)?;
            // The chosen part keeps the change id.
            ready.run(root, &["split", "-r", &rev, &format!("--message={}", message.trim())], Some(&rev))?;
            stack.follow_split(change);
            Ok("Split".into())
        }
        Action::Split { change, files, message, .. } => {
            let sets = checked_filesets(files)?;
            let stack = Stack::load(root)?;
            let rev = stack.rev(change)?;
            if let Some(c) = stack.get(change) {
                let chosen = |p: &str| files.iter().any(|f| f == p || p.starts_with(&format!("{}/", f.trim_end_matches('/'))));
                if c.more_files == 0 && c.files.iter().all(|f| chosen(&f.path)) {
                    return Err(CoreError::Refused("leave at least one file behind: splitting all of them splits nothing".into()));
                }
                if !c.files.iter().any(|f| chosen(&f.path)) && c.more_files == 0 {
                    return Err(CoreError::Refused(format!("change {} doesn't touch those files", short(change))));
                }
            }
            let msg = format!("--message={}", message.trim());
            let mut args = vec!["split", "-r", &rev, &msg, "--"];
            args.extend(sets.iter().map(String::as_str));
            run(&args, "Split")?;
            stack.follow_split(change);
            Ok("Split".into())
        }
        Action::Reorder { change, dir } => {
            let stack = Stack::load(root)?;
            let rev = stack.rev(change)?;
            let (flag, next) = neighbor(&stack, change, *dir)?;
            let next = stack.rev(&next)?;
            run(&["rebase", "-r", &rev, flag, &next], "Moved").map(|_| {
                format!("Moved {} {}", short(change), if *dir == Dir::Up { "up" } else { "down" })
            })
        }
        Action::Commit { message, files } => {
            for f in files {
                checked_fileset(f)?;
            }
            crate::jj::commit(root, message, false, files)
        }
        Action::Amend { into, files } => {
            let sets = files.iter().map(|f| checked_fileset(f)).collect::<Result<Vec<_>, _>>()?;
            let stack = Stack::load(root)?;
            let last = stack.rows.iter().find(|c| !c.current).map(|c| c.change.clone());
            let Some(into) = into.clone().or(last) else {
                return Err(CoreError::Refused("there is no commit to add to yet".into()));
            };
            let to = stack.rev(&into)?;
            if stack.get(&into).is_some_and(|c| c.current) {
                return Err(CoreError::Refused("those edits aren't committed yet".into()));
            }
            let mut args = vec!["squash", "--from", "@", "--into", &to, "--use-destination-message"];
            if !sets.is_empty() {
                args.push("--");
                args.extend(sets.iter().map(String::as_str));
            }
            run(&args, "Amended")?;
            if let Some(at) = stack.rows.iter().find(|c| c.current) {
                stack.follow(&at.change, &into);
            }
            Ok("Amended".into())
        }
        Action::Merge { branch } => branches::merge(root, branch),
        Action::Resolve { change, commit, path, how } => {
            let rev = Stack::load(root)?.rev(change)?;
            crate::conflicts::settle(root, change, &rev, commit, path, how)
        }
        Action::KeepVersion { change, keep, drop } => {
            // Record the files first, as Stack::load does for the others.
            jj(root, &["log", "--no-graph", "-r", "@", "-T", ""])?;
            crate::versions::keep(root, change, keep, drop)
        }
        Action::RestoreVersion { change, commit, version } => {
            let rev = Stack::load(root)?.rev(change)?;
            crate::versions::restore(root, change, &rev, commit, version)
        }
        Action::Abandon { change } => {
            let rev = Stack::load(root)?.rev(change)?;
            run(&["abandon", "--retain-bookmarks", &rev], "Abandoned").map(|_| format!("Abandoned {}", short(change)))
        }
    }
}

/// Whether two ids (either may be a prefix) name the same change.
fn same(a: &str, b: &str) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn only_parent(stack: &Stack, id: &str) -> Result<String, CoreError> {
    match stack.get(id).map(|c| c.parents.as_slice()) {
        Some([one]) => Ok(one.clone()),
        // Immutable (it isn't in the stack): any parent does, jj refuses.
        None => Err(CoreError::Refused(format!("change {} is not in this workspace's stack", short(id)))),
        Some(_) => Err(CoreError::Refused("a merge has several parents: pick the change to squash into".into())),
    }
}

/// `jj rebase -r X`'s flag and other change for one step in `dir`. `@` stays
/// on top: it is the change the files on disk belong to.
fn neighbor(stack: &Stack, id: &str, dir: Dir) -> Result<(&'static str, String), CoreError> {
    let refuse = |m: &str| Err(CoreError::Refused(m.into()));
    let Some(me) = stack.get(id) else { return refuse("an immutable change can't move") };
    if me.current {
        return refuse("the working-copy change stays on top");
    }
    match dir {
        Dir::Up => {
            let above: Vec<&Change> = stack.rows.iter().filter(|c| c.parents.contains(&me.change)).collect();
            match above.as_slice() {
                [c] if c.current => refuse("already right below the working-copy change"),
                [c] => Ok(("--insert-after", c.change.clone())),
                _ => refuse("the stack branches here: rebase it in a terminal"),
            }
        }
        Dir::Down => match me.parents.as_slice() {
            [p] => match stack.get(p) {
                Some(c) => Ok(("--insert-before", c.change.clone())),
                None => refuse("already at the bottom of the stack"),
            },
            _ => refuse("a merge can't move down: rebase it in a terminal"),
        },
    }
}

/// How jj names an operation that went back to an earlier one.
pub(crate) const RESTORES: [&str; 3] =
    ["restore to operation ", "undo: restore to operation ", "redo: restore to operation "];

/// How [`Action::Undo`]'s refusal at a push starts.
pub const UNDO_PUSH: &str = "The last step was a push";

/// The operations, newest first, from `at` back.
fn ops_from(root: &Path, at: &str, n: usize) -> Result<Vec<Operation>, CoreError> {
    let n = n.to_string();
    let args = ["op", "log", "--no-graph", "-n", &n, "--at-operation", at, "-T", r#"json(self) ++ "\n""#];
    read(root, &args).map(|o| parse_ops(&o))
}

/// The operations back from now, seen through any undo: one that went back to
/// an earlier operation counts as being at that one. `stop`: an operation to
/// see as itself, for a step that went back ([`crate::go_back`]).
fn history(root: &Path, stop: &str) -> Result<Vec<Operation>, CoreError> {
    let mut at = "@".to_string();
    for _ in 0..50 {
        let Some(op) = ops_from(root, &at, 1)?.pop() else { break };
        if op.id == stop {
            break;
        }
        match RESTORES.iter().find_map(|r| op.description.strip_prefix(r)) {
            Some(id) if !id.is_empty() && id.bytes().all(|b| b.is_ascii_hexdigit()) => at = id.to_string(),
            _ => break,
        }
    }
    ops_from(root, &at, 500)
}

/// Undo the last step taken in this workspace through Conch
/// (`branches::grouped`), and nothing else: the operation log is the whole
/// repo's, with what kit, a terminal and other checkouts did.
///
/// - Nothing happened since: back to the operation before the step. What a
///   fetch brought stays known.
/// - Files were edited since: going back would delete those edits from the
///   disk, so that is refused with [`UNDO_EDITS`] unless `edits`.
/// - Something else happened since: the step alone is reverted.
/// - A push stays: others may have it already ([`UNDO_PUSH`]).
pub fn undo(root: &Path, edits: bool) -> Result<String, CoreError> {
    // Snapshot now, so what the check sees is what the undo will undo.
    jj(root, &["log", "--no-graph", "-r", "@", "-T", ""])?;
    let refuse = |m: &str| Err(CoreError::Refused(m.into()));
    let mut steps = branches::steps(root);
    let Some(last) = steps.pop() else { return refuse("Nothing to undo here yet") };
    if last.before.is_empty() {
        return refuse(&format!("{UNDO_PUSH}. Others may have it already, so undo stops there."));
    }
    let ops = history(root, &last.after)?;
    let Some(at) = ops.iter().position(|o| o.id == last.after) else {
        branches::write_steps(root, &steps);
        return refuse("Too much has happened in this repo since to undo that");
    };
    let here = workspace_name(root).unwrap_or_default();
    let since = &ops[..at];
    let edited = since.iter().any(|o| o.snapshot && (o.workspace == here || o.workspace.is_empty()));
    let others = since.iter().any(|o| !o.snapshot || o.workspace != here);
    if edited && !edits {
        return refuse(&format!("{UNDO_EDITS}: you've edited files since, and undoing “{}” removes those edits from the disk", last.label));
    }
    if edited && others {
        return refuse("Other work has happened in this repo since: commit these edits before undoing");
    }
    if others {
        for op in ops[at..].iter().take_while(|o| o.id != last.before) {
            jj(root, &["op", "revert", &op.id])?;
        }
    } else {
        jj(root, &["op", "restore", "--what", "repo", &last.before])?;
    }
    branches::write_steps(root, &steps);
    Ok(format!("Undid: {}", last.label))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vcs::fixture::{colocated, jj_in, scratch};
    use std::path::PathBuf;

    /// `one` under an immutable `main`, then `two` (b.txt), `three` (c.txt,
    /// d.txt) and an undescribed `@` with e.txt, not snapshotted yet.
    fn stacked(name: &str) -> Option<PathBuf> {
        let d = colocated(name)?;
        for kv in [("user.name", "t"), ("user.email", "t@example.com")] {
            jj_in(&d, &["config", "set", "--repo", kv.0, kv.1]);
        }
        jj_in(&d, &["config", "set", "--repo", r#"revset-aliases."trunk()""#, r#"bookmarks(exact:"main")"#]);
        jj_in(&d, &["bookmark", "create", "main", "-r", "@-"]);
        std::fs::write(d.join("b.txt"), "b\n").unwrap();
        jj_in(&d, &["commit", "-m", "two"]);
        std::fs::write(d.join("c.txt"), "c\n").unwrap();
        std::fs::write(d.join("d d.txt"), "d\n").unwrap();
        jj_in(&d, &["commit", "-m", "three\n\nwith a \"body\""]);
        std::fs::write(d.join("e.txt"), "e\n").unwrap();
        Some(d)
    }

    fn subjects(d: &Path) -> Vec<String> {
        list(d).unwrap().stack.iter().map(|c| c.description.lines().next().unwrap_or("").to_string()).collect()
    }

    /// The id of the change whose first line is `subject`.
    fn id(d: &Path, subject: &str) -> String {
        let all = list(d).unwrap().stack;
        all.iter().find(|c| c.description.lines().next().unwrap_or("") == subject).expect(subject).change.clone()
    }

    fn files(d: &Path, subject: &str) -> Vec<String> {
        let all = list(d).unwrap().stack;
        let c = all.into_iter().find(|c| c.description.lines().next().unwrap_or("") == subject).expect(subject);
        c.files.into_iter().map(|f| f.path).collect()
    }

    fn go(d: &Path, a: Action) -> String {
        act(d, &a).unwrap_or_else(|e| panic!("{a:?}: {e}"))
    }

    fn refusal(d: &Path, a: Action) -> String {
        act(d, &a).expect_err("refused").to_string()
    }

    fn s(v: &str) -> String {
        v.to_string()
    }

    #[test]
    fn change_ids_and_paths_are_checked() {
        assert_eq!(change_rev("kxyzkxyz").unwrap(), r#"change_id("kxyzkxyz")"#);
        for bad in ["", "@", "kxyz", "kxyzkxyA", "-kxyzkxy", "main", "all()", "kxyzkxyz|@", "abcdef0123"] {
            assert!(change_rev(bad).is_err(), "{bad:?} passed");
        }
        assert_eq!(checked_fileset("-x/a b.txt").unwrap(), r#"root:"-x/a b.txt""#);
        for bad in ["", "/", ".", "/etc/passwd", "../x", "a/../../x", "a//b"] {
            assert!(checked_fileset(bad).is_err(), "{bad:?} passed");
        }
        assert!(checked_filesets(&[]).is_err());
    }

    #[test]
    fn actions_parse_from_the_ui_shape() {
        let a: Action = serde_json::from_str(r#"{"op":"squash","change":"kxyzkxyz"}"#).unwrap();
        assert_eq!(a, Action::Squash { change: s("kxyzkxyz"), into: None, message: None });
        let a: Action = serde_json::from_str(r#"{"op":"undo"}"#).unwrap();
        assert_eq!(a, Action::Undo { edits: false });
        let a: Action = serde_json::from_str(r#"{"op":"amend","into":null,"files":[]}"#).unwrap();
        assert_eq!(a, Action::Amend { into: None, files: vec![] });
        let a: Action = serde_json::from_str(r#"{"op":"commit","message":"m","files":["a"]}"#).unwrap();
        assert_eq!(a, Action::Commit { message: s("m"), files: vec![s("a")] });
        let a: Action = serde_json::from_str(r#"{"op":"split","change":"kxyzkxyz","files":["a"],"message":"m"}"#).unwrap();
        assert_eq!(a, Action::Split { change: s("kxyzkxyz"), files: vec![s("a")], message: s("m"), picks: None, commit: None });
        let a: Action = serde_json::from_str(
            r#"{"op":"move","change":"kxyzkxyz","into":"lxyzlxyz","message":"","commit":"c","picks":[{"path":"a","units":[{"unit":0,"lines":[1]},{"unit":1}]},{"path":"b"}]}"#,
        )
        .unwrap();
        let Action::Move { files, picks: Some(p), commit: Some(_), .. } = a else { panic!("{a:?}") };
        assert!(files.is_empty() && p[1].units.is_none());
        let units = p[0].units.as_ref().unwrap();
        assert_eq!((units[0].lines.as_deref(), units[1].lines.as_deref()), (Some(&[1usize][..]), None));
        assert!(serde_json::from_str::<Action>(r#"{"op":"nuke"}"#).is_err());
    }

    /// The stack is `trunk()..@`, `@` first, and reading it adds no operation.
    #[test]
    fn the_stack_reads_without_an_operation() {
        let Some(d) = stacked("ch-read") else { return };
        let before = vcs::op_token(&d);
        let got = list(&d).unwrap();
        assert_eq!(vcs::op_token(&d), before, "a read must not add an operation");
        assert_eq!(got.workspace, "default");
        assert_eq!(got.stack.len(), 3, "{:?}", got.stack);
        assert!(got.stack[0].current && !got.stack[1].current);
        assert_eq!(got.stack[1].description, "three\n\nwith a \"body\"");
        assert_eq!(got.stack[1].files.iter().map(|f| (f.status.as_str(), f.path.as_str())).collect::<Vec<_>>(), [("A", "c.txt"), ("A", "d d.txt")]);
        assert_eq!(got.stack[0].parents, [got.stack[1].change.clone()]);
        assert!(got.stack.iter().all(|c| !c.immutable && !c.conflict && !c.divergent));
        assert!(got.ops.len() > 3 && got.ops[0].description.starts_with("commit"), "{:?}", got.ops);
        let text = diff(&d, &got.stack[1].change, Some("d d.txt")).unwrap();
        assert!(text.contains("+d") && !text.contains("c.txt"), "{text}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn describe_new_and_squash() {
        let Some(d) = stacked("ch-squash") else { return };
        let top = list(&d).unwrap().stack[0].change.clone();
        // A message that starts like an option is still the message.
        go(&d, Action::Describe { change: top.clone(), message: s("-four") });
        assert_eq!(subjects(&d), ["-four", "three", "two"]);
        assert_eq!(files(&d, "-four"), ["e.txt"], "the describe snapshotted the edit");
        go(&d, Action::New);
        assert_eq!(subjects(&d), ["", "-four", "three", "two"]);
        // Into the parent: it keeps its own description.
        go(&d, Action::Squash { change: top, into: None, message: None });
        assert_eq!(subjects(&d), ["", "three", "two"]);
        assert_eq!(files(&d, "three"), ["c.txt", "d d.txt", "e.txt"]);
        // Into a chosen change with nothing described: the message travels.
        let (three, at) = (id(&d, "three"), id(&d, ""));
        go(&d, Action::Squash { change: three, into: Some(at), message: None });
        assert_eq!(subjects(&d), ["three", "two"]);
        // A message of the caller's replaces both.
        let (three, two) = (id(&d, "three"), id(&d, "two"));
        go(&d, Action::Squash { change: three, into: Some(two), message: Some(s("both")) });
        assert_eq!(subjects(&d), ["", "both"]);
        assert_eq!(files(&d, "both"), ["b.txt", "c.txt", "d d.txt", "e.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn move_split_and_absorb() {
        let Some(d) = stacked("ch-move") else { return };
        let (two, three) = (id(&d, "two"), id(&d, "three"));
        go(&d, Action::Move { change: three.clone(), into: two.clone(), files: vec![s("d d.txt")], picks: None, commit: None });
        assert_eq!((files(&d, "two"), files(&d, "three")), (vec![s("b.txt"), s("d d.txt")], vec![s("c.txt")]));
        // The last file out leaves an empty change, still described.
        go(&d, Action::Move { change: three, into: two.clone(), files: vec![s("c.txt")], picks: None, commit: None });
        assert_eq!(files(&d, "three"), Vec::<String>::new());
        let all = vec![s("b.txt"), s("c.txt"), s("d d.txt")];
        assert!(refusal(&d, Action::Split { change: two.clone(), files: all, message: s("x"), picks: None, commit: None }).contains("at least one"));
        assert!(refusal(&d, Action::Split { change: two.clone(), files: vec![s("zz")], message: s("x"), picks: None, commit: None }).contains("doesn't touch"));
        go(&d, Action::Split { change: two, files: vec![s("c.txt")], message: s("just c"), picks: None, commit: None });
        assert_eq!(subjects(&d), ["", "three", "two", "just c"]);
        assert_eq!((files(&d, "just c"), files(&d, "two")), (vec![s("c.txt")], vec![s("b.txt"), s("d d.txt")]));
        // An edit to c.txt goes back to the change that wrote it.
        std::fs::write(d.join("c.txt"), "c2\n").unwrap();
        let at = list(&d).unwrap().stack[0].change.clone();
        go(&d, Action::Absorb { change: at });
        assert!(diff(&d, &id(&d, "just c"), None).unwrap().contains("+c2"));
        assert_eq!(files(&d, ""), ["e.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn reorder_and_abandon() {
        let Some(d) = stacked("ch-order") else { return };
        let (two, three) = (id(&d, "two"), id(&d, "three"));
        let at = list(&d).unwrap().stack[0].change.clone();
        go(&d, Action::Reorder { change: two.clone(), dir: Dir::Up });
        assert_eq!(subjects(&d), ["", "two", "three"]);
        go(&d, Action::Reorder { change: two.clone(), dir: Dir::Down });
        assert_eq!(subjects(&d), ["", "three", "two"]);
        assert!(refusal(&d, Action::Reorder { change: three.clone(), dir: Dir::Up }).contains("right below"));
        assert!(refusal(&d, Action::Reorder { change: two, dir: Dir::Down }).contains("bottom"));
        assert!(refusal(&d, Action::Reorder { change: at, dir: Dir::Down }).contains("stays on top"));
        go(&d, Action::Abandon { change: three });
        assert_eq!(subjects(&d), ["", "two"]);
        assert!(!d.join("c.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// jj's own words for an immutable change, ours for one of another stack.
    #[test]
    fn immutable_and_foreign_changes_are_refused() {
        let Some(d) = stacked("ch-refuse") else { return };
        let one = read(&d, &["log", "--no-graph", "-r", "main", "-T", "change_id"]).unwrap();
        for a in [
            Action::Describe { change: one.clone(), message: s("x") },
            Action::Abandon { change: one.clone() },
            Action::Squash { change: id(&d, "two"), into: None, message: None },
            Action::Move { change: id(&d, "two"), into: one.clone(), files: vec![s("b.txt")], picks: None, commit: None },
        ] {
            let e = refusal(&d, a);
            assert!(e.contains("immutable"), "{e}");
        }
        // A sibling of the stack, not under `@`.
        jj_in(&d, &["new", "--no-edit", "main", "-m", "elsewhere"]);
        let other = read(&d, &["log", "--no-graph", "-r", r#"description(substring:"elsewhere")"#, "-T", "change_id"]).unwrap();
        assert!(refusal(&d, Action::Abandon { change: other }).contains("not in this workspace's stack"));
        assert_eq!(subjects(&d), ["", "three", "two"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Undo takes back steps taken here, never what jj recorded besides them,
    /// and asks before it takes file edits off the disk.
    #[test]
    fn undo_spares_file_edits() {
        let Some(d) = stacked("ch-undo") else { return };
        let e = refusal(&d, Action::Undo { edits: false });
        assert!(e.contains("Nothing to undo"), "{e}");
        go(&d, Action::Describe { change: id(&d, "two"), message: s("2") });
        go(&d, Action::Undo { edits: false });
        assert_eq!(subjects(&d), ["", "three", "two"]);
        assert!(d.join("e.txt").exists());
        go(&d, Action::Describe { change: id(&d, "two"), message: s("2") });
        std::fs::write(d.join("later.txt"), "later\n").unwrap();
        let e = refusal(&d, Action::Undo { edits: false });
        assert!(e.contains(UNDO_EDITS), "{e}");
        assert!(d.join("later.txt").exists());
        assert_eq!(subjects(&d), ["", "three", "2"]);
        go(&d, Action::Undo { edits: true });
        assert_eq!(subjects(&d), ["", "three", "two"]);
        assert!(!d.join("later.txt").exists() && d.join("e.txt").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_conflict_shows_with_its_paths() {
        let Some(d) = stacked("ch-conflict") else { return };
        let two = id(&d, "two");
        std::fs::write(d.join("b.txt"), "b edited\n").unwrap();
        jj_in(&d, &["commit", "-m", "edits b"]);
        go(&d, Action::Abandon { change: two });
        let stack = list(&d).unwrap().stack;
        let c = stack.iter().find(|c| c.description == "edits b").unwrap();
        assert!(c.conflict, "{c:?}");
        assert_eq!(c.conflicts, ["b.txt"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The other workspaces, with what each has left to land.
    #[test]
    fn lanes_count_what_each_workspace_has_pending() {
        let Some(d) = stacked("ch-lanes") else { return };
        std::fs::create_dir_all(d.join(".worktrees")).unwrap();
        for (name, rev) in [("busy", "main"), ("idle", "main"), ("pinned", "main")] {
            let dir = format!(".worktrees/{name}");
            jj_in(&d, &["workspace", "add", "--colocate", "-r", rev, "--name", name, &dir]);
        }
        for ws in ["busy", "pinned"] {
            let w = d.join(".worktrees").join(ws);
            std::fs::write(w.join("w.txt"), ws).unwrap();
            jj_in(&w, &["commit", "-m", &format!("{ws}: w")]);
        }
        // `pinned`'s work is on `feature` already, where it lands.
        jj_in(&d, &["bookmark", "create", "feature", "-r", "pinned@-"]);
        crate::land::write_target(&d.join(".worktrees/pinned"), "feature").unwrap();
        let got = list(&d).unwrap();
        let row = |n: &str| got.workspaces.iter().find(|l| l.name == n).unwrap_or_else(|| panic!("{n}: {:?}", got.workspaces));
        assert_eq!((row("busy").pending, row("busy").subject.as_str()), (1, "busy: w"));
        assert_eq!(row("busy").target.as_deref(), Some("main"));
        assert_eq!(row("idle").pending, 0);
        assert_eq!((row("pinned").pending, row("pinned").target.as_deref()), (0, Some("feature")));
        assert_eq!(got.workspaces[0].name, "busy", "work first");
        // From inside a workspace: its own stack, and the main checkout as a
        // lane that can't land.
        let w = list(&d.join(".worktrees/busy")).unwrap();
        assert_eq!((w.workspace.as_str(), w.base.as_str(), w.stack.len()), ("busy", "main", 2));
        let main = w.workspaces.iter().find(|l| l.name == "default").unwrap();
        assert_eq!((main.target.as_deref(), main.pending), (None, 3));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_plain_git_repo_has_no_changes_panel() {
        let d = scratch("ch-plain");
        std::fs::create_dir_all(d.join(".git")).unwrap();
        assert!(list(&d).unwrap_err().to_string().contains("not a jj workspace"));
        assert!(act(&d, &Action::New).is_err());
        let _ = std::fs::remove_dir_all(&d);
    }
}
