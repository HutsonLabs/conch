//! `kit prune [--min-age 1d] [--dry-run]`: remove merged, clean, idle agent workspaces.
//!
//! Python: kit/bin/kit:main (arg parsing), `prune`.

use std::path::Path;

use crate::core::integration::integration;
use crate::core::repo::{cwd, is_agent_worktree, is_dirty, resolve, root_of, toplevel_here};
use crate::core::run::run_git;
use crate::core::state::{activity, is_working, marker};
use crate::core::worktree::{integrated, jj_unlanded, parse_age, remove_worktree, worktree_age, worktrees};
use crate::Outcome;

/// (name, path, reason) for each agent worktree removed (or, with `dry_run`, that would be):
/// integrated, clean, idle, at least `min_age` seconds old, not the caller's.
pub fn prune(top: &Path, min_age: f64, dry_run: bool, here: &Path) -> Vec<(String, String, String)> {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    let target = integration(&root);
    let here = resolve(here);
    let marks = activity(&root);
    run_git(&root, &["worktree", "prune"]);
    let mut pruned = Vec::new();
    let mut log = std::io::stderr();
    for w in worktrees(&root) {
        let path = w.path.clone();
        let shown = crate::core::repo::py_str(&path);
        if let Some(name) = &w.jj {
            // A jj workspace: done when it holds nothing its target lacks.
            if w.locked
                || !path.is_dir()
                || !is_agent_worktree(&root, &path)
                || here.starts_with(&path)
                || is_working(marker(&marks, &path))
                || worktree_age(&path) < min_age
                || !jj_unlanded(&root, &w, &target, None).is_empty()
            {
                continue;
            }
            if dry_run || remove_worktree(&root, &path, &mut log) {
                pruned.push((format!("{name}@"), shown, "no_pending_changes".to_string()));
            }
            continue;
        }
        // A git worktree from before the repo used jj: on its branch, or detached once that landed.
        let Some(branch) = w.branch.clone().or_else(|| w.head.clone()) else { continue };
        if branch == target || w.locked || !path.is_dir() || !is_agent_worktree(&root, &path) || here.starts_with(&path) {
            continue;
        }
        if is_working(marker(&marks, &path)) || is_dirty(&path) || worktree_age(&path) < min_age {
            continue;
        }
        let Some(reason) = integrated(&root, &branch, &target) else { continue };
        if dry_run || remove_worktree(&root, &path, &mut log) {
            pruned.push((w.branch.clone().unwrap_or_else(|| crate::core::repo::name_of(&path)), shown, reason.to_string()));
        }
    }
    pruned
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let dry = rest.iter().any(|a| a == "--dry-run");
    let mut min_age = 86400i64;
    if let Some(i) = rest.iter().position(|a| a == "--min-age") {
        let parsed = match rest.get(i + 1) {
            Some(v) => parse_age(v),
            None => Err("list index out of range".to_string()),
        };
        match parsed {
            Ok(s) => min_age = s,
            Err(e) => {
                eprintln!("kit prune: {e}");
                return Outcome::Exit(2);
            }
        }
    }
    let Some(top) = toplevel_here() else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let done = prune(&top, min_age as f64, dry, &cwd());
    for (branch, path, reason) in &done {
        println!("{} {branch} ({reason}) at {path}", if dry { "would remove" } else { "removed" });
    }
    if done.is_empty() {
        println!("nothing to prune");
    }
    Outcome::Exit(0)
}
