//! `kit status`: per repo: verify, integration branch, jj, worktrees.
//!
//! Python: kit/bin/kit:status_main.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
