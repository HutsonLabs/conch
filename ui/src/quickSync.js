// Pushes the quick terminal's preferences down to Rust (quick.rs), which owns
// the global hotkey. The preferences live in the settings blob like every
// other, which Rust can't read, so each GUI window sends them at boot and on
// every change; the same values twice are a no-op there.
//
// The last answer is kept for the settings row, which shows why a hotkey
// didn't take (another app holds it) instead of a switch that is on and a key
// that does nothing.
//
// The theme's mantle rides along: it is the quick window's background for
// the moment before its page paints, which Rust can't read from the theme.
import { invoke, inApp } from "./tauri.js";
import { settings, onSettingsChange } from "./settings.js";
import { hexOf } from "./theme.js";

const KEYS = ["quickTerminal", "quickHotkey", "quickHideOnBlur"];

let problem = null;

/// Why the hotkey isn't registered, or null when it is (or is switched off).
export const quickHotkeyProblem = () => problem;

function sync() {
  const s = settings();
  invoke("quick_terminal_configure", {
    enabled: !!s.quickTerminal,
    hotkey: String(s.quickHotkey ?? ""),
    hideOnBlur: !!s.quickHideOnBlur,
    background: hexOf("--ctp-mantle"),
  })
    .then(() => report(null))
    .catch((e) => report(String(e)));
}

function report(next) {
  if (next === problem) return;
  problem = next;
  window.dispatchEvent(new CustomEvent("quick-hotkey-status", { detail: problem }));
}

/// GUI only: a browser page served by `th web` has no hotkey to set.
export function initQuickTerminal() {
  if (!inApp) return;
  sync();
  onSettingsChange((patch) => {
    if (KEYS.some((k) => k in patch)) sync();
  });
  // A theme kept, not one previewed under the settings modal's pointer.
  window.addEventListener("theme-changed", (e) => {
    if (e.detail?.id === settings().theme) sync();
  });
}
