// Claude Code in the app's theme ("the skin"): the theme you pick in
// Settings becomes a Claude Code custom theme, so a Claude session in a
// terminal tab wears the same colors as the terminal around it.
//
// The work is the backend's (hut_core::claude_skin, src-tauri claude.rs):
// `claude_skin_apply` writes `conch.json` into Claude's themes dir (Claude
// watches it, so running sessions on the skin repaint), and
// `claude_skin_enable` points Claude's `theme` setting at it, or puts back
// what it said before. Both take a `conn`: an SSH host's run on its
// conch-server, where its Claude sessions run. A host whose server predates
// the skin answers "unknown command", and is left as it is.
//
// What triggers a sync is a *committed* pick — the settings change, not
// the "theme-changed" event: the picker's hover preview paints (and fires
// theme-changed) for every card the pointer crosses, and rewriting Claude's
// theme file under a running session for each would be noise. Omarchy's
// live palette (omarchyTheme.js) commits through setSettings too, so it
// follows. Each host syncs at boot (this machine) or when its session
// connects (an SSH host), and again on every pick and on the switch.
//
// The main window does it (any window would do — the calls are idempotent —
// but one is enough); a `th web` page does it too, which lands on the
// machine serving the page. The phone and the iPad have no machine of
// their own to theme, and don't.

import { resolveTheme } from "./themes.js";
import { remoteKey } from "./remoteStatus.js";

/// The settings a sync depends on.
export const SKIN_KEYS = ["theme", "themeSource", "claudeSkin"];

/// Whether the skin is on (the setting defaults on).
export const skinOn = (s) => s.claudeSkin !== false;

/// What `claude_skin_apply` is sent for the committed theme: its source and
/// the accent the app paints (themes.js autoAccent, resolved).
export function skinPayload(s) {
  const t = resolveTheme(s.theme, s.themeSource);
  return { source: t.source, accent: t.tokens["--accent"] };
}

let status = null; // this machine's last answer: { installed, enabled } or { error }
const statusSubs = new Set();

/// This machine's state for Settings: `{ installed, enabled }`, `{ error }`,
/// or null before the first answer.
export const claudeSkinStatus = () => status;

/// Call `fn` whenever this machine's state changes; returns the unsubscribe.
export function onClaudeSkinStatus(fn) {
  statusSubs.add(fn);
  return () => statusSubs.delete(fn);
}

function report(next) {
  status = next;
  for (const fn of statusSubs) fn(next);
}

/// Start syncing. `invoke`/`listen` are tauri.js's, `settings` and
/// `onSettingsChange` settings.js's. Returns `{ sync(conn) }` for tests.
export function initClaudeSkin({ invoke, listen }, { settings, onSettingsChange }) {
  const hosts = new Map(); // remote key → conn, for every connected SSH host
  const withConn = (args, conn) => (conn ? { ...args, conn } : args);

  // `what`: "apply" (the theme changed), "enable" (the switch moved) or
  // "all" (a host just came up).
  async function sync(conn, what = "all") {
    const s = settings();
    const on = skinOn(s);
    try {
      if (on) await invoke("claude_skin_apply", withConn(skinPayload(s), conn));
      if (what === "apply") return;
      const r = await invoke("claude_skin_enable", withConn({ on }, conn));
      if (!conn) report({ installed: !!r?.installed, enabled: !!r?.enabled });
    } catch (e) {
      if (!conn) report({ error: String(e) });
    }
  }

  const everywhere = (what) => {
    sync(null, what);
    for (const conn of hosts.values()) sync(conn, what);
  };

  onSettingsChange((changed) => {
    if ("claudeSkin" in changed) everywhere("enable");
    else if (("theme" in changed || "themeSource" in changed) && skinOn(settings())) everywhere("apply");
  });

  listen?.("remote://state", (e) => {
    const p = e?.payload;
    const key = remoteKey(p?.conn);
    if (!key || typeof p.conn !== "object") return;
    if (p.state !== "connected") {
      hosts.delete(key);
      return;
    }
    if (hosts.has(key)) return;
    hosts.set(key, p.conn);
    sync(p.conn);
  });

  sync(null);
  return { sync };
}
