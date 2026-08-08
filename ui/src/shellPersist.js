// The impure half of persistent shells: probing the host, reconciling at
// boot, and moving snapshots to and from disk. The decisions all live in
// pure modules next door (shellKeys.js, shellReconcile.js, shellRestore.js)
// where they are unit-tested; this is the IO that carries them out.
//
// The ladder, top rung first:
//
//   Tier 3a — zmx owns the shell in its own daemon. The process, its jobs and
//             its real scrollback survive an app restart, a webview reload,
//             and an LRU eviction. Optional: probed on PATH, never bundled.
//   Tier 1  — a plain-text scrollback tail on disk, replayed above a fresh
//             shell. No dependencies, so it is what catches the fall when
//             zmx is absent, out of date, or the session simply died.
//
// Nothing here may ever throw into a boot path. A host with no zmx, a corrupt
// snapshot, a zmx that changed its output format — every one of those has to
// degrade to "an ordinary empty shell", which is precisely what the app did
// before any of this existed.
import { invoke } from "./tauri.js";
import { getUiState } from "./uistate.js";
import { serializedLeafKeys } from "./splitTree.js";
import { isPaneKey, sessionName } from "./shellKeys.js";
import { parseSessionNames, reconcileShells } from "./shellReconcile.js";
import { makeSnapshot, parseSnapshot } from "./shellRestore.js";

let info = { available: false, install_hint: "brew install neurosnap/tap/zmx" };
let bootLive = new Set(); // pane keys that had a session when we booted
let readyPromise = null;

/// What the settings panel shows: whether zmx is installed, which version,
/// and what to run if it isn't.
export const zmxInfo = () => info;

/// Pane keys persisted by EVERY workspace, not just the active one. The
/// orphan sweep reconciles against this union — scoping it to the booting
/// workspace would collect the live sessions of every parked one. (See the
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

/// Probe the host, collect orphans, and drop snapshots nothing will ask for.
/// Called once at boot; every later caller awaits the same promise, so the
/// reconcile can never run twice and race its own sweep.
export function initShellPersistence() {
  readyPromise ??= (async () => {
    try {
      info = await invoke("zmx_probe");
    } catch {
      info = { available: false, install_hint: info.install_hint };
    }
    const wanted = persistedPaneKeys();
    // Prune snapshots even when zmx is unavailable — Tier 1 writes them
    // regardless, so the directory grows on every host.
    invoke("shell_snapshot_prune", { keep: wanted }).catch(() => {});
    if (!info.available) return;
    try {
      const sessions = parseSessionNames(await invoke("zmx_list", { short: true }));
      const { attach, orphans } = reconcileShells(wanted, sessions);
      bootLive = new Set(attach);
      // Ids, never "everything" — the same bulk-action discipline
      // agents_stop_all follows, so this can only reach what we enumerated.
      if (orphans.length) invoke("zmx_kill", { sessions: orphans }).catch(() => {});
    } catch {
      // A zmx that lists but cannot be understood is a zmx we should not
      // hand shells to. Falling back to Tier 1 loses jobs, not data.
      info = { ...info, available: false };
    }
  })();
  return readyPromise;
}

export const shellsReady = () => readyPromise ?? initShellPersistence();

/// The host session a pane should attach to, or null to spawn a plain login
/// shell. Remote (SSH) anchors always get null: their PTY comes from
/// ssh::spawn_pty, which never runs a local zmx — persisting those is Phase 3
/// (zmosh) territory.
export function sessionFor(paneKey, { remote = false } = {}) {
  if (!info.available || remote || !isPaneKey(paneKey)) return null;
  return sessionName(paneKey);
}

/// Did this pane have a live session when the app started? Decides whether
/// its Tier-1 snapshot is labelled "restored" (the shell is gone) or
/// "snapshot" (the live session is about to replay below it).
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

/// Forget a pane for good: kill its session and delete its snapshot. For a
/// pane the USER closed — not one merely evicted from the retain LRU, whose
/// whole point now is that it can be re-attached later.
export function dropShell(paneKey) {
  if (!isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  if (info.available) {
    invoke("zmx_kill", { sessions: [sessionName(paneKey)] }).catch(() => {});
  }
  invoke("shell_snapshot_prune", { keep: persistedPaneKeys().filter((k) => k !== paneKey) })
    .catch(() => {});
}

/// Kill a pane's session but keep its snapshot — what ⌘R (restart) needs.
/// Re-attaching to a surviving session is the opposite of a restart, so the
/// session has to go first; the snapshot stays because restart() has always
/// replayed the old scrollback above the new shell.
export async function resetSession(paneKey) {
  if (!info.available || !isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  await invoke("zmx_kill", { sessions: [sessionName(paneKey)] }).catch(() => {});
}

/// Every `hut_` session on the host, with details, for the drawer's "shells"
/// group. Empty when zmx is unavailable.
export async function listShellSessions() {
  if (!info.available) return [];
  try {
    const { parseSessions } = await import("./shellReconcile.js");
    const rows = parseSessions(await invoke("zmx_list", { short: false }));
    return rows.filter((r) => r.name.startsWith("hut_"));
  } catch {
    return [];
  }
}

/// Kill sessions by name — the drawer's bulk action. Ids, never "everything".
export function killSessions(names) {
  if (!info.available || !names?.length) return Promise.resolve();
  return invoke("zmx_kill", { sessions: names }).catch(() => {});
}
