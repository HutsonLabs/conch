// Command → capability table (docs/plans/remote-server.md, "Capabilities").
// Every `web/dispatch.rs` command that takes a `conn` is either served by
// `hut-server` under exactly one capability or declared local-only, and is
// classed as a read or a mutation for replay after a daemon restart
// (`recovery::classify` looks the class up here, so routing and resend policy
// come from the same row). The src-tauri/tests/command_caps.rs meta-test
// (T0.3) keeps this table in step with dispatch.rs.

/// A capability a `hut-server` advertises in its `Hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    Fs,
    Search,
    Git,
    Watch,
    Lsp,
    Agents,
}

impl Cap {
    /// The name a `Hello` advertises the capability by.
    pub fn name(self) -> &'static str {
        match self {
            Cap::Fs => "fs",
            Cap::Search => "search",
            Cap::Git => "git",
            Cap::Watch => "watch",
            Cap::Lsp => "lsp",
            Cap::Agents => "agents",
        }
    }
}

/// Where a `conn`-taking command runs for a remote workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Served by `hut-server` under this capability.
    Cap(Cap),
    /// Always runs in the local app (connection management and the like).
    LocalOnly,
    /// A terminal. SSH workspaces keep it on its own SSH channel (tmux over
    /// SSH), outside the server, exactly as Zed does, so "Open terminal on
    /// host" works while the server is down. The server serves no terminal.
    SshTerminal,
}

/// Whether a command changes state on the host. A read may be resent
/// blindly after a daemon restart; a mutation is verified first
/// (`recovery::after_daemon_restart`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestClass {
    Read,
    Mutation,
}

/// One `conn`-taking command: where it runs, and whether it changes state on
/// the host (which decides whether an unacknowledged copy may be resent after
/// a daemon restart, docs/plans/remote-server.md "Never lose work"). Keeping
/// both in one row means a command can't be routed without being classified.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandCap {
    pub name: &'static str,
    pub route: Route,
    pub class: RequestClass,
}

/// Every `conn`-taking dispatch command with its route and class.
pub fn command_caps() -> &'static [CommandCap] {
    COMMAND_CAPS
}

/// The table entry for `cmd`, if it is a `conn`-taking command.
pub fn command_cap(cmd: &str) -> Option<&'static CommandCap> {
    COMMAND_CAPS.iter().find(|c| c.name == cmd)
}

/// Served commands the table doesn't list, because their dispatch arm reads
/// no `conn`: each acts on what a routed command started (a watch, an
/// install), and the server serves it beside its capability. A workspace's
/// session gets all of them with the rest of its commands.
pub const COMPANIONS: [&str; 4] = ["fs_unwatch", "fs_watch_files", "unwatch_worktrees", "lsp_install_cancel"];

/// The commands that act on a terminal `pty_spawn` started. Like
/// [`COMPANIONS`] their arms read no `conn`, but the server doesn't serve
/// them: they go where `pty_spawn` went, an SSH workspace's own channel.
const TERMINAL_COMPANIONS: [&str; 3] = ["pty_write", "pty_resize", "pty_kill"];

/// Whether `hut-server` serves `cmd` at all: a table row routed to a
/// capability, or a [`COMPANIONS`] command. Terminals, local-only rows and
/// commands the table doesn't know are the app's (an SSH workspace's
/// terminals ride their own channel, see [`carrier`]).
pub fn served_by_server(cmd: &str) -> bool {
    COMPANIONS.contains(&cmd) || command_cap(cmd).is_some_and(|c| matches!(c.route, Route::Cap(_)))
}

/// What a command's `conn` names: nothing (this machine) or an SSH host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnKind {
    Local,
    Ssh,
}

/// What carries a command to where it runs: the app's `web::dispatch` and
/// the session managers (`Sessions::route`) both decide by it, so the two
/// can't disagree about a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Carrier {
    /// This app runs it: a local workspace's command, a local-only one, or
    /// one whose arm takes no `conn` for an SSH workspace.
    App,
    /// The workspace's hut-server session (`remote::session::Sessions`).
    Session,
    /// The SSH workspace's own SSH channel: its terminals, kept off the
    /// server as Zed keeps them, so "Open terminal on host" works while the
    /// server is down.
    SshChannel,
}

