//! (not dispatched): what install writes for Claude (the CLAUDE.md block, skills, workflows); a helper of install, not a command.
//!
//! Python: kit/bin/kit:managed_block, link_skills, link_workflows.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
