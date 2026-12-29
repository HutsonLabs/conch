//! Agent control leaves the UI, and the backend commands left without a
//! caller go with it (owner decisions 2026-09-26; docs/plans/remote-server.md,
//! "Coordinator log", "Agent control leaves the UI").
//!
//! Nothing in the app answers a stalled permission prompt (the ⌘⇧A fleet
//! palette's old ⌥A / ⌥D; the palette itself is gone too, see
//! tests/no_fleet_notify.rs), stops an agent (⌥⌫) or deletes one (⇧⌥⌫).
//! ui/test/noAgentControl.test.js
//! pins the UI half. This suite pins that the commands only those keys, the
//! Fleet dashboard, the sessions drawer and the diff inbox called are gone
//! everywhere a command lives — the Tauri registry in main.rs, the web
//! dispatch arms, `hut_proto::caps::COMMAND_CAPS` and conch-server's handlers —
//! along with the code only they ran:
//!
//! - `agent_answer_permission`: the answer write path (src/answers.rs and
//!   `hut_core::answers`);
//! - `agent_stop`, `agent_forget`, `agents_stop_all`, `agents_clear_all`:
//!   `hut_core::agents::stop` / `forget` and their scripts (the listing's
//!   14-day prune still keeps the agents dir from growing);
//! - `sessions_list`, `sessions_clear`, `session_delete`,
//!   `session_transcript`, `claude_processes`: the CLI's session history,
//!   lib.rs's parsers for it and `hut_core::sessions`;
//! - `git_changed_files`: `hut_core::git::changed_files` and its porcelain
//!   `-z` parser (the git status service reads a repo's changes now).
//!
//! The earlier removals (`agent_answer_text`, `claude_agents_registry`,
//! `usage_fetch`) ride along in the list so none of them comes back.
//!
//! What agent launching, ⌘⇧Y review, `th agent run` and the remaining
//! routed commands use is pinned as kept.
//!
//! One part came back on 2026-10-26: the notch answered Claude Code's
//! permission prompts through its PermissionRequest hook. The notch was
//! removed (2026-12-22), and with it that answer path; the old one
//! (`agent_answer_permission`, keystrokes into the PTY) stays gone with stop
//! and delete.
//!
//! Ending a session came back to the UI on 2026-11-01 (owner request), but
//! not through these: the Shell sessions list stops an agent's tmux shell with
//! `tmux_kill` / `tmux_kill_remote`, the Shell sessions panel's Stop, which
//! this suite never listed.
//!
//! A plain-text scan of the sources, like tests/no_fleet_notify.rs: whole-line
//! comments are dropped first, so a name only counts where it is code.
//! Needs nothing — no daemon, no Docker.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// Every command deleted with agent control and the removed surfaces.
const GONE: [&str; 14] = [
    "agent_answer_permission",
    "agent_answer_text",
    "agent_stop",
    "agent_forget",
    "agents_stop_all",
    "agents_clear_all",
    "sessions_list",
    "sessions_clear",
    "session_delete",
    "session_transcript",
    "claude_processes",
    "claude_agents_registry",
    "git_changed_files",
    "usage_fetch",
];

/// The src-tauri directory.
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// `path` with its whole-line comments (`//`, `///`, `//!`) blanked, lines
/// kept so numbers hold.
fn code(path: &Path) -> String {
    let src = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    src.lines()
        .map(|l| if l.trim_start().starts_with("//") { "" } else { l })
        .collect::<Vec<_>>()
        .join("\n")
}

fn app_code(rel: &str) -> String {
    code(&root().join(rel))
}

/// Every `.rs` file under `dir`, recursively.
fn rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            rust_files(&p, out);
        } else if p.extension().is_some_and(|x| x == "rs") {
            out.push(p);
        }
    }
}

/// The app's `src/` and every crate's `src/`.
fn sources() -> Vec<PathBuf> {
    let mut out = Vec::new();
    rust_files(&root().join("src"), &mut out);
    for c in std::fs::read_dir(root().join("crates")).unwrap().flatten() {
        let src = c.path().join("src");
        if src.is_dir() {
            rust_files(&src, &mut out);
        }
    }
    out
}

/// Every name in lib.rs's `generate_handler![…]`, with its path.
fn tauri_commands() -> Vec<String> {
    let main = app_code("src/lib.rs");
    let start = main.find("generate_handler![").expect("lib.rs registers commands");
    // `#[cfg(desktop)]` lines mark the commands a mobile build leaves out;
    // they are still registered, so they count.
    let body: String = main[start + "generate_handler![".len()..]
        .lines()
        .filter(|l| !l.trim_start().starts_with("#["))
        .collect::<Vec<_>>()
        .join("\n");
    let end = body.find(']').expect("the registry closes");
    body[..end].split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
}

