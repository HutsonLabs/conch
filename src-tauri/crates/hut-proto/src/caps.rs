// Command → capability table (docs/plans/remote-server.md, "Capabilities").
// Every `web/dispatch.rs` command that takes a `conn` is either served by
// `conch-server` under exactly one capability or declared local-only, and is
// classed as a read or a mutation for replay after a daemon restart
// (`recovery::classify` looks the class up here, so routing and resend policy
// come from the same row). The src-tauri/tests/command_caps.rs meta-test
// (T0.3) keeps this table in step with dispatch.rs.
//
// Beside the dispatch commands sit the `term` capability's requests
// (`term.*`, shapes in `term.rs`): protocol messages with no dispatch arm,
// classed and routed here all the same so resend policy and `th api` read
// them from this one table. Which carrier an SSH workspace's terminals take
// depends on whether its server advertises `term` ([`carrier_for`]). The
// `layout` capability's requests (`layout.*`, `layout.rs`) are the same kind
// of row: protocol messages, served by the session of an SSH workspace; so
// are the `mods` capability's (`mods.*`, `mods.rs`) and the `update`
// capability's (`server.update`, `update.rs`).

/// A capability a `conch-server` advertises in its `Hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    Fs,
    Search,
    Git,
    Watch,
    Lsp,
    Agents,
    /// Terminals in holder panes: the server reaches each shell's holder and
    /// multiplexes it over the session (`term.*`, events [`TERM_EVENTS`]).
    Term,
    /// The host's per-project layout document (`layout.*`, event
    /// [`LAYOUT_EVENTS`]).
    Layout,
    /// What a pane's Claude Code mods report, and a card's button back to
    /// them (`mods.*`, event [`MODS_EVENTS`]).
    Mods,
    /// This Mac's own server can replace itself with the app's release
    /// (`server.update`, `update.rs`). Advertised only by the one launchd
    /// runs for This Mac.
    Update,
    /// jj (Jujutsu) 0.48 or newer is installed on the host, so its
    /// snapshots follow jj workspaces (`vcs: "jj"`, a detached HEAD named
    /// by `@-`'s bookmarks). Advertised only when the host's probe passes;
    /// no command routes to it yet.
    Jj,
    /// The server accepts a direct (post-quantum TLS) connection from an
    /// admitted device (docs/plans/conch-direct.html). Nothing advertises
    /// it yet and no command routes by it.
    Direct,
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
            Cap::Term => "term",
            Cap::Layout => "layout",
            Cap::Mods => "mods",
            Cap::Update => "update",
            Cap::Jj => "jj",
            Cap::Direct => "direct",
        }
    }
}

/// Where a `conn`-taking command runs for a remote workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Served by `conch-server` under this capability.
    Cap(Cap),
    /// Always runs in the local app (connection management and the like).
    LocalOnly,
    /// A terminal. SSH workspaces keep it on its own SSH channel (`conch-server
    /// attach` over SSH), outside the server, exactly as Zed
    /// does, so "Open terminal on host" works while the server is down. A
    /// server that advertises `term` serves it instead ([`route`]); with no
    /// `term` this is where it runs.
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

/// The `term` capability's requests, which no dispatch arm answers.
pub fn term_requests() -> &'static [CommandCap] {
    TERM_REQUESTS
}

/// The `layout` capability's requests, which no dispatch arm answers.
pub fn layout_requests() -> &'static [CommandCap] {
    LAYOUT_REQUESTS
}

/// The `mods` capability's requests, which no dispatch arm answers.
pub fn mods_requests() -> &'static [CommandCap] {
    MODS_REQUESTS
}

/// The `update` capability's request, which no dispatch arm answers.
pub fn update_requests() -> &'static [CommandCap] {
    UPDATE_REQUESTS
}

/// The table entry for `cmd`: a `conn`-taking dispatch command, or a
/// `term.*`, `layout.*`, `mods.*` or `server.*` request.
pub fn command_cap(cmd: &str) -> Option<&'static CommandCap> {
    let sessions = TERM_REQUESTS.iter().chain(LAYOUT_REQUESTS).chain(MODS_REQUESTS).chain(UPDATE_REQUESTS);
    COMMAND_CAPS.iter().chain(sessions).find(|c| c.name == cmd)
}

/// The events a `term` server pushes (shapes in `term.rs`): a pane's
/// output under the holder's seq, a hole in it, its shell's exit, its
/// holder's new size, and its program status records (OSC 7501).
pub const TERM_EVENTS: [&str; 5] = ["term.output", "term.gap", "term.exited", "term.resized", "term.status"];

/// The event a `layout` server pushes (`layout.rs`): a project's layout
/// changed, with the ops that changed it.
pub const LAYOUT_EVENTS: [&str; 1] = ["layout.changed"];

/// The event a `mods` server pushes (`mods.rs`): a watched pane's reports.
pub const MODS_EVENTS: [&str; 1] = ["mods.changed"];

