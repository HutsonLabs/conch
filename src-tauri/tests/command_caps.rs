//! T0.3: the command inventory meta-test (docs/plans/remote-server.md,
//! "Capabilities"). Every command in `src/web/dispatch.rs` whose arm reads a
//! `conn` argument must appear exactly once in `hut_proto::caps::COMMAND_CAPS`,
//! mapped to one capability or declared `LocalOnly`, and classed as a read or
//! a mutation. A new conn-taking command therefore can't ship without a
//! decision about where it runs for a remote workspace and whether a lost
//! request may be resent.
//!
//! T8.1 tightens it for the cut-over: every such command runs on its SSH
//! workspace's hut-server session (`remote::session::Sessions`,
//! `hut_proto::caps::carrier`), with two exceptions the plan names: an SSH
//! workspace's terminals keep their own SSH channel, and local-only commands
//! stay in the app. Nothing is left of the legacy SSH arms or the
//! `HUT_REMOTE_LEGACY` switch that kept them.
//!
//! #46 adds hut-server's `term` capability for holder panes. Its `term.*`
//! requests are protocol messages, not dispatch commands, so they sit beside
//! the inventory rather than in it; an SSH workspace's terminals move to the
//! session only when its server advertises `term`, and none does yet, so
//! every assertion below about terminals is the no-`term` routing.
//!
//! Device pairing is gone (owner decision 2026-09-26): SSH is the only remote
//! transport, so `ConnKind` is local or SSH, and the carriers that existed
//! only for a paired device (its app, and refusal) go with it. The companions
//! the frontend asked only a paired device (its workspace document, a folder
//! typed for it, its language servers) are no longer served.
//!
//! The parser is deliberately plain text: a match arm is a line that starts
//! with one or more quoted command names joined by `|` and followed by `=>`,
//! and its body runs until the next such line. An arm takes `conn` when its
//! body contains `"conn"` or expands `lsp_args!()` (whose tuple ends with the
//! `conn` arg). The `#[cfg(test)]` module at the bottom of dispatch.rs is not
//! scanned.

use std::collections::{BTreeMap, BTreeSet};

use hut_proto::caps::{
    carrier, carrier_for, command_cap, command_caps, layout_requests, term_requests, Cap, Carrier, ConnKind, Route,
    COMPANIONS,
};

const DISPATCH: &str = include_str!("../src/web/dispatch.rs");

/// The command names an arm-start line matches, if it is one.
fn arm_names(line: &str) -> Option<Vec<String>> {
    let (pat, _) = line.trim_start().split_once("=>")?;
    let pat = pat.trim();
    if !pat.starts_with('"') {
        return None;
    }
    let mut names = Vec::new();
    for alt in pat.split('|') {
        let name = alt.trim().strip_prefix('"')?.strip_suffix('"')?;
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
            return None;
        }
        names.push(name.to_string());
    }
    Some(names)
}

/// Every dispatch command whose arm reads `conn`.
fn conn_commands(src: &str) -> BTreeSet<String> {
    let src = src.split("#[cfg(test)]").next().unwrap();
    let mut out = BTreeSet::new();
    let mut current: Option<(Vec<String>, String)> = None;
    let flush = |arm: Option<(Vec<String>, String)>, out: &mut BTreeSet<String>| {
        if let Some((names, body)) = arm {
            if body.contains("\"conn\"") || body.contains("lsp_args!()") {
                out.extend(names);
            }
        }
    };
    for line in src.lines() {
        if let Some(names) = arm_names(line) {
            flush(current.take(), &mut out);
            current = Some((names, String::new()));
        }
        if let Some((_, body)) = current.as_mut() {
            body.push_str(line);
            body.push('\n');
        }
    }
    flush(current, &mut out);
    out
}

#[test]
fn the_parser_sees_the_known_conn_commands() {
    // Guards the parser itself: if these vanish, dispatch.rs changed shape and
    // the inventory below would pass vacuously.
    let found = conn_commands(DISPATCH);
    for cmd in ["fs_list", "fs_write_text", "content_search", "git_status", "lsp_hover", "pty_spawn", "new_agent_launch"] {
        assert!(found.contains(cmd), "parser missed {cmd}; found {found:?}");
    }
    for local in ["cli_status", "font_families", "nav_probe"] {
        assert!(!found.contains(local), "{local} takes no conn");
    }
}