/// Whether the registry holds `name`, bare or behind a module path.
fn registered(commands: &[String], name: &str) -> bool {
    commands.iter().any(|c| c == name || c.ends_with(&format!("::{name}")))
}

/// Every command name a `web/dispatch.rs` match arm starts with.
fn dispatch_commands() -> BTreeSet<String> {
    let dispatch = app_code("src/web/dispatch.rs");
    let mut out = BTreeSet::new();
    for line in dispatch.lines() {
        let Some((pat, _)) = line.trim_start().split_once("=>") else { continue };
        let pat = pat.trim();
        if !pat.starts_with('"') {
            continue;
        }
        for alt in pat.split('|') {
            let alt = alt.trim().split(" if ").next().unwrap().trim();
            if let Some(name) = alt.strip_prefix('"').and_then(|a| a.strip_suffix('"')) {
                out.insert(name.to_string());
            }
        }
    }
    out
}

/// Whether `text` holds `word` as a whole identifier (not inside a longer
/// one: `agent_stop` must not match `agent_stops`).
fn has_ident(text: &str, word: &str) -> bool {
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(word).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + word.len()..].chars().next();
        !before.is_some_and(ident) && !after.is_some_and(ident)
    })
}

/// Every `.rs` file under conch-server's `src/`.
fn server_sources() -> Vec<PathBuf> {
    let mut out = Vec::new();
    rust_files(&root().join("crates/conch-server/src"), &mut out);
    out
}

#[test]
fn the_scan_parses_what_it_reads() {
    // Guards every scan below against passing vacuously.
    let commands = tauri_commands();
    assert!(registered(&commands, "agents_list") && registered(&commands, "fs_list"), "{commands:?}");
    let dispatch = dispatch_commands();
    assert!(dispatch.contains("fs_list") && dispatch.contains("agents_list"), "{dispatch:?}");
    assert!(hut_proto::caps::command_cap("agents_list").is_some(), "COMMAND_CAPS parsed");
    assert!(has_ident("x(\"agent_stop\")", "agent_stop"));
    assert!(!has_ident("agent_stops", "agent_stop"));
    assert!(!has_ident("my_agent_stop", "agent_stop"));
}

#[test]
fn no_deleted_command_is_a_tauri_command() {
    let commands = tauri_commands();
    let left: Vec<&str> = GONE.iter().copied().filter(|g| registered(&commands, g)).collect();
    assert!(left.is_empty(), "still in lib.rs's generate_handler: {left:?}");
}

#[test]
fn no_deleted_command_has_a_web_dispatch_arm() {
    let dispatch = dispatch_commands();
    let left: Vec<&str> = GONE.iter().copied().filter(|g| dispatch.contains(*g)).collect();
    assert!(left.is_empty(), "web::dispatch still answers: {left:?}");
}

#[test]
fn no_deleted_command_has_a_protocol_row() {
    let left: Vec<&str> = GONE.iter().copied().filter(|g| hut_proto::caps::command_cap(g).is_some()).collect();
    assert!(left.is_empty(), "COMMAND_CAPS still lists: {left:?}");
    let rows: Vec<&str> = hut_proto::caps::command_caps().iter().map(|c| c.name).filter(|n| GONE.contains(n)).collect();
    assert!(rows.is_empty(), "command_caps() still lists: {rows:?}");
}

#[test]
fn conch_server_serves_no_deleted_command() {
    let mut found = Vec::new();
    for path in server_sources() {
        let text = code(&path);
        for gone in GONE {
            if text.contains(&format!("\"{gone}\"")) {
                found.push(format!("{}: {gone}", path.strip_prefix(root()).unwrap().display()));
            }
        }
    }
    assert!(found.is_empty(), "conch-server still names: {found:#?}");
}

#[test]
fn no_source_names_a_deleted_command() {
    // Everywhere else a command could hide: the session's verify-before-retry
    // arms, a CLI verb, a function still named after one, a test left behind.
    let mut found = Vec::new();
    for path in sources() {
        for (n, line) in code(&path).lines().enumerate() {
            for gone in GONE {
                if has_ident(line, gone) {
                    let rel = path.strip_prefix(root()).unwrap().display().to_string();
                    found.push(format!("{rel}:{}: {}", n + 1, line.trim()));
                }
            }
        }
    }
    assert!(found.is_empty(), "the deleted commands are still named in code: {found:#?}");
}

