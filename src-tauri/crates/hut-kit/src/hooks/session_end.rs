//! `kit hook session-end`: SessionEnd.
//!
//! Python: kit/bin/kit:hook_session_end.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
