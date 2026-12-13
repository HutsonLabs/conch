//! `kit hook subagent-stop`: SubagentStop. A subagent in an agent worktree lands its work and the
//! worktree is removed (hooks/land.rs).
//!
//! Python: kit/bin/kit:hook_subagent_stop.

use super::common::{cwd, emit, run_hook, s, R};
use super::land::{land_here, root};
use crate::core::integration::integration;
use crate::core::pyjson::Py;
use crate::core::repo::{is_agent_worktree, toplevel};
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("subagent-stop", hook)
}

fn hook(data: &Py) -> R<()> {
    let cwd = cwd(data);
    let Some(top) = (if cwd.exists() { toplevel(&cwd) } else { None }) else { return Ok(()) };
    let root = root(&top)?;
    if top == root || !is_agent_worktree(&root, &top) {
        return Ok(());
    }
    let mut data = data.clone();
    if let Some(t) = s(&data, "agent_transcript_path") {
        data.set("transcript_path", t);
    }
    if let Some(out) = land_here(&data, &top, &root, &integration(&root), true)? {
        emit(&out);
    }
    Ok(())
}
