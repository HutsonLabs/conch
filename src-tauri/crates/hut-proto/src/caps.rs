// Command → capability table (docs/plans/remote-server.md, "Capabilities").
// Every `web/dispatch.rs` command that takes a `conn` is either served by
// `hut-server` under exactly one capability or declared local-only; the
// src-tauri/tests/command_caps.rs meta-test (T0.3) keeps this table in step
// with dispatch.rs.

/// A capability a `hut-server` advertises in its `Hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    Fs,
    Search,
    Git,
    Watch,
    Lsp,
    Pty,
    Agents,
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
    /// host" works while the server is down; peer workspaces have no SSH
    /// channel and are served by `hut-server` under `Cap::Pty`.
    SshTerminal,
}

/// One `conn`-taking command: where it runs, and whether it changes state on
/// the host (which decides whether an unacknowledged copy may be resent after
/// a daemon restart, docs/plans/remote-server.md "Never lose work").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandCap {
    pub name: &'static str,
    pub route: Route,
    pub class: RequestClass,
}

pub use crate::recovery::RequestClass;

/// Every `conn`-taking dispatch command with its route and class.
pub fn command_caps() -> &'static [CommandCap] {
    todo!()
}

/// The table entry for `cmd`, if it is a `conn`-taking command.
pub fn command_cap(cmd: &str) -> Option<&'static CommandCap> {
    let _ = cmd;
    todo!()
}

use Cap::*;
use Route::{Cap as On, LocalOnly, SshTerminal};

/// Every `conn`-taking dispatch command and its route, grouped by capability
/// in the order of the plan's table. Commands not named in the plan's table
/// carry a comment saying why they belong where they are.
pub static COMMAND_CAPS: &[(&str, Route)] = &[
    // ---- fs: list, stat, read, write, create, rename, trash, realpath, upload
    ("fs_list", On(Fs)),
    ("fs_read_text", On(Fs)),
    ("fs_read_bytes", On(Fs)),
    ("fs_read_head", On(Fs)),
    ("fs_write_text", On(Fs)),
    ("fs_create", On(Fs)),
    ("fs_rename", On(Fs)),
    ("fs_trash", On(Fs)),
    // Copies dropped files into the tree: the plan's "upload".
    ("fs_copy_in", On(Fs)),
    // Resolves a path on the host: the plan's "realpath".
    ("ssh_realpath", On(Fs)),
    // ---- search: content search with the app's regex semantics
    ("content_search", On(Search)),
    // File-name search walks the tree the same way content search does.
    ("fs_search", On(Search)),
    // ---- git: status, branch, diff summary, worktrees
    ("git_status", On(Git)),
    ("git_changed_files", On(Git)),
    ("git_diff_stat", On(Git)),
    ("git_file_diff", On(Git)),
    ("git_gutter_diff", On(Git)),
    ("git_blame_line", On(Git)),
    ("git_log", On(Git)),
    ("git_show", On(Git)),
    ("git_stage", On(Git)),
    ("git_unstage", On(Git)),
    ("git_stage_hunk", On(Git)),
    ("git_unstage_hunk", On(Git)),
    ("git_discard", On(Git)),
    ("git_commit", On(Git)),
    ("git_revert", On(Git)),
    ("git_reset", On(Git)),
    ("git_branches", On(Git)),
    ("git_checkout", On(Git)),
    ("git_branch_create", On(Git)),
    ("git_branch_delete", On(Git)),
    ("git_branch_rename", On(Git)),
    ("git_stash_list", On(Git)),
    ("git_stash_push", On(Git)),
    ("git_stash_apply", On(Git)),
    ("git_stash_drop", On(Git)),
    ("git_fetch", On(Git)),
    ("git_pull", On(Git)),
    ("git_push", On(Git)),
    ("git_submodule_status", On(Git)),
    ("git_check_lfs", On(Git)),
    // Reads the staged diff and log on the host; the AI call that turns them
    // into a message stays local ("local: UI, highlighting, AI").
    ("git_commit_message", On(Git)),
    // The git status service: it owns its own watcher and pushes git status,
    // not `fs://` events, so it is part of `git`, not `watch`.
    ("git_status_watch", On(Git)),
    ("git_status_unwatch", On(Git)),
    ("git_status_poke", On(Git)),
    ("list_worktrees", On(Git)),
    ("create_worktree", On(Git)),
    ("remove_worktree", On(Git)),
    // Pushes worktree-list changes for one repo, like the status service.
    ("watch_worktrees", On(Git)),
    // ---- watch: notify watcher that pushes fs:// events
    ("fs_watch", On(Watch)),
    // ---- lsp: language servers owned by the daemon; lsp:// events
    ("lsp_start", On(Lsp)),
    ("lsp_restart", On(Lsp)),
    ("lsp_status", On(Lsp)),
    ("lsp_definition", On(Lsp)),
    ("lsp_hover", On(Lsp)),
    ("lsp_completion", On(Lsp)),
    ("lsp_references", On(Lsp)),
    ("lsp_signature_help", On(Lsp)),
    ("lsp_prepare_rename", On(Lsp)),
    ("lsp_rename", On(Lsp)),
    ("lsp_formatting", On(Lsp)),
    ("lsp_code_action", On(Lsp)),
    ("lsp_code_action_resolve", On(Lsp)),
    ("lsp_execute_command", On(Lsp)),
    ("lsp_document_symbols", On(Lsp)),
    // Server discovery and auto-install act on the host that will run the
    // language server, which is the daemon's host.
    ("lsp_probe", On(Lsp)),
    ("lsp_workspace_langs", On(Lsp)),
    ("lsp_install_probe", On(Lsp)),
    ("lsp_install_start", On(Lsp)),
    // ---- pty: tmux-backed shells (peers); SSH keeps its own channel
    ("pty_spawn", SshTerminal),
    // ---- agents: detached Claude agents, the agent dir, the fleet listing
    ("new_agent_launch", On(Agents)),
    ("agents_list", On(Agents)),
    ("agent_stop", On(Agents)),
    ("agent_forget", On(Agents)),
    ("agents_stop_all", On(Agents)),
    ("agents_clear_all", On(Agents)),
    ("agent_answer_permission", On(Agents)),
    ("agent_answer_text", On(Agents)),
    // The host's Claude state (~/.claude, ~/.claude.json, `claude agents`):
    // the agent dir and its neighbours, read and written where agents run.
    ("agent_context", On(Agents)),
    ("claude_agents_registry", On(Agents)),
    ("claude_trust_status", On(Agents)),
    ("claude_trust_grant", On(Agents)),
    ("sessions_list", On(Agents)),
    ("sessions_clear", On(Agents)),
    ("session_delete", On(Agents)),
    ("session_transcript", On(Agents)),
    ("housekeep_session_tree", On(Agents)),
    ("housekeep_footprint", On(Agents)),
    // ---- local only
    // Connection management: these make or tear down the SSH link the server
    // rides on, so they can't go through it.
    ("ssh_probe", LocalOnly),
    ("ssh_disconnect", LocalOnly),
    ("ssh_install_key", LocalOnly),
    // Drive the local Finder / LaunchServices; for a remote path they are a
    // no-op or an error by design (main.rs).
    ("fs_reveal", LocalOnly),
    ("fs_open_default", LocalOnly),
];
