// hut-core: the command implementations behind every workspace.
//
// fs, search, git, watch, lsp, pty, and agents move here from src-tauri
// (docs/plans/remote-server.md, Phase 4) so that the local app and conch-server
// on an SSH host run the same code. The
// crate must never depend on Tauri: conch-server is built as a static musl
// binary for machines with no GUI stack.
//
// The first slice (B4.1) is fs, search, and git. Each function works on the
// machine it runs on; which machine that is (the laptop or an SSH host) is
// the caller's business.
//
// The second slice (Phase 6) is watch, lsp, pty, and agents: the parts that
// push as well as answer. What they push goes to an `EventSink` under the
// app's own event names and payloads, so the local app can hand them to its
// webviews and conch-server can relay them to a client unchanged. The git
// status service and worktree watcher (`git_watch`) and the language-server
// auto-install (`lsp_install`) push the same way. The rest of the agents
// capability answers without pushing: the context card (`agent_context`)
// and the CLI's workspace trust (`claude_cli`). `toolpath` is where a
// host's tools are found: the one search a language server's install,
// probe and launch share, here and on every SSH host. `history` is the
// local history (improvement #6): every save and watched change of a text
// file, kept in `~/.conch/history/` (`app_dir`) on the host that owns the file.
// `layout` is a project's panel layout kept on the host (a tree of panels,
// each with its ordered tabs of holder panes and agents, and a revision),
// which every client of the daemon edits and follows. `vcs` says whether a
// workspace is under git or jj (a colocated `.jj/` and a usable jj on the
// host), and names a jj workspace's detached HEAD. `land` lands a jj
// workspace on the bookmark its breadcrumb picks (kit's land-target
// contract), through `kit merge` or natively. `atomic` is the durable
// temp + fsync + rename + dir-fsync write the small state files share.
// `claude_skin` is Claude Code in the app's theme: a custom theme file
// from the picked colors, and the `theme` setting that selects it.
// `claude_mods` is Conch's Claude Code mods on a host: the bundled
// marketplace copied and registered with the host's Claude Code, and each
// mod switched on or off, for the app's Mac and every conch-server host.
// `commit_diff` is one commit of a jj repo as hunks with fingerprints, and
// `review` the marks and notes on them, kept under the app dir by change id.
// `conflicts` shows a commit's conflicts side by side and settles them.
// `go_back` puts the repo back to an earlier step of the undo list.
// `versions` is a commit's earlier versions, compared and put back.
// `pick` splits off or moves some of a commit's files, hunks or lines.

pub mod branches;
pub mod changes;
pub mod commit_diff;
pub mod conflicts;
pub mod agent_context;
pub mod app_dir;
pub mod atomic;
pub mod claude_skin;
pub mod agents;
pub mod claude_cli;
pub mod claude_mods;
// `kit_refresh` keeps an installed kit at the version Conch ships.
pub mod kit_refresh;
pub mod claude_state;
pub mod env;
pub mod error;
pub mod events;
pub mod fs;
pub mod git;
pub mod git_watch;
pub mod go_back;
pub mod history;
pub mod jj;
pub mod json_edit;
pub mod legacy_hook;
pub mod land;
pub mod layout;
pub mod lsp;
pub mod lsp_install;
pub mod pane_io;
pub mod pick;
pub mod pty;
pub mod repo;
pub mod review;
pub mod rlimit;
pub mod screen;
pub mod search;
pub mod shell_integration;
pub mod sync;
pub mod toolpath;
pub mod transcript;
pub mod vcs;
pub mod versions;
pub mod watch;

pub use error::CoreError;
pub use events::EventSink;