#[test]
fn every_conn_command_has_exactly_one_cap_entry() {
    let mut table: BTreeMap<&str, usize> = BTreeMap::new();
    for cap in command_caps() {
        *table.entry(cap.name).or_default() += 1;
    }
    let dupes: Vec<_> = table.iter().filter(|(_, n)| **n > 1).map(|(c, _)| *c).collect();
    assert!(dupes.is_empty(), "listed more than once in COMMAND_CAPS: {dupes:?}");

    let missing: Vec<_> = conn_commands(DISPATCH).into_iter().filter(|c| !table.contains_key(c.as_str())).collect();
    assert!(
        missing.is_empty(),
        "{} conn-taking dispatch commands have no hut_proto::caps::COMMAND_CAPS entry \
         (map each to a Cap or Route::LocalOnly, with a RequestClass): {missing:?}",
        missing.len()
    );
}

#[test]
fn the_cap_table_names_only_real_conn_commands() {
    let conn = conn_commands(DISPATCH);
    let stale: Vec<_> = command_caps().iter().map(|c| c.name).filter(|c| !conn.contains(*c)).collect();
    assert!(stale.is_empty(), "COMMAND_CAPS lists commands dispatch.rs doesn't route with a conn: {stale:?}");
}

#[test]
fn the_term_requests_are_no_dispatch_commands() {
    // `term.*` rides only the hut-proto session: no dispatch arm answers
    // it, and a dispatch command can't be named like one.
    let conn = conn_commands(DISPATCH);
    for row in term_requests() {
        assert!(row.name.starts_with("term."), "{}", row.name);
        assert_eq!(row.route, Route::Cap(Cap::Term), "{}", row.name);
        assert!(!conn.contains(row.name) && !DISPATCH.contains(&format!("\"{}\"", row.name)), "{} in dispatch.rs", row.name);
    }
    assert!(command_caps().iter().all(|c| !matches!(c.route, Route::Cap(Cap::Term))), "a dispatch command routed to term");
}

#[test]
fn the_layout_requests_are_no_dispatch_commands() {
    // `layout.*` (#57) rides only the hut-proto session, like `term.*`, and
    // the app asks for `layout` only once it applies the host's layout
    // (#58): advertising it moves no dispatch command.
    let conn = conn_commands(DISPATCH);
    for row in layout_requests() {
        assert!(row.name.starts_with("layout."), "{}", row.name);
        assert_eq!(row.route, Route::Cap(Cap::Layout), "{}", row.name);
        assert!(!conn.contains(row.name) && !DISPATCH.contains(&format!("\"{}\"", row.name)), "{} in dispatch.rs", row.name);
    }
    assert!(command_caps().iter().all(|c| !matches!(c.route, Route::Cap(Cap::Layout))), "a dispatch command routed to layout");
    let with = ["fs", "search", "git", "watch", "lsp", "agents", "term", "layout"].map(String::from);
    let without = ["fs", "search", "git", "watch", "lsp", "agents", "term"].map(String::from);
    for cmd in &conn {
        for kind in [ConnKind::Local, ConnKind::Ssh] {
            assert_eq!(carrier_for(cmd, kind, &with), carrier_for(cmd, kind, &without), "{cmd} over {kind:?}");
        }
    }
}

#[test]
fn a_hello_without_term_routes_every_command_as_today() {
    // What the app asks for today, and what hut-server serves today: no
    // `term`, so the negotiated caps change nothing.
    let today = ["fs", "search", "git", "watch", "lsp", "agents"].map(String::from);
    let mut cmds: Vec<String> = conn_commands(DISPATCH).into_iter().collect();
    cmds.extend(["pty_write", "pty_resize", "pty_kill", "cli_status"].map(String::from));
    cmds.extend(COMPANIONS.map(String::from));
    for cmd in &cmds {
        for kind in [ConnKind::Local, ConnKind::Ssh] {
            assert_eq!(carrier_for(cmd, kind, &today), carrier(cmd, kind), "{cmd} over {kind:?}");
            assert_eq!(carrier_for(cmd, kind, &[]), carrier(cmd, kind), "{cmd} over {kind:?}, no caps");
        }
    }
}

