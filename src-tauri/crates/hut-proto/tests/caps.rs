//! Wave 1 review follow-up: the read/mutation class of a command lives in the
//! capability table (docs/plans/remote-server.md, "Capabilities" and "Never
//! lose work"). One table decides both where a `conn` command runs and whether
//! an unacknowledged copy may be resent after a daemon restart, so a new
//! command can't be routed without also being classified, and the two lists
//! can't drift apart the way the old separate `READS` list did.

use std::collections::BTreeMap;

use hut_proto::caps::{command_cap, command_caps, Cap, RequestClass, Route};
use hut_proto::recovery::{after_daemon_restart, classify, Unacked};

#[test]
fn every_command_has_exactly_one_route_and_class() {
    let mut seen: BTreeMap<&str, usize> = BTreeMap::new();
    for cap in command_caps() {
        *seen.entry(cap.name).or_default() += 1;
    }
    let dupes: Vec<_> = seen.iter().filter(|(_, n)| **n > 1).map(|(c, _)| *c).collect();
    assert!(dupes.is_empty(), "listed more than once: {dupes:?}");
    assert!(seen.len() > 50, "the table lost its entries: {}", seen.len());
    for cap in command_caps() {
        let found = command_cap(cap.name).unwrap_or_else(|| panic!("command_cap({}) is None", cap.name));
        assert_eq!(found, cap, "lookup disagrees with the table for {}", cap.name);
    }
}

#[test]
fn classify_follows_the_table() {
    for cap in command_caps() {
        assert_eq!(classify(cap.name), cap.class, "{}", cap.name);
        let expect = match cap.class {
            RequestClass::Read => Unacked::Resend,
            RequestClass::Mutation => Unacked::VerifyFirst,
        };
        assert_eq!(after_daemon_restart(cap.name), expect, "{}", cap.name);
    }
}

#[test]
fn host_claude_state_reads_are_reads() {
    // These only look at the host (~/.claude), so a lost
    // one is safe to resend. The old READS list missed them.
    for cmd in ["agent_context", "claude_trust_status"] {
        let cap = command_cap(cmd).unwrap_or_else(|| panic!("{cmd} missing from the table"));
        assert_eq!(cap.class, RequestClass::Read, "{cmd}");
    }
    assert_eq!(command_cap("agent_context").map(|c| c.route), Some(Route::Cap(Cap::Agents)));
}

#[test]
fn known_mutations_are_mutations() {
    for cmd in [
        "fs_write_text",
        "fs_create",
        "fs_rename",
        "fs_trash",
        "fs_copy_in",
        "git_commit",
        "git_checkout",
        "git_stage",
        "new_agent_launch",
        "claude_trust_grant",
        "claude_skin_apply",
        "claude_skin_enable",
        "claude_mods_set",
        "claude_agent_view_set",
    ] {
        let cap = command_cap(cmd).unwrap_or_else(|| panic!("{cmd} missing from the table"));
        assert_eq!(cap.class, RequestClass::Mutation, "{cmd}");
    }
}

#[test]
fn find_definition_is_not_a_conn_command() {
    // It takes no `conn` in dispatch.rs, so it has no row, and with no
    // separate READS list an unknown command is a mutation.
    assert_eq!(command_cap("find_definition"), None);
    assert_eq!(classify("find_definition"), RequestClass::Mutation);
    assert!(command_caps().iter().all(|c| c.name != "find_definition"));
}

#[test]
fn lsp_queries_that_return_edits_are_reads() {
    // rename and codeAction/resolve only ask the server for a WorkspaceEdit;
    // the editor applies it with separate fs writes, so resending one is
    // harmless. executeCommand is different: the server applies its changes
    // itself (workspace/applyEdit), so it stays a mutation.
    for cmd in ["lsp_rename", "lsp_code_action_resolve", "lsp_prepare_rename", "lsp_code_action"] {
        let cap = command_cap(cmd).unwrap_or_else(|| panic!("{cmd} missing from the table"));
        assert_eq!(cap.class, RequestClass::Read, "{cmd}");
    }
    assert_eq!(command_cap("lsp_execute_command").map(|c| c.class), Some(RequestClass::Mutation));
}

