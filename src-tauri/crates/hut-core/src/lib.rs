// hut-core: the command implementations behind every workspace.
//
// fs, search, git, watch, lsp, pty, and agents move here from src-tauri
// (docs/plans/remote-server.md, Phase 4) so that the local app, hut-server on
// an SSH host, and hut-server on a paired device all run the same code. The
// crate must never depend on Tauri: hut-server is built as a static musl
// binary for machines with no GUI stack.
