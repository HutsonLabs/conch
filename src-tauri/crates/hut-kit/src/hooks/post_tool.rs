//! `kit hook post-tool`: PostToolUse (async): rewrite pins, copies, splices; rerun derives.
//!
//! Python: kit/bin/kit:hook_post_tool.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
