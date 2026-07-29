// External links. The webview never services window.open / target=_blank
// (WKWebView returns null with no UI delegate), so every link in the app —
// markdown anchors, the commit toast, terminal URLs — routes through the
// opener plugin instead. http(s) only: terminal output is attacker-influenced
// (anything can print an escape-laden URL), so no other scheme reaches
// LaunchServices from a click.
import { invoke } from "./tauri.js";

export function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  invoke("plugin:opener|open_url", { url }).catch(() => {});
}

/// One delegated handler covers every anchor the app renders, present and
/// future — nothing needs a per-element listener. In-page `#` hrefs (markdown
/// allows them) keep their default no-op.
export function initLinks() {
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a[href]");
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#")) return;
    e.preventDefault();
    openExternal(a.href);
  });
}
