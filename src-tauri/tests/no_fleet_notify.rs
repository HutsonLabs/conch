//! The Fleet dashboard and Notifications experiments are gone (owner request
//! 2026-09-26; docs/plans/remote-server.md, "Coordinator log"). The UI half
//! is pinned by ui/test/noFleetNotify.test.js; this suite pins what the
//! backend kept only for them:
//!
//! - `announce.rs`, the poller that turned the agents directory into
//!   `announce://event` for the bell's unattended-agents feed — nothing
//!   listens for the event any more;
//! - `tauri-plugin-notification`, its `notification:default` capability and
//!   the plugin's registration — no surface raises an OS banner;
//! - `set_dock_badge`, which numbered the dock icon from the fleet's poll of
//!   blocked agents — its one caller was that poll;
//! - `housekeep.rs` (the session tree, a run's footprint, and the broom
//!   drawer's scan, removal and auto-clean across many repos) and `usage.rs`
//!   (the plan-limit rings): only the dashboard's cards and drawer called
//!   them, and `housekeep_remove` / `housekeep_autoclean` delete worktrees and
//!   branches, which is no command to leave lying around with no caller;
//! - the conch-server rows that served that sweep and those cards on an SSH
//!   host (`housekeep_scan_repo`, `housekeep_remove_leftover`,
//!   `housekeep_session_tree`, `housekeep_footprint`), their handlers, and
//!   `hut_core::housekeep` behind them: the app was their only client;
//! - `agent_answer_text` (a card's one-line reply field) and
//!   `claude_agents_registry` (every `claude` on a host, for the dashboard
//!   and the sessions drawer): Tauri command, web arm, protocol row and
//!   conch-server handler all go, because no surface that survived calls them.
//!
//! The ⌘⇧A fleet palette followed (owner request 2026-10-10), and with it
//! the backend only the palette's list needed: `fleet.rs` and its
//! `fleet_list` command, the state-deriving `adapters/`, hut-core's dir
//! snapshot and conch-server's `snapshots` flag on `agents_list`. ⌘⇧Y review
//! and the new-agent dialog, its other readers, ask `agents_list` and the
//! open workspaces instead.
//!
//! What stays is pinned too, so the removal can't take it along:
//! `agents_list` and `new_agent_launch`. (`agent_answer_permission` went when
//! agent control left the UI; tests/no_agent_control.rs pins its removal.)
//!
//! A plain-text scan of the sources, like tests/no_peer.rs: whole-line
//! comments are dropped first, so the words only count where they are code.
//! Needs nothing — no daemon, no Docker.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// The src-tauri directory.
fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

/// `path` with its whole-line comments (`//`, `///`, `//!`) blanked, lines
/// kept so numbers hold. A trailing comment on a code line survives; the
/// needles below are string literals and paths, which comments don't spell.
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

/// The `[dependencies]` tables of src-tauri/Cargo.toml, by crate name.
fn app_dependencies() -> BTreeSet<String> {
    let toml = std::fs::read_to_string(root().join("Cargo.toml")).unwrap();
    let mut out = BTreeSet::new();
    let mut in_deps = false;
    for line in toml.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            in_deps = line == "[dependencies]" || line.ends_with(".dependencies]");
            continue;
        }
        if in_deps && !line.starts_with('#') {
            if let Some((name, _)) = line.split_once('=') {
                out.insert(name.trim().to_string());
            }
        }
    }
    out
}

#[test]
fn the_announce_poller_is_gone() {
    assert!(!root().join("src/announce.rs").exists(), "src-tauri/src/announce.rs still exists");
    let main = app_code("src/lib.rs");
    assert!(!main.contains("mod announce;"), "lib.rs still declares mod announce");
    assert!(!main.contains("announce::"), "lib.rs still starts the announce poller");
}

#[test]
fn no_source_emits_the_announce_event() {
    let mut found = Vec::new();
    for path in sources() {
        for (n, line) in code(&path).lines().enumerate() {
            if line.contains("\"announce://") {
                let rel = path.strip_prefix(root()).unwrap().display().to_string();
                found.push(format!("{rel}:{}: {}", n + 1, line.trim()));
            }
        }
    }
    assert!(found.is_empty(), "announce:// is still emitted: {found:#?}");
}

#[test]
fn the_notification_plugin_is_gone() {
    let deps = app_dependencies();
    assert!(deps.contains("hut-core") && deps.contains("tauri"), "Cargo.toml parsed: {deps:?}");
    assert!(!deps.contains("tauri-plugin-notification"), "tauri-plugin-notification is still a dependency");
    let main = app_code("src/lib.rs");
    assert!(!main.contains("tauri_plugin_notification"), "lib.rs still registers the notification plugin");
    for e in std::fs::read_dir(root().join("capabilities")).unwrap().flatten() {
        let text = std::fs::read_to_string(e.path()).unwrap();
        assert!(
            !text.contains("\"notification:"),
            "{} still grants a notification permission",
            e.path().display()
        );
    }
}

