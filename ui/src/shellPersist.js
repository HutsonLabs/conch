// The impure half of persistent shells: probing the host, reconciling at
// boot, styling tmux, and moving snapshots to and from disk. The decisions
// all live in pure modules next door (shellKeys.js, shellReconcile.js,
// shellRestore.js) where they are unit-tested; this is the IO that carries
// them out.
//
// The ladder, top rung first:
//
//   Tier 3a — tmux owns the shell in its own server. The process, its jobs
//             and its real scrollback survive an app restart, a webview
//             reload, and an LRU eviction. Probed on PATH, never bundled;
//             offered at launch when absent (tmuxOffer.js). Every project
//             gets a session named after its folder and every pane a window
//             in it (shells.rs explains the pairing), so `tmux -L hut attach
//             -t <project>` from any terminal joins a project's shells.
//             Applies to REMOTE anchors too — the same rung rebuilt on
//             `ssh exec`, with the server on the far host (see hostReady).
//   Tier 1  — a plain-text scrollback tail on disk, replayed above a fresh
//             shell. No dependencies, so it is what catches the fall when
//             tmux is absent, too old, or the window simply died.
//
// Nothing here may ever throw into a boot path. A host with no tmux, a corrupt
// snapshot, a tmux that changed its output format — every one of those has to
// degrade to "an ordinary empty shell", which is precisely what the app did
// before any of this existed.
import { invoke } from "./tauri.js";
import { connKey } from "./anchors.js";
import { getUiState } from "./uistate.js";
import { getSetting, onSettingsChange } from "./settings.js";
import { hexOf } from "./theme.js";
import { serializedLeafKeys } from "./splitTree.js";
import { isPaneKey, isProjectName, projectSession, sessionName } from "./shellKeys.js";
import { parseWindowNames, parseWindows, reconcileShells } from "./shellReconcile.js";
import { countShells } from "./startScreenModel.js";
import { makeSnapshot, parseSnapshot } from "./shellRestore.js";

/// Fallback only — the real hint comes from tmux_probe, so Rust owns the one
/// string a user might paste. Used when the probe itself fails to answer.
export const TMUX_HINT = "brew install tmux";

let info = { available: false, install_hint: TMUX_HINT, socket: "hut" };
let bootLive = new Set(); // pane keys that had a window when we booted
let readyPromise = null;
let installId = null; // ours, for scoping remote window names — see shellKeys.js

/// Per-host state for remote anchors, keyed by connKey.
///
/// Lazy, not part of boot. A remote probe is a round trip to a machine that
/// may be asleep, unreachable, or behind a slow link, and the local boot path
/// must not wait on any of that — so a host is reconciled the first time a
/// workspace on it opens, and every later pane there awaits the same promise.
///
/// Two maps because the two questions have different shapes: `hostReady` is
/// awaited (once per host, by everything that spawns there), while
/// `sessionFor` is called synchronously inside the spawn it is answering for
/// and must read a settled answer. `hostAvailable` is only ever written when
/// a `hostReady` promise resolves, so a key present there is by construction
/// a host whose reconcile has already finished.
const hosts = new Map(); // connKey → Promise<{ available }>
const hostAvailable = new Map(); // connKey → boolean, once settled
const hostConns = new Map(); // connKey → conn, for restyling every known host

/// What the settings panel and the launch offer show: whether tmux is
/// installed, which version, and what to run if it isn't.
export const tmuxInfo = () => info;