// ---- no `pty` capability -------------------------------------------------------
//
// conch-server's `pty` capability served paired devices' terminals and nothing
// else; it went with them (coordinator decision 2026-09-26). An SSH
// workspace's terminals keep their own SSH channel, as Zed's are separate
// SSH sessions, so the server serves no terminal command and advertises no
// `pty`. `pty_spawn` keeps its row (`Route::SshTerminal`): dispatch still
// takes a `conn` for it, and the row is what sends it down the channel.

/// The caps module's code, with its comments cut out.
fn caps_code() -> String {
    include_str!("../src/caps.rs")
        .lines()
        .map(|l| l.split_once("//").map_or(l, |(code, _)| code))
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn there_is_no_pty_capability() {
    let code = caps_code();
    assert!(!code.contains("Pty"), "hut_proto::caps still has a `Pty` capability");
    assert!(!code.contains("\"pty\""), "hut_proto::caps still names a `pty` capability");
    for row in command_caps() {
        if let Route::Cap(cap) = row.route {
            assert_ne!(cap.name(), "pty", "{} is routed to a `pty` capability", row.name);
        }
    }
}

#[test]
fn the_server_serves_no_terminal_command() {
    use hut_proto::caps::{served_by_server, COMPANIONS};
    for cmd in ["pty_spawn", "pty_write", "pty_resize", "pty_kill"] {
        assert!(!served_by_server(cmd), "{cmd} is still served by conch-server");
        assert!(!COMPANIONS.contains(&cmd), "{cmd} is still a server companion");
    }
    assert_eq!(COMPANIONS.as_slice(), ["fs_unwatch", "fs_watch_files", "unwatch_worktrees", "lsp_install_cancel"]);
}

#[test]
fn an_ssh_workspaces_terminals_still_ride_their_ssh_channel() {
    use hut_proto::caps::{carrier, Carrier, ConnKind};
    assert_eq!(command_cap("pty_spawn").map(|c| c.route), Some(Route::SshTerminal));
    for cmd in ["pty_spawn", "pty_write", "pty_resize", "pty_kill"] {
        assert_eq!(carrier(cmd, ConnKind::Ssh), Carrier::SshChannel, "{cmd} on an SSH workspace");
        assert_eq!(carrier(cmd, ConnKind::Local), Carrier::App, "{cmd} on a local workspace");
    }
}

// ---- `term`: the terminal capability (#46) --------------------------------------
//
// `term` is conch-server's terminal capability for holder panes: it reaches
// each shell's holder and multiplexes its output over the session. Its
// requests (`term.*`) are protocol messages with no dispatch arm, listed
// beside the dispatch commands so routing, resend policy and `th api` read
// them from the same table. An SSH workspace's terminals go to it only when
// the server advertises it; otherwise they keep their own SSH channel.

#[test]
fn term_is_a_capability_named_term() {
    assert_eq!(Cap::Term.name(), "term");
}

#[test]
fn the_term_requests_are_routed_to_term_and_classed() {
    use hut_proto::caps::term_requests;
    let names: Vec<&str> = term_requests().iter().map(|c| c.name).collect();
    assert_eq!(names, ["term.attach", "term.snapshot", "term.list", "term.spawn", "term.write", "term.resize", "term.kill"]);
    for row in term_requests() {
        assert_eq!(row.route, Route::Cap(Cap::Term), "{}", row.name);
        assert_eq!(command_cap(row.name), Some(row), "{} is found by command_cap", row.name);
        assert!(command_caps().iter().all(|c| c.name != row.name), "{} is no dispatch command", row.name);
    }
    // Attaching and snapshotting only look; a lost one is resent. Input,
    // a resize, a spawn or a kill changes the shell, so a lost one is never
    // resent blindly: typing twice is worse than typing once.
    for cmd in ["term.attach", "term.snapshot", "term.list"] {
        assert_eq!(classify(cmd), RequestClass::Read, "{cmd}");
        assert_eq!(after_daemon_restart(cmd), Unacked::Resend, "{cmd}");
    }
    for cmd in ["term.write", "term.resize", "term.spawn", "term.kill"] {
        assert_eq!(classify(cmd), RequestClass::Mutation, "{cmd}");
        assert_eq!(after_daemon_restart(cmd), Unacked::VerifyFirst, "{cmd}");
    }
}

#[test]
fn the_term_events_belong_to_term() {
    use hut_proto::caps::TERM_EVENTS;
    assert_eq!(TERM_EVENTS, ["term.output", "term.gap", "term.exited", "term.resized", "term.status"]);
}

#[test]
fn a_hello_without_term_routes_terminals_as_today() {
    use hut_proto::caps::{carrier, carrier_for, route, Carrier, ConnKind, COMPANIONS};
    let today: Vec<String> = ["fs", "search", "git", "watch", "lsp", "agents"].map(String::from).to_vec();
    let rows = command_caps().iter().chain(hut_proto::caps::term_requests()).map(|c| c.name);
    let terminals = ["pty_write", "pty_resize", "pty_kill"];
    for cmd in rows.chain(COMPANIONS).chain(terminals).chain(["cli_status", "no_such_command"]) {
        for caps in [&[][..], &today[..]] {
            for kind in [ConnKind::Local, ConnKind::Ssh] {
                assert_eq!(carrier_for(cmd, kind, caps), carrier(cmd, kind), "{cmd} over {kind:?} with {caps:?}");
            }
            assert_eq!(route(cmd, caps), command_cap(cmd).map(|c| c.route).or(terminals.contains(&cmd).then_some(Route::SshTerminal)), "{cmd}");
        }
    }
    assert_eq!(route("pty_spawn", &today), Some(Route::SshTerminal));
    assert_eq!(carrier_for("pty_write", ConnKind::Ssh, &today), Carrier::SshChannel);
}

#[test]
fn a_hello_with_term_routes_terminals_to_it() {
    use hut_proto::caps::{carrier_for, route, Carrier, ConnKind};
    let caps = ["fs", "term"].map(String::from);
    for cmd in ["pty_spawn", "pty_write", "pty_resize", "pty_kill"] {
        assert_eq!(route(cmd, &caps), Some(Route::Cap(Cap::Term)), "{cmd}");
        assert_eq!(carrier_for(cmd, ConnKind::Ssh, &caps), Carrier::Session, "{cmd} on an SSH workspace");
        assert_eq!(carrier_for(cmd, ConnKind::Local, &caps), Carrier::App, "{cmd} on a local workspace");
    }
    // Nothing else moves.
    assert_eq!(route("fs_list", &caps), Some(Route::Cap(Cap::Fs)));
    assert_eq!(route("ssh_probe", &caps), Some(Route::LocalOnly));
    assert_eq!(carrier_for("ports_scan", ConnKind::Ssh, &caps), Carrier::App);
}

#[test]
fn a_session_over_the_tailnet_carries_what_the_ssh_session_would() {
    // #65: the tailnet listener feeds the same frames into the same daemon,
    // so it carries exactly the session's commands; a terminal without
    // `term` still takes its SSH channel, and the app's own stay the app's.
    use hut_proto::caps::{carrier_for, carrier_over_tailnet, Carrier, ConnKind};
    let rows: Vec<&str> = command_caps().iter().chain(hut_proto::caps::term_requests()).map(|c| c.name).collect();
    for caps in [vec![], vec!["fs".to_string(), "term".to_string()]] {
        for cmd in rows.iter().copied().chain(["pty_write", "cli_status"]) {
            let expected = match carrier_for(cmd, ConnKind::Ssh, &caps) {
                Carrier::Session => Carrier::Tailnet,
                other => other,
            };
            assert_eq!(carrier_over_tailnet(cmd, &caps), expected, "{cmd} with {caps:?}");
        }
    }
    assert_eq!(carrier_over_tailnet("fs_list", &[]), Carrier::Tailnet);
    assert_eq!(carrier_over_tailnet("pty_spawn", &[]), Carrier::SshChannel);
    assert_eq!(carrier_over_tailnet("pty_spawn", &["term".to_string()]), Carrier::Tailnet);
}

// ---- `layout`: the host's layout document (#57) ----------------------------------
//
// `layout` is a project's panel layout kept on the host (hut-core
// `layout.rs`): a tree of panels, each a row of tabs of holder panes and
// agents, with a revision. Its requests are protocol messages with no dispatch arm, like
// `term.*`; a change is pushed to every client as `layout.changed`.

#[test]
fn layout_is_a_capability_named_layout() {
    assert_eq!(Cap::Layout.name(), "layout");
}

#[test]
fn the_layout_requests_are_routed_to_layout_and_classed() {
    use hut_proto::caps::layout_requests;
    use hut_proto::layout;
    let names: Vec<&str> = layout_requests().iter().map(|c| c.name).collect();
    assert_eq!(names, ["layout.get", "layout.open", "layout.close", "layout.move", "layout.rename", "layout.resize"]);
    assert_eq!(names, [layout::GET, layout::OPEN, layout::CLOSE, layout::MOVE, layout::RENAME, layout::RESIZE]);
    for row in layout_requests() {
        assert_eq!(row.route, Route::Cap(Cap::Layout), "{}", row.name);
        assert_eq!(command_cap(row.name), Some(row), "{} is found by command_cap", row.name);
        assert!(command_caps().iter().all(|c| c.name != row.name), "{} is no dispatch command", row.name);
    }
    // A get only looks, so a lost one is resent. A change applied twice
    // would open a panel twice or close a tab opened since, so it is verified.
    assert_eq!(classify("layout.get"), RequestClass::Read);
    assert_eq!(after_daemon_restart("layout.get"), Unacked::Resend);
    for cmd in ["layout.open", "layout.close", "layout.move", "layout.rename", "layout.resize"] {
        assert_eq!(classify(cmd), RequestClass::Mutation, "{cmd}");
        assert_eq!(after_daemon_restart(cmd), Unacked::VerifyFirst, "{cmd}");
    }
}

#[test]
fn the_layout_events_belong_to_layout() {
    use hut_proto::caps::LAYOUT_EVENTS;
    assert_eq!(LAYOUT_EVENTS, [hut_proto::layout::CHANGED]);
    assert_eq!(LAYOUT_EVENTS, ["layout.changed"]);
}

#[test]
fn layout_requests_go_to_the_session_of_an_ssh_workspace_and_move_nothing_else() {
    use hut_proto::caps::{carrier, carrier_for, layout_requests, Carrier, ConnKind};
    let caps = ["fs", "term", "layout"].map(String::from);
    for row in layout_requests() {
        assert_eq!(carrier(row.name, ConnKind::Ssh), Carrier::Session, "{}", row.name);
        assert_eq!(carrier(row.name, ConnKind::Local), Carrier::App, "{}", row.name);
    }
    for row in command_caps() {
        for kind in [ConnKind::Local, ConnKind::Ssh] {
            let without = ["fs", "term"].map(String::from);
            assert_eq!(carrier_for(row.name, kind, &caps), carrier_for(row.name, kind, &without), "{}", row.name);
        }
    }
}

// ---- `mods`: what a pane's Claude Code mods report ---------------------------------

#[test]
fn the_mods_requests_are_routed_to_mods_and_classed() {
    use hut_proto::caps::{carrier, mods_requests, Carrier, ConnKind, MODS_EVENTS};
    use hut_proto::mods;
    assert_eq!(Cap::Mods.name(), "mods");
    let names: Vec<&str> = mods_requests().iter().map(|c| c.name).collect();
    assert_eq!(names, [mods::WATCH, mods::ACT]);
    assert_eq!(MODS_EVENTS, [mods::CHANGED]);
    for row in mods_requests() {
        assert_eq!(row.route, Route::Cap(Cap::Mods), "{}", row.name);
        assert_eq!(command_cap(row.name), Some(row));
        assert_eq!(carrier(row.name, ConnKind::Ssh), Carrier::Session);
    }
    // A watch said twice is one watch; a button pressed once runs once.
    assert_eq!(after_daemon_restart("mods.watch"), Unacked::Resend);
    assert_eq!(after_daemon_restart("mods.act"), Unacked::VerifyFirst);
}

// ---- `update`: This Mac's server replaces itself -------------------------------------

#[test]
fn the_update_request_is_routed_to_update_and_never_resent() {
    use hut_proto::caps::update_requests;
    assert_eq!(Cap::Update.name(), "update");
    let [row] = update_requests() else { panic!("one request") };
    assert_eq!((row.name, row.route), (hut_proto::update::UPDATE, Route::Cap(Cap::Update)));
    assert_eq!(command_cap(row.name), Some(row));
    assert_eq!(after_daemon_restart(row.name), Unacked::VerifyFirst);
}