#[test]
fn a_hello_with_term_moves_only_the_terminals_to_the_session() {
    let caps = ["fs", "search", "git", "watch", "lsp", "agents", "term"].map(String::from);
    for cmd in conn_commands(DISPATCH).iter().map(String::as_str).chain(["pty_write", "pty_resize", "pty_kill"]) {
        let terminal = cmd.starts_with("pty_");
        let want = if terminal { Carrier::Session } else { carrier(cmd, ConnKind::Ssh) };
        assert_eq!(carrier_for(cmd, ConnKind::Ssh, &caps), want, "{cmd} over SSH");
        assert_eq!(carrier_for(cmd, ConnKind::Local, &caps), Carrier::App, "{cmd} on a local workspace");
    }
}

// --- T8.1: the cut-over -----------------------------------------------------------

/// The carrier every table row must have for a workspace of `kind`: its
/// hut-server session, except an SSH workspace's terminals (their own SSH
/// channel) and local-only rows (the app).
fn expected_carrier(route: Route, kind: ConnKind) -> Carrier {
    match (route, kind) {
        (Route::LocalOnly, _) => Carrier::App,
        (Route::SshTerminal, ConnKind::Ssh) => Carrier::SshChannel,
        (Route::SshTerminal | Route::Cap(_), _) => Carrier::Session,
    }
}

#[test]
fn every_conn_command_runs_on_its_workspace_session_over_ssh() {
    let mut wrong = Vec::new();
    for cmd in conn_commands(DISPATCH) {
        let Some(row) = command_cap(&cmd) else { continue };
        let want = expected_carrier(row.route, ConnKind::Ssh);
        let got = carrier(&cmd, ConnKind::Ssh);
        if got != want {
            wrong.push(format!("{cmd} over SSH: {got:?}, want {want:?}"));
        }
    }
    assert!(wrong.is_empty(), "conn commands that don't run where the cap table says: {wrong:#?}");
}

#[test]
fn ssh_terminals_stay_on_their_ssh_channel() {
    // The plan's one exception ("SSH terminals keep their own SSH channel,
    // as Zed does"), asserted by name so it
    // can't widen or vanish unnoticed.
    let terminals: Vec<&str> =
        command_caps().iter().filter(|c| c.route == Route::SshTerminal).map(|c| c.name).collect();
    assert_eq!(terminals, ["pty_spawn"], "the conn commands kept off the server for SSH");
    for cmd in ["pty_spawn", "pty_write", "pty_resize", "pty_kill"] {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::SshChannel, "{cmd} on an SSH workspace");
    }
}

#[test]
fn local_only_commands_stay_in_the_app() {
    let local: Vec<&str> = command_caps().iter().filter(|c| c.route == Route::LocalOnly).map(|c| c.name).collect();
    assert!(local.contains(&"ssh_probe") && local.contains(&"remote_state"), "{local:?}");
    for cmd in local {
        for kind in [ConnKind::Local, ConnKind::Ssh] {
            assert_eq!(carrier(cmd, kind), Carrier::App, "{cmd} over {kind:?}");
        }
    }
}

#[test]
fn the_companions_follow_their_command_to_the_session() {
    for cmd in COMPANIONS {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::Session, "{cmd} on an SSH workspace");
    }
}

#[test]
fn the_companions_are_only_those_of_a_routed_command() {
    // What is left once the three a paired device was asked about itself
    // (`anchors_load`, `resolve_local_dir`, `nav_probe`) and a terminal's
    // (`pty_write`, `pty_resize`, `pty_kill`: hut-server serves no terminal
    // since its `pty` capability went with pairing) are gone: each acts on
    // something a routed command started, and an SSH host's session serves
    // it beside that command.
    assert_eq!(
        COMPANIONS.as_slice(),
        ["fs_unwatch", "fs_watch_files", "unwatch_worktrees", "lsp_install_cancel"],
        "hut_proto::caps::COMPANIONS"
    );
}

#[test]
fn a_local_workspace_runs_everything_in_the_app() {
    for cmd in command_caps().iter().map(|c| c.name).chain(COMPANIONS).chain(["cli_status", "font_families"]) {
        assert_eq!(carrier(cmd, ConnKind::Local), Carrier::App, "{cmd} with conn: null");
    }
}

