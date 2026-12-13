//! `kit hook session-end`: SessionEnd. The session's activity marker goes.
//!
//! Python: kit/bin/kit:hook_session_end.

use super::common::{cwd, run_hook, s_or_empty, R};
use crate::core::repo::toplevel;
use crate::core::state::clear_activity;
use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("session-end", |data| -> R<()> {
        if let Some(top) = toplevel(&cwd(data)) {
            clear_activity(&top, Some(&s_or_empty(data, "session_id")));
        }
        Ok(())
    })
}
