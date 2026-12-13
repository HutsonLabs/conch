//! `kit hook post-tool`: PostToolUse (async in Claude Code's settings). After an edit in a checkout
//! with a .devkit.toml: `kit sync` there, coalesced; then, if main moved, main's derived files and
//! a background verify (core::kit::after_main_moved).
//!
//! Python: kit/bin/kit:hook_post_tool, locked_sync.
//!
//! `kit sync` is sync/'s (run as this binary, so it switches over when sync/ is ported). The hook
//! holds the checkout's sync lock around it, as locked_sync does: a sync already running is flagged
//! to run again (`sync.again`) and this hook leaves. The `kit sync` command itself takes no lock.

use std::fs::File;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

use super::common::{cwd, run_hook, s, R};
use crate::core::kit::{after_main_moved, run_quiet};
use crate::core::pyjson::Py;
use crate::core::repo::{py_str, root_of, state_dir, toplevel, MANIFEST};
use crate::Outcome;

/// Runs of `kit sync` one hook does while others keep flagging it again (Python: no limit).
const MAX_AGAIN: usize = 50;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    run_hook("post-tool", hook)
}

fn hook(data: &Py) -> R<()> {
    let tin = match data.get("tool_input") {
        Some(v) if v.truthy() => v.clone(),
        _ => Py::Obj(Vec::new()),
    };
    if !matches!(tin, Py::Obj(_)) {
        return Err(format!("AttributeError(\"'{}' object has no attribute 'get'\")", kind(&tin)));
    }
    let where_: PathBuf = s(&tin, "file_path")
        .or_else(|| s(&tin, "notebook_path"))
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd(data));
    let Some(top) = toplevel(&where_) else { return Ok(()) };
    if !top.join(MANIFEST).is_file() {
        return Ok(());
    }
    locked_sync(&top);
    if let Some(root) = root_of(&top) {
        after_main_moved(&root);
    }
    Ok(())
}

fn kind(v: &Py) -> &'static str {
    match v {
        Py::Null => "NoneType",
        Py::Bool(_) => "bool",
        Py::Int(_) => "int",
        Py::Float(_) => "float",
        Py::Str(_) => "str",
        Py::List(_) => "list",
        Py::Obj(_) => "dict",
    }
}

/// `kit sync TOP` under `<git dir>/devkit/sync.lock`; if another holds it, flag it to run again.
pub fn locked_sync(top: &Path) {
    let Some(st) = state_dir(top, false) else { return };
    let again = st.join("sync.again");
    let Ok(lock) = File::create(st.join("sync.lock")) else { return };
    // SAFETY: flock on a descriptor we own; released when `lock` closes.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let _ = File::create(&again);
        return;
    }
    let t = py_str(top);
    for _ in 0..MAX_AGAIN {
        let _ = std::fs::remove_file(&again);
        run_quiet(&["sync", &t], top);
        if !again.exists() {
            break;
        }
    }
    drop(lock);
}
