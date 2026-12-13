//! `kit hook subagent-stop`: SubagentStop.
//!
//! Python: kit/bin/kit:hook_subagent_stop.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
