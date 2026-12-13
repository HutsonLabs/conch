//! `kit hook guard`: PreToolUse: deny or rewrite tool calls.
//!
//! Python: kit/bin/kit:hook_guard -> kit/bin/hygiene.py:guard_hook, guard.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