#[test]
fn an_ssh_conn_on_a_command_the_server_does_not_serve_stays_in_the_app() {
    // Its arm ignores the conn, as it always did.
    for cmd in ["cli_status", "font_families", "no_such_command"] {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::App, "{cmd} with an SSH conn");
    }
}

/// UI commands sent with a `conn` whose dispatch arm reads none, by design:
/// shell persistence on an SSH host runs over that host's own SSH channel
/// in the native window (dispatch refuses it to browsers), beside the SSH
/// terminals it keeps alive.
const UI_CONN_NOT_DISPATCHED: &[(&str, &str)] = &[
    ("holders_probe_remote", "SSH shell persistence in holders, native window only, over the host's SSH channel"),
    ("pane_list_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
    ("pane_kill_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
    (
        "pane_capture_remote",
        "a host's holder pane's screen for the agent cards, native window only: the term cap's term.snapshot when the session carries the host, else over its SSH channel",
    ),
    (
        "spaces_server_redeem",
        "Open in term.hut onto a server, native window only: the server's key over its pooled SSH connection, before any project is open there",
    ),
    (
        "spaces_server_clone",
        "Open in term.hut onto a server, native window only: git over the server's pooled SSH connection, before the project (and its session) exists",
    ),
];

/// Commands the frontend sent with a conn only to ask a paired device about
/// itself: its workspace document, a folder typed for it, its language
/// servers, and adding a folder to its own list. With pairing gone none of
/// them takes a conn any more; each is this machine's own business.
const UI_PEER_ONLY_CONN_COMMANDS: &[(&str, &str)] = &[
    ("anchors_load", "ui/src/anchors.js mirrorAll: a paired device's workspace document"),
    ("anchors_apply", "ui/src/anchors.js addPeerFolder: a folder added to a paired device's list"),
    ("resolve_local_dir", "ui/src/anchors.js: a folder typed for a paired device, resolved there"),
    ("nav_probe", "ui/src/lsp.js: which language servers a paired device has installed"),
];

/// The rest of a call's argument list: `src` up to the `)` that closes the
/// call, matching the parentheses nested in it (`makeAnchor(path)`), and
/// not counting any inside a string or template literal.
fn call_args(src: &str) -> &str {
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    for (i, c) in src.char_indices() {
        match quote {
            Some(_) if escaped => escaped = false,
            Some(_) if c == '\\' => escaped = true,
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None => match c {
                '"' | '\'' | '`' => quote = Some(c),
                '(' => depth += 1,
                ')' if depth == 0 => return &src[..i],
                ')' => depth -= 1,
                _ => {}
            },
        }
    }
    src
}

#[test]
fn the_ui_scan_reads_a_whole_argument_list() {
    // A nested call before the `conn` must not end the argument list, and a
    // `)` in a string must not either.
    let args = call_args(r#", { ops: [{ op: "upsert", anchor: makeAnchor(path) }], conn });\nnext(conn)"#);
    assert!(args.ends_with("conn }"), "{args:?}");
    let args = call_args(r#", { label: "a)", conn }) + other(conn)"#);
    assert!(args.ends_with("conn }"), "{args:?}");
}

/// Every `invoke("<cmd>", …)` in ui/src whose argument list names `conn`.
fn ui_conn_commands() -> BTreeSet<String> {
    fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap_or_else(|e| panic!("read {}: {e}", dir.display())).flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, out);
            } else if p.extension().is_some_and(|x| x == "js") {
                out.push(p);
            }
        }
    }
    let mut files = Vec::new();
    walk(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui/src"), &mut files);
    let is_ident = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$';
    let mut out = BTreeSet::new();
    for f in files {
        let src = std::fs::read_to_string(&f).unwrap();
        for (at, _) in src.match_indices("invoke(") {
            let rest = &src[at + "invoke(".len()..];
            let Some(quote) = rest.chars().next().filter(|c| *c == '"' || *c == '\'') else { continue };
            let Some(end) = rest[1..].find(quote) else { continue };
            let name = &rest[1..1 + end];
            if name.is_empty() || !name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_') {
                continue;
            }
            let args = call_args(&rest[1 + end + 1..]);
            let names_conn = args.match_indices("conn").any(|(i, _)| {
                let before = args[..i].chars().next_back();
                let after = args[i + 4..].chars().next();
                !before.is_some_and(is_ident) && !after.is_some_and(is_ident)
            });
            if names_conn {
                out.insert(name.to_string());
            }
        }
    }
    out
}