#[test]
fn the_answer_write_path_is_gone() {
    assert!(!root().join("src/answers.rs").exists(), "src-tauri/src/answers.rs still exists");
    assert!(!app_code("src/lib.rs").contains("mod answers;"), "lib.rs still declares mod answers");
    assert!(!root().join("crates/hut-core/src/answers.rs").exists(), "hut_core::answers still exists");
    let lib = code(&root().join("crates/hut-core/src/lib.rs"));
    assert!(lib.contains("pub mod agents;"), "hut-core's lib.rs parsed");
    assert!(!lib.contains("mod answers;"), "hut-core still declares answers");
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    assert!(!has_ident(&handlers, "answers"), "conch-server still imports hut_core::answers");
}

#[test]
fn stop_and_forget_are_gone_from_hut_core() {
    let agents = code(&root().join("crates/hut-core/src/agents.rs"));
    assert!(agents.contains("pub fn list("), "hut-core's agents.rs parsed");
    for gone in ["pub fn stop(", "pub fn forget(", "fn stop_script(", "fn forget_script(", "fn bulk("] {
        assert!(!agents.contains(gone), "hut_core::agents still defines `{gone}`");
    }
    let app = app_code("src/agents.rs");
    for gone in ["hut_core::agents::stop", "hut_core::agents::forget"] {
        assert!(!app.contains(gone), "src/agents.rs still calls {gone}");
    }
}

#[test]
fn the_session_history_is_gone() {
    assert!(!root().join("crates/hut-core/src/sessions.rs").exists(), "hut_core::sessions still exists");
    let lib = code(&root().join("crates/hut-core/src/lib.rs"));
    assert!(!lib.contains("mod sessions;"), "hut-core still declares sessions");
    let main = app_code("src/lib.rs");
    for gone in ["fn parse_session_head(", "fn is_title_record(", "fn check_session_id(", "fn parse_transcript(",
        "TRANSCRIPT_BYTE_CAP", ".claude/projects"] {
        assert!(!main.contains(gone), "lib.rs still has `{gone}`");
    }
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    assert!(!has_ident(&handlers, "sessions"), "conch-server still imports hut_core::sessions");
}

#[test]
fn changed_files_is_gone_from_hut_core() {
    let git = code(&root().join("crates/hut-core/src/git.rs"));
    assert!(git.contains("pub fn status_letter("), "hut-core's git.rs parsed");
    for gone in ["pub fn changed_files(", "fn parse_status_z(", "struct ChangedFile", "fn is_conflict("] {
        assert!(!git.contains(gone), "hut_core::git still defines `{gone}`");
    }
}

#[test]
fn what_launching_review_and_the_cli_use_stays() {
    let commands = tauri_commands();
    let dispatch = dispatch_commands();
    for kept in ["new_agent_launch", "agents_list", "agent_context", "git_status"] {
        assert!(registered(&commands, kept), "{kept} left the Tauri registry");
        assert!(dispatch.contains(kept), "{kept} left web::dispatch");
    }
    for kept in ["new_agent_launch", "agents_list", "agent_context", "claude_trust_status", "git_status"] {
        assert!(hut_proto::caps::command_cap(kept).is_some(), "{kept} left COMMAND_CAPS");
    }
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    for kept in ["new_agent_launch", "agents_list", "agent_context", "claude_trust_status", "git_status"] {
        assert!(handlers.contains(&format!("\"{kept}\"")), "conch-server stopped answering {kept}");
    }
    let agents = code(&root().join("crates/hut-core/src/agents.rs"));
    for kept in ["pub fn list(", "pub fn spawn(", "pub fn new_agent_launch("] {
        assert!(agents.contains(kept), "hut_core::agents lost `{kept}`");
    }
    // `th agent run` spawns through the app's agents module.
    let cli = app_code("src/cli.rs");
    assert!(cli.contains("crate::agents::spawn_with"), "th agent run lost its spawn");
    // Pane control on the host (#59): `th split/send/read/wait` over ctl.sock.
    let ctl = code(&root().join("crates/conch-server/src/ctl.rs"));
    for kept in ["pane.split", "pane.send", "term.read", "term.wait"] {
        assert!(ctl.contains(&format!("\"{kept}\"")), "ctl.sock stopped answering {kept}");
    }
}