/// Where `cmd` runs for a workspace whose `conn` is of kind `conn`. A local
/// workspace runs everything here. An SSH workspace's served commands run
/// on its session, except its terminals (`pty_spawn` and the `pty_*`
/// companions), which keep their own SSH channel; anything else is the
/// app's, whose arm ignores or refuses the conn.
pub fn carrier(cmd: &str, conn: ConnKind) -> Carrier {
    let route = command_cap(cmd).map(|c| c.route);
    match conn {
        ConnKind::Local => Carrier::App,
        _ if route == Some(Route::LocalOnly) => Carrier::App,
        ConnKind::Ssh if route == Some(Route::SshTerminal) || TERMINAL_COMPANIONS.contains(&cmd) => Carrier::SshChannel,
        _ if served_by_server(cmd) => Carrier::Session,
        ConnKind::Ssh => Carrier::App,
    }
}

const fn read(name: &'static str, route: Route) -> CommandCap {
    CommandCap { name, route, class: RequestClass::Read }
}

const fn mutation(name: &'static str, route: Route) -> CommandCap {
    CommandCap { name, route, class: RequestClass::Mutation }
}

use Cap::*;
use Route::{Cap as On, LocalOnly, SshTerminal};

/// Every `conn`-taking dispatch command, its route and its class, grouped by
/// capability in the order of the plan's table. Commands not named in the
/// plan's table carry a comment saying why they belong where they are. A
/// `read` only looks, so running it twice is harmless; everything that
/// changes the host, starts a watcher or process, or is local-only connection
/// management is a `mutation`. LSP queries are reads, rename and
/// codeAction/resolve included: they return a WorkspaceEdit that the editor
/// applies with separate writes. executeCommand is a mutation because the
/// server applies its own changes (workspace/applyEdit).
static COMMAND_CAPS: &[CommandCap] = &[
    // ---- fs: list, stat, read, write, create, rename, trash, realpath, upload
    read("fs_list", On(Fs)),
    read("fs_read_text", On(Fs)),
    read("fs_read_bytes", On(Fs)),
    read("fs_read_head", On(Fs)),
    mutation("fs_write_text", On(Fs)),
    mutation("fs_create", On(Fs)),
    mutation("fs_rename", On(Fs)),
    mutation("fs_trash", On(Fs)),
    // Copies dropped files into the tree: the plan's "upload".
    mutation("fs_copy_in", On(Fs)),
    // Local history (improvement #6): kept on the file's own host, so it
    // rides fs. A restore is recorded before the save that writes it.
    read("history_list", On(Fs)),
    read("history_read", On(Fs)),
    mutation("history_record", On(Fs)),
    // Resolves a path on the host: the plan's "realpath".
    read("ssh_realpath", On(Fs)),
    // ---- search: content search with the app's regex semantics
    read("content_search", On(Search)),
    // File-name search walks the tree the same way content search does.
    read("fs_search", On(Search)),
    // ---- git: status, branch, diff summary, worktrees
    read("git_status", On(Git)),
    read("git_diff_stat", On(Git)),
    read("git_file_diff", On(Git)),
    // The agent review (#3): changes against HEAD with their HEAD text.
    read("git_review_base", On(Git)),
    read("git_gutter_diff", On(Git)),
    read("git_blame_line", On(Git)),
    read("git_log", On(Git)),
    read("git_show", On(Git)),
    mutation("git_stage", On(Git)),
    mutation("git_unstage", On(Git)),
    mutation("git_stage_hunk", On(Git)),
    mutation("git_unstage_hunk", On(Git)),
    mutation("git_discard", On(Git)),
    mutation("git_commit", On(Git)),
    mutation("git_revert", On(Git)),
    mutation("git_reset", On(Git)),
    read("git_branches", On(Git)),
    mutation("git_checkout", On(Git)),
    mutation("git_branch_create", On(Git)),
    mutation("git_branch_delete", On(Git)),
    mutation("git_branch_rename", On(Git)),
    read("git_stash_list", On(Git)),
    mutation("git_stash_push", On(Git)),
    mutation("git_stash_apply", On(Git)),
    mutation("git_stash_drop", On(Git)),
    mutation("git_fetch", On(Git)),
    mutation("git_pull", On(Git)),
    mutation("git_push", On(Git)),
    read("git_submodule_status", On(Git)),
    read("git_check_lfs", On(Git)),
    // The git status service: it owns its own watcher and pushes git status,
    // not `fs://` events, so it is part of `git`, not `watch`.
    mutation("git_status_watch", On(Git)),
    mutation("git_status_unwatch", On(Git)),
    mutation("git_status_poke", On(Git)),
    read("list_worktrees", On(Git)),
    mutation("create_worktree", On(Git)),
    mutation("remove_worktree", On(Git)),
    // Pushes worktree-list changes for one repo, like the status service.
    mutation("watch_worktrees", On(Git)),
    // ---- watch: notify watcher that pushes fs:// events
    mutation("fs_watch", On(Watch)),
    // ---- lsp: language servers owned by the daemon; lsp:// events
    mutation("lsp_start", On(Lsp)),
    mutation("lsp_restart", On(Lsp)),
    read("lsp_status", On(Lsp)),
    read("lsp_definition", On(Lsp)),
    read("lsp_hover", On(Lsp)),
    read("lsp_completion", On(Lsp)),
    read("lsp_references", On(Lsp)),
    read("lsp_signature_help", On(Lsp)),
    read("lsp_prepare_rename", On(Lsp)),
    read("lsp_rename", On(Lsp)),
    read("lsp_formatting", On(Lsp)),
    read("lsp_code_action", On(Lsp)),
    read("lsp_code_action_resolve", On(Lsp)),
    mutation("lsp_execute_command", On(Lsp)),
    read("lsp_document_symbols", On(Lsp)),
    // `didClose` for a document whose editor tab closed. Changes what the
    // server holds open, so a mutation; closing twice is harmless.
    mutation("lsp_close", On(Lsp)),
    // Server discovery and auto-install act on the host that will run the
    // language server, which is the daemon's host.
    read("lsp_probe", On(Lsp)),
    read("lsp_workspace_langs", On(Lsp)),
    read("lsp_install_probe", On(Lsp)),
    mutation("lsp_install_start", On(Lsp)),
    // ---- terminals: tmux-backed shells on an SSH workspace's own channel,
    // never the server
    mutation("pty_spawn", SshTerminal),
    // ---- agents: detached Claude agents and the agent dir
    mutation("new_agent_launch", On(Agents)),
    read("agents_list", On(Agents)),
    // The host's Claude state (~/.claude, ~/.claude.json):
    // the agent dir and its neighbours, read and written where agents run.
    read("agent_context", On(Agents)),
    read("claude_trust_status", On(Agents)),
    mutation("claude_trust_grant", On(Agents)),
    // What the host's Claude Code sessions are doing (hut_core::claude_state),
    // for the Sessions sidebar and the notch.
    read("claude_state", On(Agents)),
    // The notch (hut_core::notch): the daemon's broker for the host's
    // PermissionRequest hooks, the hook entry in ~/.claude/settings.json,
    // and an answer to a waiting request.
    mutation("notch_listen", On(Agents)),
    mutation("notch_decide", On(Agents)),
    mutation("notch_hook_remove", On(Agents)),
    // ---- local only
    // Connection management: these make or tear down the SSH link the server
    // rides on, so they can't go through it.
    // The HTML preview's asset grant (th web's `/hutasset/<key>/`): the app
    // keeps the grant and reads an SSH page's siblings through its session.
    mutation("asset_grant_dir", LocalOnly),
    mutation("ssh_probe", LocalOnly),
    mutation("ssh_disconnect", LocalOnly),
    mutation("ssh_install_key", LocalOnly),
    // The session itself: the chip's state and the remedy buttons, answered
    // by the app's session manager whether or not the server is reachable.
    read("remote_state", LocalOnly),
    mutation("remote_remedy", LocalOnly),
    // Drive the local Finder / LaunchServices; for a remote path they are a
    // no-op or an error by design (main.rs).
    mutation("fs_reveal", LocalOnly),
    mutation("fs_open_default", LocalOnly),
    // Remote ports (src/ports.rs): a listener scan and a direct-tcpip
    // forward on the workspace's own SSH session, like its terminals. The
    // forward binds a port on this machine, which no hut-server can do.
    read("ports_scan", LocalOnly),
    mutation("ports_forward", LocalOnly),
    read("ports_address", LocalOnly),
    // ⌘I's host facts (src/complete.rs): uname/$SHELL/os-release read by the
    // app itself, over the workspace's pooled SSH session for a remote one.
    read("host_facts", LocalOnly),
];
