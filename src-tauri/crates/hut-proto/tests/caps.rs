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
fn host_claude_state_and_commit_message_reads_are_reads() {
    // These only look at the host (~/.claude, `claude agents`, disk usage,
    // the staged diff), so a lost one is safe to resend. The old READS list
    // missed them.
    for cmd in [
        "agent_context",
        "claude_trust_status",
        "claude_agents_registry",
        "housekeep_footprint",
        "git_commit_message",
    ] {
        let cap = command_cap(cmd).unwrap_or_else(|| panic!("{cmd} missing from the table"));
        assert_eq!(cap.class, RequestClass::Read, "{cmd}");
    }
    assert_eq!(command_cap("git_commit_message").map(|c| c.route), Some(Route::Cap(Cap::Git)));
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
        "agent_stop",
        "claude_trust_grant",
        "session_delete",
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
// hut-server's `pty` capability served paired devices' terminals and nothing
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
        assert!(!served_by_server(cmd), "{cmd} is still served by hut-server");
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
