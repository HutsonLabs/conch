//! `kit prune`: remove merged, clean, idle agent worktrees.
//!
//! Python: kit/bin/kit:main (arg parsing), prune.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
