//! `kit hook worktree-remove`: WorktreeRemove (exit code matters).
//!
//! Python: kit/bin/kit:hook_worktree_remove.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
