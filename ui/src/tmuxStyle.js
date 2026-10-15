// What tmux on the `-L hut` server is painted with, for shellPersist.js and
// the quick terminal (quick.js) alike. Rust writes the config (shells.rs);
// only the page can read the theme tokens, so the colors come from here.
import { getSetting } from "./settings.js";
import { hexOf } from "./theme.js";

/// The theme tokens tmux is painted with, as `#rrggbb` — the same slots the
/// terminal pane and the chrome around it use, so the status line inside a
/// pane reads as part of the app rather than a stranger's tmux. Plus the one
/// preference tmux has of its own: whether to show that line at all.
export function tmuxStyle() {
  try {
    return {
      // The dark ink on accent fills (copy mode, matches). The status line
      // itself is bg=default (pty.rs tmux_conf): transparent, so it sits on
      // whatever surface the pane does — glass, solid base or mantle.
      bg: hexOf("--ctp-mantle"),
      fg: hexOf("--ctp-text"),
      accent: hexOf("--ctp-mauve"),
      muted: hexOf("--ctp-subtext0"),
      border: hexOf("--ctp-surface1"),
      status: getSetting("tmuxStatus") !== false,
    };
  } catch {
    // No DOM, no tokens: Rust falls back to the default theme's values.
    return { bg: "", fg: "", accent: "", muted: "", border: "", status: true };
  }
}
