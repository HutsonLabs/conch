//! `kit hook worktree-remove`: WorktreeRemove. Removes the worktree (and its branch once
//! integrated) through core::worktree::remove_worktree; exit 1 when it is kept.
//!
//! Python: kit/bin/kit:hook_worktree_remove.

use std::path::PathBuf;

use super::common::{run_worktree_hook, s, R};
use crate::core::pyjson::Py;
use crate::core::repo::toplevel;
use crate::core::worktree::remove_worktree;
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_worktree_hook("worktree-remove", hook)
}

fn hook(data: &Py) -> R<i32> {
    let Some(path) = s(data, "worktree_path") else {
        eprintln!("kit hook worktree-remove: no worktree_path in hook input");
        return Ok(1);
    };
    let path = PathBuf::from(path);
    if !path.is_dir() {
        return Ok(0);
    }
    let Some(top) = toplevel(&path) else { return Ok(1) };
    let root = super::land::root(&top)?;
    Ok(if remove_worktree(&root, &path, &mut std::io::stderr()) { 0 } else { 1 })
}
