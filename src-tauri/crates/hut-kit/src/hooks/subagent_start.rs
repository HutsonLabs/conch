//! `kit hook subagent-start`: SubagentStart. kit's rules (hooks/rules.rs) for a subagent that
//! doesn't get them from CLAUDE.md; SessionStart's context reaches only the main session.

use super::common::{cwd, emit, run_hook, R};
use super::rules::{rules, To};
use crate::core::repo::{root_of, toplevel};
use crate::pyobj;
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("subagent-start", |data| -> R<()> {
        let Some(root) = toplevel(&cwd(data)).and_then(|top| root_of(&top)) else { return Ok(()) };
        if let Some(text) = rules(&root, To::Subagent) {
            emit(&pyobj! { "hookSpecificOutput" => pyobj! {
                "hookEventName" => "SubagentStart", "additionalContext" => text } });
        }
        Ok(())
    })
}
