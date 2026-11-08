// Legacy tmux panes: the UI half of src-tauri/src/legacy_tmux.rs.
//
// Shell holders hold every new pane (#50, and since #52 the only backend).
// A pane that was already running in tmux (`tmux -L hut`) when term.hut was
// upgraded runs on there until it ends: the backend lists it beside the
// holders, attaches it (as plain PTY output, nothing done to its bytes) and
// stops it. All the page needs to know about such a pane is that it is one,
// to say so in the Shell sessions panel. This module goes once no
// pre-upgrade tmux panes remain anywhere.
//
// It is the one file under ui/src whose code may name tmux
// (src-tauri/tests/no_tmux.rs pins that).

/// Is this listing row (shellReconcile.js parseWindows, or a pane_sessions
/// row's `window`) a legacy tmux pane?
export const isLegacyWindow = (id) => /^@\d+$/.test(String(id ?? ""));

/// What the Shell sessions panel says of a legacy pane.
export const LEGACY_LABEL = "legacy (tmux)";
