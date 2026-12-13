//! `kit hook stop`: Stop.
//!
//! Python: kit/bin/kit:hook_stop.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
