//! `kit hook session-end`: SessionEnd. The session's activity marker and its Stop memory go.
//!
//! Python: kit/bin/kit:hook_session_end.

use super::common::{cwd, run_hook, s_or_empty, R};
use crate::core::repo::{root_of, toplevel};
use crate::core::state::{clear_activity, session_file};
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("session-end", |data| -> R<()> {
        if let Some(top) = toplevel(&cwd(data)) {
            let session = s_or_empty(data, "session_id");
            clear_activity(&top, Some(&session));
            if let Some(root) = root_of(&top).filter(|_| !session.is_empty()) {
                let _ = std::fs::remove_file(session_file(&root, &session).with_extension("stop"));
            }
        }
        Ok(())
    })
}
