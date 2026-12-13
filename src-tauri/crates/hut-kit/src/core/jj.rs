//! jj (Jujutsu) as kit runs it: the binary, workspaces, changes, and the shared land.
//!
//! Python: kit/bin/jjvcs.py (`binary`, `run`, `out`, `sym`, `workspaces`, `workspace_name`,
//! `changes`, `pending`, `conflicts`, `commit_of`, `tool_config`, `advance`).
//!
//! jj is found the way kit finds it, not the way term.hut does: `$KIT_JJ` ("" = none), else `jj`
//! on PATH, else where installers put it (hooks get a thin PATH). Every call passes `--no-pager
//! --color=never` and `JJ_EDITOR=false` (an editor call fails instead of hanging).
//!
//! The land itself (rebase, conflicts, squash, the bookmark move) is `hut_core::land::land_stack`,
//! the same steps term.hut's native land runs; [`Tools`] gives it kit's runners.

use std::path::{Path, PathBuf};

use hut_core::git::Output;
use hut_core::land::Tools as LandTools;
use hut_core::CoreError;

use super::pyjson;
use super::run::{run_git, Cmd, Out};

pub use hut_core::land::Change;

/// kit's merge drivers as jj merge tools: tool name → `kit merge-driver` kind.
pub const TOOLS: [(&str, &str); 2] = [("kit-union-sorted", "jj-union-sorted"), ("kit-regen", "jj-regen")];

/// Paths jj must never snapshot: other checkouts (in `.git/info/exclude`).
pub const EXCLUDES: [&str; 2] = ["/.worktrees/", "/.claude/worktrees/"];

/// The jj binary: `$KIT_JJ` (empty: none), else PATH, else the usual install dirs.
pub fn binary() -> Option<PathBuf> {
    if let Some(v) = std::env::var_os("KIT_JJ") {
        return (!v.is_empty()).then(|| PathBuf::from(v));
    }
    if let Some(found) = which("jj") {
        return Some(found);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let candidates = [
        PathBuf::from("/opt/homebrew/bin/jj"),
        PathBuf::from("/usr/local/bin/jj"),
        PathBuf::from("/home/linuxbrew/.linuxbrew/bin/jj"),
        home.join(".cargo/bin/jj"),
        home.join(".local/bin/jj"),
    ];
    candidates.into_iter().find(|p| is_executable(p))
}

/// `shutil.which(name)`.
pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(name)).find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// A repo is adopted iff `<root>/.jj` is a directory.
pub fn is_adopted(root: &Path) -> bool {
    root.join(".jj").is_dir()
}

/// A secondary jj workspace (an agent worktree): `.jj` beside a `.git` pointer file. The main
/// checkout's `.git` is a directory.
pub fn is_workspace(path: &Path) -> bool {
    path.join(".jj").is_dir() && path.join(".git").is_file()
}

/// jj in `cwd`: `snapshot = false` adds `--ignore-working-copy` (cheap reads that never race the
/// agent's own snapshot); `config` pairs become `--config k=v`. Exit 127 when jj isn't installed.
pub fn run(cwd: &Path, args: &[&str], snapshot: bool, config: &[(String, String)]) -> Out {
    let Some(jj) = binary() else {
        return Out { code: 127, stdout: String::new(), stderr: "jj is not installed".into() };
    };
    let mut cmd = Cmd::new(jj).arg("--no-pager").arg("--color=never");
    if !snapshot {
        cmd = cmd.arg("--ignore-working-copy");
    }
    for (k, v) in config {
        cmd = cmd.arg("--config").arg(format!("{k}={v}"));
    }
    cmd.args(args).cwd(cwd).env("JJ_EDITOR", "false").output()
}

/// A read: stdout when jj exited 0, else None. No snapshot unless asked.
pub fn out(cwd: &Path, args: &[&str], snapshot: bool) -> Option<String> {
    let o = run(cwd, args, snapshot, &[]);
    o.ok().then_some(o.stdout)
}

/// A bookmark name as a revset: a quoted symbol (`json.dumps`), so `a-b` or `x/y` aren't operators.
pub fn sym(name: &str) -> String {
    pyjson::string(name)
}

/// One jj workspace: its name, root and working-copy commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Workspace {
    pub name: String,
    pub path: PathBuf,
    pub commit: String,
}

/// Every workspace of an adopted repo, in `jj workspace list`'s order.
pub fn workspaces(root: &Path) -> Vec<Workspace> {
    let t = r#"name ++ "\t" ++ root ++ "\t" ++ target.commit_id() ++ "\n""#;
    out(root, &["workspace", "list", "-T", t], false)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let p: Vec<&str> = l.split('\t').collect();
            (p.len() == 3).then(|| Workspace { name: p[0].into(), path: PathBuf::from(p[1]), commit: p[2].into() })
        })
        .collect()
}

/// The workspace named `name`, if jj has it.
pub fn workspace(root: &Path, name: &str) -> Option<Workspace> {
    workspaces(root).into_iter().find(|w| w.name == name)
}

