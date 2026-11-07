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

/// A holder's row in a listing (holders.rs session_row: `@h<pid>`), as
/// against a legacy tmux window's (`@<n>`).
export const isHolderWindow = (id) => /^@h\d+$/.test(String(id ?? ""));

/// Is this listing row (shellReconcile.js parseWindows, or a pane_sessions
/// row's `window`) a legacy tmux pane?
export const isLegacyWindow = (id) => /^@\d+$/.test(String(id ?? ""));

/// The panes in a listing (shellReconcile.js parseWindows rows) held in a
/// legacy tmux window and in no holder, by host-side name. A holder wins
/// over a window of the same name: the backend attaches the holder.
export function legacyNames(rows) {
  const held = new Set();
  const legacy = new Set();
  for (const w of rows ?? []) {
    if (isHolderWindow(w.id)) held.add(w.name);
    else if (isLegacyWindow(w.id)) legacy.add(w.name);
  }
  for (const name of held) legacy.delete(name);
  return legacy;
}

/// What the Shell sessions panel says of a legacy pane.
export const LEGACY_LABEL = "legacy (tmux)";