/// Served commands the table doesn't list, because their dispatch arm reads
/// no `conn`: each acts on what a routed command started (a watch, an
/// install), and the server serves it beside its capability. A workspace's
/// session gets all of them with the rest of its commands.
pub const COMPANIONS: [&str; 4] = ["fs_unwatch", "fs_watch_files", "unwatch_worktrees", "lsp_install_cancel"];

/// The commands that act on a terminal `pty_spawn` started. Like
/// [`COMPANIONS`] their arms read no `conn`, but the server doesn't serve
/// them: they go where `pty_spawn` went, an SSH workspace's own channel.
const TERMINAL_COMPANIONS: [&str; 3] = ["pty_write", "pty_resize", "pty_kill"];

/// Whether `conch-server` serves `cmd` at all: a table row routed to a
/// capability, or a [`COMPANIONS`] command. Terminals, local-only rows and
/// commands the table doesn't know are the app's (an SSH workspace's
/// terminals ride their own channel, see [`carrier`]).
pub fn served_by_server(cmd: &str) -> bool {
    COMPANIONS.contains(&cmd) || command_cap(cmd).is_some_and(|c| matches!(c.route, Route::Cap(_)))
}

/// Where `cmd` runs for a remote workspace whose server advertised `caps`
/// (the negotiated `Hello` caps), `None` if it is no table row or terminal
/// companion. `pty_spawn` and its companions go to [`Cap::Term`] when `term`
/// is among `caps`, else to [`Route::SshTerminal`] as always; every other
/// route is the row's.
pub fn route(cmd: &str, caps: &[String]) -> Option<Route> {
    let row = command_cap(cmd).map(|c| c.route);
    let row = row.or_else(|| TERMINAL_COMPANIONS.contains(&cmd).then_some(Route::SshTerminal))?;
    let term = caps.iter().any(|c| c == Cap::Term.name());
    Some(if row == Route::SshTerminal && term { Route::Cap(Cap::Term) } else { row })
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
    /// The workspace's conch-server session (`remote::session::Sessions`).
    Session,
    /// The SSH workspace's own SSH channel: its terminals, kept off the
    /// server as Zed keeps them, so "Open terminal on host" works while the
    /// server is down.
    SshChannel,
    /// The workspace's conch-server session, reached over the host's opt-in
    /// tailnet listener instead of an SSH proxy (conch-server's `tailnet`):
    /// the same frames into the same daemon, so it carries exactly what
    /// `Session` would ([`carrier_over_tailnet`]).
    Tailnet,
}

/// Where `cmd` runs for a workspace whose `conn` is of kind `conn`. A local
/// workspace runs everything here. An SSH workspace's served commands run
/// on its session, except its terminals (`pty_spawn` and the `pty_*`
/// companions), which keep their own SSH channel; anything else is the
/// app's, whose arm ignores or refuses the conn.
pub fn carrier(cmd: &str, conn: ConnKind) -> Carrier {
    carrier_for(cmd, conn, &[])
}

/// [`carrier`] for a workspace whose server advertised `caps`: the same,
/// except that with `term` an SSH workspace's terminals run on its session
/// ([`route`]).
pub fn carrier_for(cmd: &str, conn: ConnKind, caps: &[String]) -> Carrier {
    let route = route(cmd, caps);
    match conn {
        ConnKind::Local => Carrier::App,
        _ if route == Some(Route::LocalOnly) => Carrier::App,
        ConnKind::Ssh if route == Some(Route::SshTerminal) => Carrier::SshChannel,
        ConnKind::Ssh if route == Some(Route::Cap(Cap::Term)) => Carrier::Session,
        _ if served_by_server(cmd) => Carrier::Session,
        ConnKind::Ssh => Carrier::App,
    }
}

