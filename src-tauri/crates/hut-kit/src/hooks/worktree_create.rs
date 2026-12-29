//! `kit hook worktree-create`: Claude Code's WorktreeCreate. What Claude Code calls a worktree is a jj
//! workspace here: this makes `<main checkout>/.worktrees/<name>` and prints its path as the last stdout
//! line; `kit setup-worktree` finishes it in the background. A repo that doesn't use jj yet starts to.
//!
//! The base is the integration branch: local or origin's, whichever contains the other, so the new
//! workspace sees work landed locally but not pushed and work pushed from elsewhere. Diverged: local.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::common::{run_worktree_hook, s, R};
use crate::core::integration::integration;
use crate::core::jj;
use crate::core::kit::spawn;
use crate::core::pyjson::Py;
use crate::core::repo::{common_state, is_ancestor, py_str, rev, toplevel};
use crate::core::run::{git, git_check, git_cmd};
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
    if path.is_dir() {
        println!("{}", py_str(&path));
        return Ok(0);
    }
    if let Err(why) = crate::ws::jj::ensure(&root) {
        eprintln!("kit hook worktree-create: {why}");
        return Ok(1);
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
            eprintln!("kit: {target} and origin/{target} have diverged, starting from local {target}");
        }
    }
    let base = rev(&root, &base).unwrap_or(base);
    if let Err(e) = hut_core::jj::add_workspace(&jj::Tools, &root, &name, &path, &base) {
        eprintln!("kit hook worktree-create: {e}");
        return Ok(1);
    }
    if let Some(session) = s(data, "session_id") {
        git_check(&root, &["config", &format!("devkitWorkspace.{name}.claudeSession"), &session])?;
    }
    finish(&root, &path);
    Ok(0)
}

/// `kit setup-worktree PATH` in the background (its output to the repo's setup.log), then the path
/// on stdout.
fn finish(root: &Path, path: &Path) {
    let log = common_state(root).join("setup.log");
    spawn(&["setup-worktree", &py_str(path)], Some(&log));
    println!("{}", py_str(path));
}
