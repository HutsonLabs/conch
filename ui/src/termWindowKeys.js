// The terminal window's rules (termWindow.js), apart from the window so they
// test without one.

/// "copy" / "paste" for a Linux terminal's clipboard keys, else null:
/// Ctrl+Shift+C / Ctrl+Shift+V, and the Insert pair (Ctrl+Insert copies,
/// Shift+Insert pastes) that Omarchy's Super+C / Super+V send to terminals.
export function clipboardKey(e) {
  if (e.altKey || e.metaKey) return null;
  const k = String(e.key ?? "").toLowerCase();
  if (e.ctrlKey && e.shiftKey && (k === "c" || e.code === "KeyC")) return "copy";
  if (e.ctrlKey && e.shiftKey && (k === "v" || e.code === "KeyV")) return "paste";
  if (k === "insert" && e.ctrlKey && !e.shiftKey) return "copy";
  if (k === "insert" && e.shiftKey && !e.ctrlKey) return "paste";
  return null;
}

/// What the window does when its program ends: "hold" keeps it (`--hold`),
/// "close" closes it — a shell's `exit` and a `-e` command's end alike.
export function exitAction(launch) {
  return launch?.hold ? "hold" : "close";
}
