//! (not dispatched): the [[check]] runner behind verify; a helper, not a command.
//!
//! Python: kit/bin/kit:verify ([[check]] runner).

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