/// The jj workspace name of the checkout at `path`, or None. `root`: the main checkout, when known.
pub fn workspace_name(path: &Path, root: Option<&Path>) -> Option<String> {
    let path = super::repo::resolve(path);
    let root = match root {
        Some(r) => r.to_path_buf(),
        None => super::repo::root_of(&path).unwrap_or_else(|| path.clone()),
    };
    workspaces(&root).into_iter().find(|w| super::repo::resolve(&w.path) == path).map(|w| w.name)
}

/// Record the working copy's files in `@` now (any snapshotting command does).
pub fn snapshot(cwd: &Path) -> Out {
    run(cwd, &["status"], true, &[])
}

/// `revset`'s changes, oldest first.
pub fn changes(cwd: &Path, revset: &str, snapshot: bool) -> Vec<Change> {
    let args = ["log", "--no-graph", "--reversed", "-r", revset, "-T", hut_core::land::TEMPLATE];
    hut_core::land::parse_changes(&out(cwd, &args, snapshot).unwrap_or_default())
}

/// The workspace's changes not in `target`: `target..at ~ empty()` (an empty `@` is not work).
pub fn pending(cwd: &Path, target: &str, at: &str) -> Vec<Change> {
    changes(cwd, &format!("{}..{at} ~ empty()", sym(target)), false)
}

/// Pending changes holding a conflict, each with its paths.
pub fn conflicts(cwd: &Path, target: &str) -> Vec<Change> {
    changes(cwd, &format!("conflicts() & ({}..@)", sym(target)), false)
}

/// The one commit `revset` names, else None.
pub fn commit_of(cwd: &Path, revset: &str, snapshot: bool) -> Option<String> {
    let text = out(cwd, &["log", "--no-graph", "-r", revset, "-T", "commit_id ++ \"\\n\""], snapshot)?;
    let ids: Vec<&str> = text.split_whitespace().collect();
    (ids.len() == 1).then(|| ids[0].to_string())
}

/// Whether `name` is a local bookmark (kit's `bookmark_exists`).
pub fn bookmark_exists(root: &Path, name: &str) -> bool {
    commit_of(root, &format!("bookmarks(exact:{})", sym(name)), false).is_some()
}

/// The `--config` pairs defining kit's merge tools; `kit` is how to run kit (`[program, args...]`).
pub fn tool_config(kit: &[String]) -> Vec<(String, String)> {
    let mut pairs = Vec::new();
    let program = kit.first().cloned().unwrap_or_default();
    for (name, kind) in TOOLS {
        pairs.push((format!("merge-tools.{name}.program"), pyjson::string(&program)));
        let mut args: Vec<pyjson::Py> = kit[1..].iter().map(|a| pyjson::Py::from(a.as_str())).collect();
        for a in ["merge-driver", kind, "$base", "$left", "$right", "$output", "$path"] {
            args.push(a.into());
        }
        pairs.push((format!("merge-tools.{name}.merge-args"), pyjson::dumps(&pyjson::Py::List(args))));
    }
    pairs
}

/// kit's runners for `hut_core::land`: jj through [`run`] (a snapshot unless the args hold
/// `--ignore-working-copy`), git through [`run_git`]. No timeouts, kit's PATH.
pub struct Tools;

fn output(o: Out) -> Output {
    Output { stdout: o.stdout, stderr: o.stderr, success: o.code == 0 }
}

impl LandTools for Tools {
    fn jj(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
        let o = run(dir, args, true, &[]);
        if o.code == 127 && binary().is_none() {
            return Err(CoreError::Process("jj is not installed".into()));
        }
        Ok(output(o))
    }
    fn git(&self, dir: &Path, args: &[&str]) -> Result<Output, CoreError> {
        Ok(output(run_git(dir, args)))
    }
}

/// Move `target` to `new` and carry the main checkout along when it sat on the old tip
/// (`jjvcs.advance`; the shared `hut_core::land::advance_with`). Notes go to stderr.
/// Err is jj's words.
pub fn advance(root: &Path, target: &str, new: &str) -> Result<(), String> {
    hut_core::land::advance_with(&Tools, root, target, new, &mut |l| eprintln!("{l}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sym_quotes_like_json() {
        assert_eq!(sym("feat/x-y"), "\"feat/x-y\"");
        assert_eq!(sym("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn tool_config_names_kits_merge_driver() {
        let pairs = tool_config(&["/usr/bin/python3".into(), "/k/bin/kit".into()]);
        assert_eq!(pairs[0], ("merge-tools.kit-union-sorted.program".into(), "\"/usr/bin/python3\"".into()));
        assert_eq!(
            pairs[1].1,
            r#"["/k/bin/kit", "merge-driver", "jj-union-sorted", "$base", "$left", "$right", "$output", "$path"]"#
        );
        assert_eq!(pairs[3].0, "merge-tools.kit-regen.merge-args");
        let solo = tool_config(&["/bin/kit".into()]);
        assert_eq!(solo[1].1, r#"["merge-driver", "jj-union-sorted", "$base", "$left", "$right", "$output", "$path"]"#);
    }
}
