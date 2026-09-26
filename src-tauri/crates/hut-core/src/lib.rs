// hut-core: the command implementations behind every workspace.
//
// fs, search, git, watch, lsp, pty, and agents move here from src-tauri
// (docs/plans/remote-server.md, Phase 4) so that the local app, hut-server on
// an SSH host, and hut-server on a paired device all run the same code. The
// crate must never depend on Tauri: hut-server is built as a static musl
// binary for machines with no GUI stack.
//
// The first slice (B4.1) is fs, search, and git. Each function works on the
// machine it runs on; which machine that is (the laptop, an SSH host, a
// paired device) is the caller's business.
//
// The second slice (Phase 6) is watch, lsp, pty, and agents: the parts that
// push as well as answer. What they push goes to an `EventSink` under the
// app's own event names and payloads, so the local app can hand them to its
// webviews and hut-server can relay them to a client unchanged. The git
// status service and worktree watcher (`git_watch`) and the language-server
// auto-install (`lsp_install`) push the same way. The rest of the agents
// capability answers without pushing: answering an agent's prompt
// (`answers`), the context card (`agent_context`), the CLI's trust and
// registry (`claude_cli`), its transcripts (`sessions`), and a run's session
// tree and leftover worktree (`housekeep`).
//
// A paired device's hut-server also answers what the frontend asks the
// device about itself: the workspace document its app publishes
// (`workspace_doc`), a folder typed for it (`fs::resolve_dir`), and which
// language servers it has (`lsp::probe`).

pub mod agent_context;
pub mod agents;
pub mod answers;
pub mod claude_cli;
pub mod error;
pub mod events;
pub mod fs;
pub mod git;
pub mod git_watch;
pub mod housekeep;
pub mod lsp;
pub mod lsp_install;
pub mod pty;
pub mod repo;
pub mod search;
pub mod sessions;
pub mod watch;
pub mod workspace_doc;

pub use error::CoreError;
pub use events::EventSink;
