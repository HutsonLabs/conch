// Which backend a persistent pane is attached by, as the page has to know it
// before the pane's first byte arrives: a tmux client's bytes go through
// tmuxStream.js (its alternate-screen, passthrough and skipped-line fixes,
// its refresh and claim keys typed into the client), a shell holder's go
// straight into xterm, byte for byte, as a plain PTY's do (#50).
//
// The page mirrors the backend's own rule (src-tauri/src/holders.rs
// local_attach, remote/holders.rs remote_attach) rather than being told:
// under `terminal.backend = "holder"` a pane with a holder, or with nothing
// yet, is a holder; one with only a tmux window (made before holders were
// the default) stays a tmux client until that window ends. Under "tmux", on
// a phone, and for a watched shell, everything is tmux. Pure: the listings
// come from shellPersist.js, and ui/test/holderDefault.test.js pins it.

/// A holder's row in a listing (holders.rs session_row: `@h<pid>`), as
/// against a tmux window's (`@<n>`).
export const isHolderWindow = (id) => /^@h\d+$/.test(String(id ?? ""));

/// The panes in a listing (shellReconcile.js parseWindows rows) held in a
/// tmux window and in no holder: the legacy ones, by host-side name.
export function legacyTmuxNames(rows) {
  const held = new Set();
  const tmux = new Set();
  for (const w of rows ?? []) (isHolderWindow(w.id) ? held : tmux).add(w.name);
  for (const name of held) tmux.delete(name);
  return tmux;
}

/// "holder", "tmux", or null for a plain shell (no session).
///
///   session  the spawn's pane name (shellPersist.js sessionFor), or null
///   watch    another device's shell, watched: always a tmux client
///   holders  new panes go to holders here (shellPersist.js holdersOn)
///   legacy   the pane is listed in a tmux window and no holder
export function paneBackend({ session, watch = false, holders, legacy }) {
  if (!session) return null;
  if (watch || !holders || legacy) return "tmux";
  return "holder";
}

/// Does this pane's output go through tmuxStream.js (and its resizes,
/// refresh, claim and copy-mode keys, history captures and status row)?
/// `pane.tmux` is every persistent pane's identity, holders' included.
export const viaTmux = (pane) => pane?.tmux?.backend === "tmux";
