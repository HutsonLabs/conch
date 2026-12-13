//! (not dispatched): what release and deploy share; a helper, not a command.
//!
//! Python: kit/bin/ship.py (shared by release, deploy).

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
