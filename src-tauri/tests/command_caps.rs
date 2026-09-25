//! T0.3: the command inventory meta-test (docs/plans/remote-server.md,
//! "Capabilities"). Every command in `src/web/dispatch.rs` whose arm reads a
//! `conn` argument must appear exactly once in `hut_proto::caps::COMMAND_CAPS`,
//! mapped to one capability or declared `LocalOnly`, and classed as a read or
//! a mutation. A new conn-taking command therefore can't ship without a
//! decision about where it runs for a remote workspace and whether a lost
//! request may be resent.
//!
//! T8.1 tightens it for the cut-over: every such command runs on its
//! workspace's hut-server session (`remote::session::Sessions`) for SSH
//! hosts and paired devices alike (`hut_proto::caps::carrier`), with two
//! exceptions the plan names: an SSH workspace's terminals keep their own
//! SSH channel, and local-only commands stay in the app. A paired device has
//! one more: a change to its own workspace list runs in its app, the only
//! place that list lives (`Carrier::Device`). Nothing is left of
//! the legacy SSH arms, peer `dispatch/1` forwarding, or the
//! `HUT_REMOTE_LEGACY`/`HUT_PEER_LEGACY` switches that kept them.
//!
//! The parser is deliberately plain text: a match arm is a line that starts
//! with one or more quoted command names joined by `|` and followed by `=>`,
//! and its body runs until the next such line. An arm takes `conn` when its
//! body contains `"conn"` or expands `lsp_args!()` (whose tuple ends with the
//! `conn` arg). The `#[cfg(test)]` module at the bottom of dispatch.rs is not
//! scanned.

use std::collections::{BTreeMap, BTreeSet};

use hut_proto::caps::{carrier, command_cap, command_caps, Carrier, ConnKind, Route, COMPANIONS};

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
    let mut flush = |arm: Option<(Vec<String>, String)>, out: &mut BTreeSet<String>| {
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
    for local in ["cli_status", "font_families", "peer_list", "nav_probe"] {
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
fn every_conn_command_runs_on_its_workspace_session_over_ssh_and_peer() {
    let mut wrong = Vec::new();
    for cmd in conn_commands(DISPATCH) {
        let Some(row) = command_cap(&cmd) else { continue };
        for kind in [ConnKind::Ssh, ConnKind::Peer] {
            let want = expected_carrier(row.route, kind);
            let got = carrier(&cmd, kind);
            if got != want {
                wrong.push(format!("{cmd} over {kind:?}: {got:?}, want {want:?}"));
            }
        }
    }
    assert!(wrong.is_empty(), "conn commands that don't run where the cap table says: {wrong:#?}");
}

#[test]
fn ssh_terminals_stay_on_their_ssh_channel_and_a_devices_run_on_its_server() {
    // The plan's one exception ("SSH terminals keep today's
    // tmux-over-SSH-channel path, as Zed does"), asserted by name so it
    // can't widen or vanish unnoticed.
    let terminals: Vec<&str> =
        command_caps().iter().filter(|c| c.route == Route::SshTerminal).map(|c| c.name).collect();
    assert_eq!(terminals, ["pty_spawn"], "the conn commands kept off the server for SSH");
    for cmd in ["pty_spawn", "pty_write", "pty_resize", "pty_kill"] {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::SshChannel, "{cmd} on an SSH workspace");
        assert_eq!(carrier(cmd, ConnKind::Peer), Carrier::Session, "{cmd} on a paired device");
    }
}

#[test]
fn local_only_commands_stay_in_the_app() {
    let local: Vec<&str> = command_caps().iter().filter(|c| c.route == Route::LocalOnly).map(|c| c.name).collect();
    assert!(local.contains(&"ssh_probe") && local.contains(&"remote_state"), "{local:?}");
    for cmd in local {
        for kind in [ConnKind::Local, ConnKind::Ssh, ConnKind::Peer] {
            assert_eq!(carrier(cmd, kind), Carrier::App, "{cmd} over {kind:?}");
        }
    }
}

#[test]
fn the_companions_follow_their_command_to_the_session() {
    for cmd in COMPANIONS.iter().filter(|c| !c.starts_with("pty_")) {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::Session, "{cmd} on an SSH workspace");
        assert_eq!(carrier(cmd, ConnKind::Peer), Carrier::Session, "{cmd} on a paired device");
    }
}