/// The theme tokens tmux is painted with, as `#rrggbb` — the same slots the
/// terminal pane and the chrome around it use, so the status line inside a
/// pane reads as part of the app rather than a stranger's tmux. Plus the one
/// preference tmux has of its own: whether to show that line at all.
export function tmuxStyle() {
  try {
    return {
      bg: hexOf("--ctp-mantle"), // the pane's own background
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

/// Pane keys persisted by EVERY workspace, not just the active one. The
/// orphan sweep reconciles against this union — scoping it to the booting
/// workspace would collect the live windows of every parked one. (See the
/// long note in shellReconcile.js; it is the expensive mistake here.)
export function persistedPaneKeys() {
  const byAnchor = getUiState().termSplits || {};
  const keys = new Set();
  for (const trees of Object.values(byAnchor)) {
    if (!Array.isArray(trees)) continue;
    for (const tree of trees) {
      for (const k of serializedLeafKeys(tree)) if (isPaneKey(k)) keys.add(k);
    }
  }
  return [...keys];
}

/// Repaint every server we know about from the current theme: the local one
/// and each remote host that answered "available". Fire-and-forget — a
/// restyle that fails costs colours, not shells.
function restyle() {
  const style = tmuxStyle();
  if (info.available) invoke("tmux_style", { style }).catch(() => {});
  for (const [key, conn] of hostConns) {
    if (hostAvailable.get(key)) invoke("tmux_style_remote", { conn, style }).catch(() => {});
  }
}

/// Style the server, probe the host, collect orphans, and drop snapshots
/// nothing will ask for. Called once at boot; every later caller awaits the
/// same promise, so the reconcile can never run twice and race its own sweep.
export function initShellPersistence() {
  readyPromise ??= (async () => {
    // The config has to be on disk before the first client could start a
    // server, and it is painted from the theme — so it goes first, and it
    // goes from here rather than from Rust, which cannot see the tokens.
    await invoke("tmux_style", { style: tmuxStyle() }).catch(() => {});
    try {
      info = await invoke("tmux_probe");
    } catch {
      info = { available: false, install_hint: info.install_hint, socket: info.socket };
    }
    // Ours for the whole run. Only remote names use it, but it is fetched
    // here so a remote workspace opening later never has to wait for it.
    try {
      installId = await invoke("install_id");
    } catch {
      // Without an id we cannot mint a *scoped* name, and an unscoped one on
      // a shared host is the sweep hazard rule 3 exists to prevent. So a
      // failure here disables remote persistence rather than downgrading it.
      installId = null;
    }
    const wanted = persistedPaneKeys();
    // Prune snapshots even when tmux is unavailable — Tier 1 writes them
    // regardless, so the directory grows on every host.
    invoke("shell_snapshot_prune", { keep: wanted }).catch(() => {});
    // A theme switch repaints the status line inside every open pane; the
    // status toggle is the same repaint. Registered once, here, so a host
    // probed later is covered too.
    window.addEventListener("theme-changed", restyle);
    onSettingsChange((patch) => {
      if ("tmuxStatus" in patch) restyle();
    });
    if (!info.available) return;
    try {
      const windows = parseWindowNames(await invoke("tmux_list"));
      const { attach, orphans } = reconcileShells(wanted, windows);
      bootLive = new Set(attach);
      // Ids, never "everything", so this can only reach what we enumerated.
      if (orphans.length) invoke("tmux_kill", { sessions: orphans }).catch(() => {});
    } catch {
      // A tmux that lists but cannot be understood is a tmux we should not
      // hand shells to. Falling back to Tier 1 loses jobs, not data.
      info = { ...info, available: false };
    }
  })();
  return readyPromise;
}

export const shellsReady = () => readyPromise ?? initShellPersistence();

/// Ask again whether tmux is installed — after the launch offer's install
/// has run, or when the settings row is looked at. Promotes the ladder in
/// place: nothing existed on the server to reconcile, so new panes simply
/// start getting windows. Never demotes — a probe that fails transiently
/// must not strand the windows already open.
export async function refreshTmux() {
  await shellsReady();
  try {
    const fresh = await invoke("tmux_probe");
    if (fresh?.available && !info.available) {
      await invoke("tmux_style", { style: tmuxStyle() }).catch(() => {});
    }
    if (fresh?.available || !info.available) info = fresh;
  } catch {
    // Keep what we knew.
  }
  return info;
}

/// Is this connection one we can persist shells on? Every SSH one is.
const persistable = (conn) => !!conn;

/// Probe and reconcile one SSH host, once. Every pane on that host awaits the
/// same promise, so the sweep cannot run twice and race itself — the same
/// discipline `readyPromise` gives the local host.
///
/// Never throws and never rejects: an unreachable host resolves to
/// "unavailable", which puts its panes on a plain login shell with Tier 1
/// catching the fall. That is also what a host without tmux does, and the two
/// are deliberately indistinguishable here — a probe is the wrong place to
/// report a dead link, and the spawn that follows reports it properly.
export function hostReady(conn) {
  if (!persistable(conn)) return Promise.resolve({ available: false });
  const key = connKey(conn);
  if (!hosts.has(key)) {
    hostConns.set(key, conn);
    const settle = (available) => {
      hostAvailable.set(key, available);
      return { available };
    };
    hosts.set(
      key,
      (async () => {
        // The local probe owns `installId`, and a remote name is unsafe
        // without one (rule 3), so the local side has to settle first.
        await shellsReady();
        if (!installId) return settle(false);
        let probe;
        try {
          // The probe writes the host's config too, painted from the theme
          // as of now — a later switch repaints it through restyle().
          probe = await invoke("tmux_probe_remote", { conn, style: tmuxStyle() });
        } catch {
          return settle(false);
        }
        if (!probe?.available) return settle(false);
        try {
          const windows = parseWindowNames(await invoke("tmux_list_remote", { conn }));
          const wanted = persistedPaneKeys();
          const { attach, orphans } = reconcileShells(wanted, windows, installId);
          // One shared `bootLive` across hosts: pane keys are globally unique,
          // so a key can only ever belong to one host's window, and the set
          // is only ever asked "was this pane live when we found it".
          for (const k of attach) bootLive.add(k);
          if (orphans.length) {
            invoke("tmux_kill_remote", { conn, sessions: orphans }).catch(() => {});
          }
        } catch {
          // Same rule as locally: a tmux we cannot understand is one we should
          // not hand a live shell to.
          return settle(false);
        }
        return settle(true);
      })(),
    );
  }
  return hosts.get(key);
}

/// The host window a pane should attach to, or null to spawn a plain login
/// shell.
///
/// `conn` is the pane's anchor connection — null for a local anchor, an SSH
/// descriptor for a remote one. A remote pane gets a name only once
/// `hostReady(conn)` has resolved available, so callers must await that first;
/// unprobed, this answers null and the pane would spawn a fresh shell beside
/// its own still-running window.
export function sessionFor(paneKey, { conn = null } = {}) {
  if (!isPaneKey(paneKey)) return null;
  if (persistable(conn)) {
    return hostAvailable.get(connKey(conn)) && installId
      ? sessionName(paneKey, installId)
      : null;
  }
  if (!info.available) return null;
  return sessionName(paneKey);
}

/// The tmux session a pane's project lives in — the anchor's folder name,
/// sanitised (shellKeys.js). Paired with `sessionFor`: a spawn that has a
/// window name needs the session that window belongs to, and both come from
/// the same anchor. Null when the anchor has no usable path.
export function projectFor(anchor) {
  const name = projectSession(anchor?.path);
  return isProjectName(name) ? name : null;
}

/// Live shells per tmux project on one host: the local server for a null
/// `conn`, that SSH host's otherwise. Null when the host isn't using tmux (not
/// installed, or a remote host not probed yet — this never probes, since the
/// start screen that asks must not wait on a sleeping machine). Never throws.
///
/// Counted over the same scoped names the sweep uses, so a remote host shared
/// with another install reports only this install's shells.
export async function shellCounts(conn = null) {
  try {
    if (persistable(conn)) {
      if (!hostAvailable.get(connKey(conn)) || !installId) return null;
      return countShells(parseWindows(await invoke("tmux_list_remote", { conn }), installId));
    }
    if (!info.available) return null;
    return countShells(parseWindows(await invoke("tmux_list")));
  } catch {
    return null;
  }
}

/// Did this pane have a live window when the app started? Decides whether
/// its Tier-1 snapshot is labelled "restored" (the shell is gone) or
/// "snapshot" (the live shell is about to replay below it).
export const wasLiveAtBoot = (paneKey) => bootLive.has(paneKey);

/// Read a pane's snapshot off disk. Returns null for missing or unreadable
/// ones — the caller then just spawns an empty shell.
export async function loadSnapshot(paneKey) {
  try {
    const raw = await invoke("shell_snapshot_load", { paneKey });
    return raw ? parseSnapshot(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/// Write a pane's scrollback tail. Fire-and-forget: a snapshot is a
/// convenience and must never make the caller wait or fail.
export function saveSnapshot(paneKey, tail, meta) {
  if (!isPaneKey(paneKey) || !tail?.length) return;
  try {
    const json = JSON.stringify(makeSnapshot(tail, meta));
    invoke("shell_snapshot_save", { paneKey, json }).catch(() => {});
  } catch {
    // A buffer that will not serialize is a buffer we go without.
  }
}

/// Kill one pane's window, wherever it lives. The single place that decides
/// local-vs-remote for a reap, so `dropShell` and `resetSession` cannot drift
/// apart on it — killing the LOCAL `hut_<paneKey>` for a pane whose window is
/// a scoped name on some SSH host would leave the real one running forever and,
/// worse, could collide with a local pane that legitimately owns that name.
///
/// Returns a promise so `resetSession` can await it; `dropShell` doesn't.
function killSession(paneKey, conn) {
  if (persistable(conn)) {
    if (!hostAvailable.get(connKey(conn)) || !installId) return Promise.resolve();
    return invoke("tmux_kill_remote", {
      conn,
      sessions: [sessionName(paneKey, installId)],
    }).catch(() => {});
  }
  if (!info.available || conn) return Promise.resolve();
  return invoke("tmux_kill", { sessions: [sessionName(paneKey)] }).catch(() => {});
}

/// Forget a pane for good: kill its window and delete its snapshot. For a
/// pane the USER closed — not one merely evicted from the retain LRU, whose
/// whole point now is that it can be re-attached later.
export function dropShell(paneKey, conn = null) {
  if (!isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  killSession(paneKey, conn);
  // Snapshots are Tier 1 and always local — a remote pane's scrollback tail is
  // written on THIS machine, since it is our xterm that holds the buffer.
  invoke("shell_snapshot_prune", { keep: persistedPaneKeys().filter((k) => k !== paneKey) })
    .catch(() => {});
}

/// Kill a pane's window but keep its snapshot — what ⌘R (restart) needs.
/// Re-attaching to a surviving shell is the opposite of a restart, so the
/// window has to go first; the snapshot stays because restart() has always
/// replayed the old scrollback above the new shell.
export async function resetSession(paneKey, conn = null) {
  if (!isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  await killSession(paneKey, conn);
}
