// Clipboard access that survives a non-secure context.
//
// `navigator.clipboard` is gated on a *secure context*: https, or a localhost
// origin. `th web` served over plain http to another machine — the container
// behind a LAN address, the NAS, a reverse proxy without TLS — is not one, so
// the whole API is `undefined` there. Every `navigator.clipboard?.…` call in
// the app silently no-ops in that mode, which is what made "I can't paste into
// the terminal from the browser" look like an SSL problem: it is one, but the
// fix belongs here rather than in the deployment.
//
// Two halves, with different escape hatches:
//
// * **Write** always has one. `document.execCommand("copy")` over a
//   hidden textarea is deprecated but works everywhere, secure context or not,
//   as long as it runs inside a user gesture — which every copy in this app
//   does (a click or a key). So copy never has to fail.
//
// * **Read** has none. Nothing may pull the clipboard out of an insecure page,
//   by design. The only way in is the browser's own paste — ⌘V / ⌃V / the Edit
//   menu — which arrives as a `paste` event carrying `clipboardData`. So
//   `canReadClipboard()` exists to let callers *decline* the key and leave it
//   to the browser, rather than swallowing it and pasting nothing.

/// Whether the async clipboard can be read at all. False over plain http (and
/// in any embedding that withholds the permission), which is the signal for
/// ⌘V handlers to step aside so the native paste event fires instead.
export function canReadClipboard() {
  return typeof navigator.clipboard?.readText === "function";
}

/// The clipboard's text, or "" when it can't be read. Never throws — a denied
/// permission prompt and a missing API look the same to callers.
export async function readClipboard() {
  if (!canReadClipboard()) return "";
  try {
    return (await navigator.clipboard.readText()) ?? "";
  } catch {
    return "";
  }
}

/// Copy `text`, falling back to the execCommand path when the async API is
/// missing or refuses. Resolves true when the text made it to the clipboard.
/// Call it from a user gesture — the fallback needs one.
export async function copyText(text) {
  const s = String(text ?? "");
  if (!s) return false;
  if (typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(s);
      return true;
    } catch {
      // Fall through: Safari refuses writeText outside a gesture it recognises,
      // and the textarea path is not bound by the same rule.
    }
  }
  return legacyCopy(s);
}

// The pre-Clipboard-API copy: put the text in an off-screen textarea, select
// it, and let execCommand lift the selection. Positioned rather than hidden —
// `display: none` and `visibility: hidden` are both unselectable, so the copy
// would silently take nothing.
function legacyCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0";
  document.body.appendChild(ta);
  // Preserve whatever the user had selected: this steals the selection for one
  // synchronous moment, and a terminal's selection is drawn by xterm itself so
  // only DOM selections are at risk.
  const prev = document.getSelection();
  const range = prev && prev.rangeCount ? prev.getRangeAt(0) : null;
  let ok = false;
  try {
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  if (range) {
    prev.removeAllRanges();
    prev.addRange(range);
  }
  return ok;
}

/// Copy with no user gesture behind it — a program's OSC 52, which arrives
/// as terminal output. WebKit refuses the async API there and the textarea
/// fallback needs a gesture too, so the native window goes through the app
/// (clipboard.rs). A browser gets one try at the async API (Chromium allows
/// it while the page has focus); false means the caller should offer a click.
export async function copyOutsideGesture(text) {
  const s = String(text ?? "");
  if (!s) return false;
  const core = window.__TAURI__?.core;
  if (core) {
    try {
      await core.invoke("clipboard_write", { text: s });
      return true;
    } catch {
      // No clipboard tool (a bare Linux box, the phone): try the webview.
    }
  }
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch {
    return false;
  }
}