#[test]
fn nothing_badges_the_dock() {
    let commands = tauri_commands();
    assert!(commands.iter().any(|c| c.ends_with("agents_list")), "the registry parsed: {commands:?}");
    let badge: Vec<&String> = commands.iter().filter(|c| c.ends_with("set_dock_badge")).collect();
    assert!(badge.is_empty(), "set_dock_badge is still a Tauri command");
    let dispatch = dispatch_commands();
    assert!(dispatch.contains("fs_list"), "the arms parsed: {dispatch:?}");
    assert!(!dispatch.contains("set_dock_badge"), "web::dispatch still answers set_dock_badge");
    assert!(!app_code("src/lib.rs").contains("set_badge_count"), "lib.rs still sets a dock badge");
}

#[test]
fn the_fleet_palettes_backend_is_gone() {
    for gone in ["src/fleet.rs", "src/adapters"] {
        assert!(!root().join(gone).exists(), "src-tauri/{gone} still exists");
    }
    let main = app_code("src/lib.rs");
    for decl in ["mod fleet;", "mod adapters;"] {
        assert!(!main.contains(decl), "lib.rs still declares {decl}");
    }
    let commands = tauri_commands();
    let dispatch = dispatch_commands();
    assert!(!commands.iter().any(|c| c.ends_with("fleet_list")), "fleet_list is still a Tauri command");
    assert!(!dispatch.contains("fleet_list"), "web::dispatch still answers fleet_list");
    let core = code(&root().join("crates/hut-core/src/agents.rs"));
    assert!(core.contains("pub fn list("), "hut-core's agents.rs parsed");
    assert!(!core.contains("pub fn snapshot("), "hut_core::agents still snapshots an agent's dir");
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    assert!(!handlers.contains("\"snapshots\""), "conch-server's agents_list still takes `snapshots`");
}

#[test]
fn the_new_agent_dialog_and_review_keep_their_backend() {
    let commands = tauri_commands();
    let dispatch = dispatch_commands();
    for kept in ["agents_list", "new_agent_launch"] {
        assert!(commands.iter().any(|c| c.ends_with(kept)), "{kept} left the Tauri registry");
        assert!(dispatch.contains(kept), "{kept} left web::dispatch");
    }
}

#[test]
fn the_dashboards_housekeeping_and_usage_commands_are_gone() {
    for gone in ["src/housekeep.rs", "src/usage.rs"] {
        assert!(!root().join(gone).exists(), "src-tauri/{gone} still exists");
    }
    let main = app_code("src/lib.rs");
    for decl in ["mod housekeep;", "mod usage;"] {
        assert!(!main.contains(decl), "lib.rs still declares {decl}");
    }
    let is_gone = |c: &str| c.contains("housekeep_") || c.ends_with("usage_fetch");
    let commands = tauri_commands();
    assert!(commands.iter().any(|c| c.ends_with("agents_list")), "the registry parsed: {commands:?}");
    let registered: Vec<&String> = commands.iter().filter(|c| is_gone(c)).collect();
    assert!(registered.is_empty(), "still Tauri commands: {registered:?}");
    let dispatch = dispatch_commands();
    assert!(dispatch.contains("fs_list"), "the arms parsed: {dispatch:?}");
    let answered: Vec<&String> = dispatch.iter().filter(|c| is_gone(c)).collect();
    assert!(answered.is_empty(), "web::dispatch still answers: {answered:?}");
}

#[test]
fn the_housekeeping_protocol_rows_go_with_the_sweep() {
    let rows: Vec<&str> =
        hut_proto::caps::command_caps().iter().map(|c| c.name).filter(|n| n.starts_with("housekeep_")).collect();
    assert!(rows.is_empty(), "COMMAND_CAPS still lists {rows:?}");
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    assert!(handlers.contains("\"agent_context\""), "the handlers parsed");
    assert!(!handlers.contains("\"housekeep_"), "conch-server still answers a housekeep_* request");
    assert!(!root().join("crates/hut-core/src/housekeep.rs").exists(), "hut_core::housekeep still exists");
    assert!(!code(&root().join("crates/hut-core/src/lib.rs")).contains("mod housekeep"), "hut-core still declares housekeep");
    assert!(
        !app_code("src/remote/session.rs").contains("\"housekeep_"),
        "the session still verifies a housekeep_* mutation"
    );
}

#[test]
fn the_cards_reply_and_the_cli_registry_go_with_the_dashboard() {
    const GONE: [&str; 2] = ["agent_answer_text", "claude_agents_registry"];
    let commands = tauri_commands();
    assert!(commands.iter().any(|c| c.ends_with("agents_list")), "the registry parsed: {commands:?}");
    let dispatch = dispatch_commands();
    assert!(dispatch.contains("fs_list"), "the arms parsed: {dispatch:?}");
    let handlers = code(&root().join("crates/conch-server/src/handlers.rs"));
    assert!(handlers.contains("\"agent_context\""), "the handlers parsed");
    for gone in GONE {
        assert!(!commands.iter().any(|c| c.ends_with(gone)), "{gone} is still a Tauri command");
        assert!(!dispatch.contains(gone), "web::dispatch still answers {gone}");
        assert!(hut_proto::caps::command_cap(gone).is_none(), "COMMAND_CAPS still lists {gone}");
        assert!(!handlers.contains(&format!("\"{gone}\"")), "conch-server still answers {gone}");
    }
}
