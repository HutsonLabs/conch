//! `kit tidy`, `kit push`: land/prune worktrees, sync main with origin; `push` the integration branch.
//!
//! Python: kit/bin/tidy.py:main (Tidy.run, push).

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