/// [`carrier_for`] for an SSH workspace whose session reaches conch-server
/// over the tailnet listener: what the session would carry goes over the
/// tailnet connection; the rest is unchanged (a terminal without `term`
/// still needs its own SSH channel).
pub fn carrier_over_tailnet(cmd: &str, caps: &[String]) -> Carrier {
    match carrier_for(cmd, ConnKind::Ssh, caps) {
        Carrier::Session => Carrier::Tailnet,
        other => other,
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
    // jj's answer to reset (`jj undo`), in a jj workspace only.
    mutation("git_undo", On(Git)),
    // The Changes panel in a jj workspace (hut_core::changes): the stack,
    // the operation log and the other workspaces; a change's diff; and one
    // edit of the stack (`action.op`).
    read("jj_changes", On(Git)),
    read("jj_change_diff", On(Git)),
    mutation("jj_change", On(Git)),
    // Commit review (hut_core::review): a commit's hunks with their marks
    // and notes, and one edit of them (`edit.op`).
    read("jj_review", On(Git)),
    mutation("jj_review_edit", On(Git)),
    // Its earlier versions, and what changed between two (hut_core::versions).
    read("jj_versions", On(Git)),
    read("jj_compare", On(Git)),
    // Its conflicts, side by side, and the versions it has at once.
    read("jj_conflicts", On(Git)),
    read("jj_twins", On(Git)),
    // Going back to an earlier step: a mutation, since it has jj record the
    // files on disk first (hut_core::go_back).
    mutation("jj_go_back_plan", On(Git)),
    // Landing a jj workspace (`.worktrees/<name>`) on the bookmark its
    // breadcrumb picks (hut_core::land): what it lands on, choosing that,
    // and the land itself (by hand, or as its agent goes idle).
    read("jj_land_info", On(Git)),
    mutation("jj_land_target_set", On(Git)),
    mutation("jj_land", On(Git)),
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
    // ---- terminals: holder-backed shells on an SSH workspace's
    // own channel, or on its session when the server advertises `term`
    // (`route`)
    mutation("pty_spawn", SshTerminal),
    // ---- agents: detached Claude agents and the agent dir
    mutation("new_agent_launch", On(Agents)),
    read("agents_list", On(Agents)),
    // The host's Claude state (~/.claude, ~/.claude.json):
    // the agent dir and its neighbours, read and written where agents run.
    read("agent_context", On(Agents)),
    read("claude_trust_status", On(Agents)),
    mutation("claude_trust_grant", On(Agents)),
    // Claude Code in the app's theme (hut_core::claude_skin): the custom
    // theme file, and the `theme` setting it switches and puts back.
    mutation("claude_skin_apply", On(Agents)),
    mutation("claude_skin_enable", On(Agents)),
    // Conch's Claude Code mods (hut_core::claude_mods): the host's Claude
    // Code is where a pane's Claude session gets them, so Settings › Claude
    // mods lists and switches them on the host it picks.
    read("claude_mods_list", On(Agents)),
    mutation("claude_mods_set", On(Agents)),
    // Claude Code's agent view off or on, in the host's Claude settings.
    mutation("claude_agent_view_set", On(Agents)),
    // What the host's Claude Code sessions are doing (hut_core::claude_state),
    // for the Sessions sidebar.
    read("claude_state", On(Agents)),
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
    // "Also allow over Tailscale" (#66): this device's record of the host's
    // tailnet listener, and `conch-server tailnet on|off` run over SSH.
    mutation("remote_tailnet", LocalOnly),
    // Drive the local Finder / LaunchServices; for a remote path they are a
    // no-op or an error by design (main.rs).
    mutation("fs_reveal", LocalOnly),
    mutation("fs_open_default", LocalOnly),
    // Remote ports (src/ports.rs): a listener scan and a direct-tcpip
    // forward on the workspace's own SSH session, like its terminals. The
    // forward binds a port on this machine, which no conch-server can do.
    read("ports_scan", LocalOnly),
    mutation("ports_forward", LocalOnly),
    read("ports_address", LocalOnly),
    // ⌘I's host facts (src/complete.rs): uname/$SHELL/os-release read by the
    // app itself, over the workspace's pooled SSH session for a remote one.
    read("host_facts", LocalOnly),
];

/// The `term` capability's requests: protocol messages conch-server answers
/// for holder panes (args and replies in `term.rs`). Attaching, listing and
/// taking a snapshot only look, so a lost one is resent; input, a resize, a spawn or
/// a kill changes the shell, so a lost one is never resent blindly (typed
/// input applied twice is worse than once).
static TERM_REQUESTS: &[CommandCap] = &[
    read("term.attach", On(Term)),
    read("term.snapshot", On(Term)),
    read("term.list", On(Term)),
    mutation("term.spawn", On(Term)),
    mutation("term.write", On(Term)),
    mutation("term.resize", On(Term)),
    mutation("term.kill", On(Term)),
];

/// The `layout` capability's requests (`layout.rs`). A get only looks, so a
/// lost one is resent; every change is a mutation, since one applied twice
/// opens a panel twice or closes a tab opened since.
static LAYOUT_REQUESTS: &[CommandCap] = &[
    read("layout.get", On(Layout)),
    mutation("layout.open", On(Layout)),
    mutation("layout.close", On(Layout)),
    mutation("layout.move", On(Layout)),
    mutation("layout.rename", On(Layout)),
    mutation("layout.resize", On(Layout)),
];

/// The `mods` capability's requests (`mods.rs`). A watch said twice is one
/// watch, so a lost one is resent; a card's button pressed once must not run
/// twice.
static MODS_REQUESTS: &[CommandCap] = &[
    read("mods.watch", On(Mods)),
    mutation("mods.act", On(Mods)),
];

/// The `update` capability's request (`update.rs`). The server restarts for
/// it, so a lost one is looked into (which version serves now), never resent.
static UPDATE_REQUESTS: &[CommandCap] = &[mutation("server.update", On(Update))];
