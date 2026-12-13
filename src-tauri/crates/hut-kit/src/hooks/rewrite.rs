//! (not dispatched): Bash command rewrites for the guard (no-op `cd` prefix, `kit run` wrapping); a helper of `guard`, not a hook of its own.
//!
//! Python: kit/bin/rewrite.py:rewrite.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