#[test]
fn a_local_workspace_runs_everything_in_the_app() {
    for cmd in command_caps().iter().map(|c| c.name).chain(COMPANIONS).chain(["cli_status", "font_families"]) {
        assert_eq!(carrier(cmd, ConnKind::Local), Carrier::App, "{cmd} with conn: null");
    }
}

#[test]
fn a_paired_device_runs_nothing_its_server_does_not_serve() {
    // `dispatch/1` used to run any command on the device. With it gone, a
    // command the server doesn't serve is refused for a device, never run
    // here on a path that names the device's disk. An SSH conn on such a
    // command is ignored by its arm, as it always was.
    for cmd in ["cli_status", "font_families", "peer_list", "no_such_command"] {
        assert_eq!(carrier(cmd, ConnKind::Peer), Carrier::Refused, "{cmd} at a paired device");
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::App, "{cmd} with an SSH conn");
    }
}

/// UI commands sent with a `conn` whose dispatch arm reads none, by design:
/// shell persistence on an SSH host runs over that host's own SSH channel
/// in the native window (dispatch refuses it to browsers), beside the SSH
/// terminals it keeps alive.
const UI_CONN_NOT_DISPATCHED: &[(&str, &str)] = &[
    ("tmux_probe_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
    ("tmux_list_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
    ("tmux_kill_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
    ("tmux_style_remote", "SSH shell persistence, native window only, over the host's SSH channel"),
];

/// UI commands the frontend sends with a paired device's `conn`. Each used
/// to reach the device over `dispatch/1`; after the cut-over each must run
/// on the device's hut-server session, or the feature breaks.
const UI_PEER_COMMANDS: &[(&str, &str)] = &[
    ("anchors_load", "ui/src/anchors.js mirrorAll: the device's workspace document"),
    ("resolve_local_dir", "ui/src/anchors.js: a folder typed for a paired device, resolved there"),
    ("nav_probe", "ui/src/lsp.js probes: which language servers the device has installed"),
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
    // addPeerFolder's call: a nested call before the `conn` must not end
    // the argument list, and a `)` in a string must not either.
    let args = call_args(r#", { ops: [{ op: "upsert", anchor: makeAnchor(path) }], conn });\nnext(conn)"#);
    assert!(args.ends_with("conn }"), "{args:?}");
    let args = call_args(r#", { label: "a)", conn }) + other(conn)"#);
    assert!(args.ends_with("conn }"), "{args:?}");
}

/// UI commands the frontend sends with a paired device's `conn` to change
/// the device's own state, which lives in its app, not in anything its
/// hut-server serves. Each used to reach the device over `dispatch/1`;
/// after the cut-over each must run in the device's app (`Carrier::Device`),
/// or the feature breaks.
const UI_DEVICE_COMMANDS: &[(&str, &str)] =
    &[("anchors_apply", "ui/src/anchors.js addPeerFolder: a folder added to the device's own workspace list")];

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
    for cmd in ["fs_list", "anchors_load", "anchors_apply", "resolve_local_dir", "nav_probe", "tmux_list_remote"] {
        assert!(ui.contains(cmd), "the ui scan missed {cmd}; found {ui:?}");
    }
    let dispatched = conn_commands(DISPATCH);
    let unrouted: Vec<&String> = ui
        .iter()
        .filter(|c| !dispatched.contains(*c) && !COMPANIONS.contains(&c.as_str()))
        .filter(|c| !UI_CONN_NOT_DISPATCHED.iter().any(|(n, _)| n == c))
        .filter(|c| carrier(c, ConnKind::Peer) != Carrier::Device)
        .collect();
    assert!(
        unrouted.is_empty(),
        "the UI sends these with a conn, but their dispatch arm reads none and the cap table has no \
         row for them, so an SSH or peer workspace's call runs in the app: {unrouted:?}"
    );
    for (name, reason) in UI_CONN_NOT_DISPATCHED {
        assert!(!reason.is_empty() && ui.contains(*name), "{name}: no longer sent with a conn; drop it");
    }
}

#[test]
fn what_the_ui_sends_a_paired_device_runs_on_its_server() {
    let ui = ui_conn_commands();
    for (cmd, why) in UI_PEER_COMMANDS {
        assert!(ui.contains(*cmd), "{cmd} is no longer sent with a conn ({why}); drop it here");
        assert_eq!(carrier(cmd, ConnKind::Peer), Carrier::Session, "{cmd} ({why})");
    }
    for (cmd, why) in UI_DEVICE_COMMANDS {
        assert!(ui.contains(*cmd), "{cmd} is no longer sent with a conn ({why}); drop it here");
        assert_eq!(carrier(cmd, ConnKind::Peer), Carrier::Device, "{cmd} ({why})");
    }
}

#[test]
fn a_devices_own_state_changes_in_its_app_and_nothing_else_does() {
    // The device's app runs exactly these for a client, and only for a
    // paired device: an SSH workspace's (and a local one's) workspace list
    // is this machine's own.
    let device: Vec<&str> = ["anchors_apply", "anchors_load", "fs_list", "cli_status", "peer_list", "no_such_command"]
        .into_iter()
        .filter(|c| carrier(c, ConnKind::Peer) == Carrier::Device)
        .collect();
    assert_eq!(device, ["anchors_apply"], "the commands a device's app runs for a client");
    for kind in [ConnKind::Local, ConnKind::Ssh] {
        assert_eq!(carrier("anchors_apply", kind), Carrier::App, "anchors_apply over {kind:?}");
    }
}

#[test]
fn nothing_the_ui_sends_a_paired_device_is_refused() {
    // The scan can't tell which conn a call carries, so this holds every
    // conn command the UI sends to it, less those only ever sent with an SSH
    // conn (`UI_CONN_NOT_DISPATCHED`).
    let refused: Vec<String> = ui_conn_commands()
        .into_iter()
        .filter(|c| !UI_CONN_NOT_DISPATCHED.iter().any(|(n, _)| n == c))
        .filter(|c| carrier(c, ConnKind::Peer) == Carrier::Refused)
        .collect();
    assert!(refused.is_empty(), "the UI sends these to a paired device, which refuses them: {refused:?}");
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
            let code = src.split("#[cfg(test)]").next().unwrap().to_string();
            (f.strip_prefix(&root).unwrap().to_string_lossy().into_owned(), code)
        })
        .collect()
}

#[test]
fn the_legacy_switches_are_gone() {
    let mut found = Vec::new();
    for (file, code) in app_sources() {
        for switch in ["HUT_REMOTE_LEGACY", "HUT_PEER_LEGACY"] {
            if code.contains(switch) {
                found.push(format!("{file}: {switch}"));
            }
        }
    }
    assert!(found.is_empty(), "the cut-over leaves no way back to the legacy paths: {found:?}");
}

#[test]
fn peer_dispatch_forwarding_is_gone() {
    let mut found = Vec::new();
    for (file, code) in app_sources() {
        if code.contains("route::forward") || (file == "peer/route.rs" && code.contains("fn forward")) {
            found.push(file);
        }
    }
    assert!(found.is_empty(), "whole frames still forwarded over dispatch/1 in {found:?}");
    let dispatch = DISPATCH.split("#[cfg(test)]").next().unwrap();
    for gone in ["legacy()", "fn local_conn"] {
        assert!(!dispatch.contains(gone), "web/dispatch.rs still has {gone}");
    }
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
