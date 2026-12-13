//! `kit hook worktree-create`: WorktreeCreate. Creates `<main checkout>/.worktrees/<name>` on
//! `worktree-<name>` (in a jj repo: a colocated jj workspace, no branch) and prints its path as the
//! last stdout line; `kit setup-worktree` finishes it in the background.
//!
//! Python: kit/bin/kit:hook_worktree_create, create_workspace.
//!
//! The base is the integration branch: local or origin's, whichever contains the other, so the new
//! worktree sees work landed locally but not pushed and work pushed from elsewhere. Diverged: local.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::common::{run_worktree_hook, s, R};
use crate::core::integration::integration;
use crate::core::jj;
use crate::core::kit::spawn;
use crate::core::pyjson::Py;
use crate::core::repo::{common_state, is_ancestor, py_str, rev, toplevel};
use crate::core::run::{git, git_check, git_cmd, run_git, Out};
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_worktree_hook("worktree-create", hook)
}

fn hook(data: &Py) -> R<i32> {
    let Some(name) = s(data, "name") else {
        eprintln!("kit hook worktree-create: no name in hook input");
        return Ok(1);
    };
    let start = std::env::var("CLAUDE_PROJECT_DIR")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| s(data, "cwd"))
        .map(PathBuf::from)
        .unwrap_or_else(crate::core::repo::cwd);
    let Some(top) = toplevel(&start) else {
        eprintln!("kit hook worktree-create: not in a git checkout");
        return Ok(1);
    };
    let root = super::land::root(&top)?;
    let target = integration(&root);
    let path = root.join(".worktrees").join(&name);
    let branch = format!("worktree-{name}");
    if path.is_dir() {
        println!("{}", py_str(&path));
        return Ok(0);
    }
    let f = git_cmd(&root, &["fetch", "--quiet", "origin", &target])
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=5")
        .env("GIT_TERMINAL_PROMPT", "0")
        .timeout(Duration::from_secs(30))
        .output();
    if f.code == 124 && f.stderr.ends_with("timed out after 30s") {
        eprintln!("kit: fetch of origin/{target} timed out, using the last fetched state");
    } else if f.code != 0 && git(&root, &["remote"]).is_some_and(|r| !r.is_empty()) {
        eprintln!("kit: fetch of origin/{target} failed, using the last fetched state");
    }
    let mut base = target.clone();
    let remote = format!("origin/{target}");
    if rev(&root, &format!("refs/remotes/origin/{target}")).is_some() {
        if is_ancestor(&root, &target, &remote) {
            base = remote;
        } else if !is_ancestor(&root, &remote, &target) {
            eprintln!("kit: {target} and origin/{target} have diverged, branching from local {target}");
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    if jj::is_adopted(&root) && jj::binary().is_some() {
        let base = rev(&root, &base).unwrap_or(base);
        return create_workspace(&root, &name, &path, &base, data);
    }
    let p = py_str(&path);
    let r = if rev(&root, &format!("refs/heads/{branch}")).is_some() {
        run_git(&root, &["worktree", "add", &p, &branch])
    } else {
        run_git(&root, &["worktree", "add", "--no-track", "-b", &branch, &p, &base])
    };
    relay(&r);
    if r.code != 0 {
        return Ok(1);
    }
    if let Some(session) = s(data, "session_id") {
        git_check(&root, &["config", &format!("branch.{branch}.claudeSession"), &session])?;
    }
    finish(&root, &path);
    Ok(0)
}

/// `sys.stderr.write(r.stdout + r.stderr)`.
fn relay(r: &Out) {
    eprint!("{}{}", r.stdout, r.stderr);
}

/// `kit setup-worktree PATH` in the background (its output to the repo's setup.log), then the path
/// on stdout.
fn finish(root: &Path, path: &Path) {
    let log = common_state(root).join("setup.log");
    spawn(&["setup-worktree", &py_str(path)], Some(&log));
    println!("{}", py_str(path));
}

/// worktree-create in a jj repo: a colocated jj workspace (also a git worktree) on base, no branch.
/// Always -r: without it jj starts the workspace at the last immutable commit, which can be root().
fn create_workspace(root: &Path, name: &str, path: &Path, base: &str, data: &Py) -> R<i32> {
    if let Some(stale) = jj::workspace(root, name) {
        if !stale.path.is_dir() {
            // its directory went without jj forgetting it
            jj::run(root, &["workspace", "forget", name], false, &[]);
        }
    }
    let p = py_str(path);
    let r = jj::run(root, &["workspace", "add", "--colocate", "-r", base, "--name", name, &p], true, &[]);
    relay(&r);
    if r.code != 0 {
        return Ok(1);
    }
    if let Some(session) = s(data, "session_id") {
        git_check(root, &["config", &format!("devkitWorkspace.{name}.claudeSession"), &session])?;
    }
    finish(root, path);
    Ok(0)
}