#[test]
fn every_command_the_ui_sends_with_a_conn_is_routed_by_the_cap_table() {
    let ui = ui_conn_commands();
    for cmd in ["fs_list", "fs_write_text", "git_status", "pane_list_remote"] {
        assert!(ui.contains(cmd), "the ui scan missed {cmd}; found {ui:?}");
    }
    let dispatched = conn_commands(DISPATCH);
    let unrouted: Vec<&String> = ui
        .iter()
        .filter(|c| !dispatched.contains(*c) && !COMPANIONS.contains(&c.as_str()))
        .filter(|c| !UI_CONN_NOT_DISPATCHED.iter().any(|(n, _)| n == c))
        .collect();
    assert!(
        unrouted.is_empty(),
        "the UI sends these with a conn, but their dispatch arm reads none and the cap table has no \
         row for them, so an SSH workspace's call runs in the app: {unrouted:?}"
    );
    for (name, reason) in UI_CONN_NOT_DISPATCHED {
        assert!(!reason.is_empty() && ui.contains(*name), "{name}: no longer sent with a conn; drop it");
    }
}

#[test]
fn the_ui_no_longer_sends_a_paired_devices_questions_with_a_conn() {
    let ui = ui_conn_commands();
    let left: Vec<String> = UI_PEER_ONLY_CONN_COMMANDS
        .iter()
        .filter(|(cmd, _)| ui.contains(*cmd))
        .map(|(cmd, why)| format!("{cmd} ({why})"))
        .collect();
    assert!(left.is_empty(), "the UI still sends these with a conn, for a paired device: {left:#?}");
}

/// `src/` of the app, every `.rs` file but the tests at the bottom of each.
fn app_sources() -> Vec<(String, String)> {
    fn walk(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                walk(&p, out);
            } else if p.extension().is_some_and(|x| x == "rs") {
                out.push(p);
            }
        }
    }
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    walk(&root, &mut files);
    files
        .into_iter()
        .map(|f| {
            let src = std::fs::read_to_string(&f).unwrap();
            // Up to the first top-level `#[cfg(test)]` (the test modules); an
            // indented one is a test-only field or helper inside app code.
            let code = src.split("\n#[cfg(test)]").next().unwrap().to_string();
            (f.strip_prefix(&root).unwrap().to_string_lossy().into_owned(), code)
        })
        .collect()
}

#[test]
fn the_legacy_switches_are_gone() {
    let mut found = Vec::new();
    for (file, code) in app_sources() {
        for switch in ["HUT_REMOTE_LEGACY"] {
            if code.contains(switch) {
                found.push(format!("{file}: {switch}"));
            }
        }
    }
    assert!(found.is_empty(), "the cut-over leaves no way back to the legacy paths: {found:?}");
}

#[test]
fn the_legacy_ssh_workspace_path_is_gone() {
    // ssh.rs keeps connect, auth, host keys, install and terminals; the
    // SFTP/exec file, search and git arms that served workspaces go.
    let ssh = app_sources().into_iter().find(|(f, _)| f == "ssh.rs").expect("src/ssh.rs").1;
    let legacy = [
        "sftp_list",
        "sftp_read_text",
        "sftp_read_bytes",
        "sftp_write_text",
        "sftp_create",
        "sftp_rename",
        "sftp_upload",
        "sftp_realpath",
        "remote_trash",
        "remote_git_ignored",
        "remote_search",
        "remote_content_search",
    ];
    let left: Vec<&str> = legacy.iter().copied().filter(|f| ssh.contains(&format!("fn {f}("))).collect();
    assert!(left.is_empty(), "legacy SSH workspace arms still in ssh.rs: {left:?}");
    for keep in ["fn spawn_pty(", "fn upload_sftp(", "fn upload_scp(", "fn probe("] {
        assert!(ssh.contains(keep), "ssh.rs lost {keep}, which the plan keeps");
    }
}
