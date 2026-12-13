//! `kit port`: a stable port for a branch.
//!
//! Python: kit/bin/kit:port.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
