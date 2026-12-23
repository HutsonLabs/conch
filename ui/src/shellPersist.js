// The impure half of persistent shells: probing hosts, reconciling at
// boot, and moving snapshots to and from disk. The decisions
// all live in pure modules next door (shellKeys.js, shellReconcile.js,
// shellRestore.js) where they are unit-tested; this is the IO that carries
// them out.
//
// The ladder, top rung first:
//
//   Tier 3a — a shell holder (`conch-server hold`, src-tauri/src/holders.rs)
//             owns the shell, outside the app. The process, its jobs and its
//             real scrollback survive an app restart, a webview reload, and
//             an LRU eviction. Panes still in tmux from before the upgrade
//             run on there as legacy until they end (legacyTmux.js). Applies
//             to REMOTE anchors too — the same rung rebuilt on `ssh exec`,
//             with conch-server holding the shells on the far host (see
//             hostReady).
//   Tier 1  — a plain-text scrollback tail on disk, replayed above a fresh
//             shell. No dependencies, so it is what catches the fall when a
//             host can't hold panes, or the holder simply died.
//
// Nothing here may ever throw into a boot path. A host without conch-server, a
// corrupt snapshot, a listing that can't be read — every one of those has to
// degrade to "an ordinary empty shell", which is precisely what the app did
// before any of this existed.
import { invoke, listen, inApp, ownLabel } from "./tauri.js";
import { connKey } from "./anchors.js";
import { getUiState, windowStates, dropWindowState, dropStaleWindowStates } from "./uistate.js";
import { retirer } from "./winState.js";
import { isPaneKey, isProjectName, projectSession, sessionName } from "./shellKeys.js";
import { parseWindowNames, parseWindows, reconcileShells } from "./shellReconcile.js";
import { countShells } from "./startScreenModel.js";
import { makeSnapshot, parseSnapshot } from "./shellRestore.js";
import { fromV1, leafIdsOf, parseHolder } from "./hostLayout.js";
import { isMobile } from "./platform.js";
import { agentPanes } from "./agentSessions.js";

let bootLive = new Set(); // pane keys that had a window when we booted
let readyPromise = null;
let installId = null; // ours, for scoping remote window names — see shellKeys.js

/// This install's id (null until the local probe has asked), for links to
/// our remote shells that another device can follow (lineLinks.js).
export const myInstallId = () => installId;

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

/// Whether this machine's panes persist: on every desktop app, where shell
/// holders (src-tauri/src/holders.rs) need nothing installed. A phone has no
/// local shells at all. The commands this opens (pane_list, pane_kill,
/// pane_sessions) list and stop holders and legacy panes alike.
const localPersists = () => !isMobile;

/// The pane keys of one saved tab (terminals.js saveTabs): a pane key, or —
/// saved while a tab could split — a tree of them (`{d, r, a, b}`), read
/// without building one. Malformed nodes contribute nothing rather than
/// throwing: this feeds an orphan sweep, and the safe failure is to under-
/// report (leak a session) rather than over-report.
export function treeKeys(data, out = []) {
  if (typeof data === "string") {
    if (data) out.push(data);
  } else if (data && typeof data === "object") {
    treeKeys(data.a, out);
    treeKeys(data.b, out);
  }
  return out;
}

/// Pane keys persisted by EVERY workspace, not just the active one. The
/// orphan sweep reconciles against this union — scoping it to the booting
/// workspace would collect the live windows of every parked one. (See the
/// long note in shellReconcile.js; it is the expensive mistake here.)
export function persistedPaneKeys(state = getUiState()) {
  const byAnchor = state?.termSplits || {};
  const keys = new Set();
  for (const trees of Object.values(byAnchor)) {
    if (!Array.isArray(trees)) continue;
    for (const tree of trees) {
      for (const k of treeKeys(tree)) if (isPaneKey(k)) keys.add(k);
    }
  }
  // A remote project's host layout (#58, terminals.js) is the truth there:
  // a pane in the last copy of it is wanted even if this window's trees
  // never got to save it.
  for (const saved of Object.values(state?.termHostLayouts || {})) {
    // A copy cached by a build from before panels is schema 1.
    const doc = saved?.doc?.v === 1 ? fromV1(saved.doc) : saved?.doc;
    for (const id of leafIdsOf(doc)) {
      const k = parseHolder(id)?.key;
      if (k) keys.add(k);
    }
  }
  return [...keys];
}

/// Every pane some open window still wants, and the labels of those windows.
///
/// The same union again, one level up: with File ▸ New Window, this window's
/// saved tabs are not the only ones, and a sweep against them alone read
/// every other window's shells as orphans. So: this window's panes, every
/// open window's (their uistate blobs), and every terminal with a session in
/// the backend right now — a pane another window has just minted is spawning
/// (pty_live_ids) before its window has written it to its layout. Call it
/// AFTER listing the host's windows: any window in that list was created by a
/// spawn whose session is already in the backend's map.
///
/// `closing` is a window that just went and must not count as open even if
/// the registry has not caught up yet. A browser page answers with its own
/// panes only: it never sweeps (web/dispatch.rs refuses the kills).
async function liveShellKeys(closing = null) {
  const keys = new Set(persistedPaneKeys());
  let labels = [];
  if (!inApp) return { keys: [...keys], labels };
  // A phone has one window and may not register the window commands at all
  // (docs/mobile.md: the local-only ones are switched off there), so a
  // failure means "just this one" rather than "can't tell" — which would turn
  // remote persistence off with it (hostReady).
  const soft = (p, fallback) => (isMobile ? p.catch(() => fallback) : p);
  labels = (await soft(invoke("gui_windows"), ["main"])).filter((l) => l !== closing);
  // Main's layout counts even while main is closed: closing it keeps its
  // shells for the next main to re-attach (main.rs release_gui_window).
  const owners = labels.includes("main") ? labels : ["main", ...labels];
  for (const state of windowStates(owners)) {
    for (const k of persistedPaneKeys(state)) keys.add(k);
  }
  for (const id of await soft(invoke("pty_live_ids"), [])) if (isPaneKey(id)) keys.add(id);
  return { keys: [...keys], labels };
}

/// List this machine's panes, collect orphans, and drop snapshots nothing
/// will ask for. Called once at boot; every later caller awaits the
/// same promise, so the reconcile can never run twice and race its own sweep.
export function initShellPersistence() {
  readyPromise ??= (async () => {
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
    // Another window closed: its shells end with it (main.rs hung up its
    // terminals; its panes and snapshots are retired here).
    if (inApp) listen("gui://window-closed", (e) => retireWindow(e.payload?.label));
    // A connection to a host just came up (a dial after a dead link, or
    // ⌘⇧R's fresh one): a "no" settled while it was unreachable gets asked
    // again by the next spawn there.
    listen("ssh://state", (e) => {
      if (e.payload?.up) forgetHostKey(e.payload.key);
    });
    let listed = null;
    if (localPersists()) {
      try {
        listed = parseWindows(await invoke("pane_list")).map((w) => w.name);
      } catch {
        // Not listed, so nothing can be told from an orphan: this boot
        // sweeps nothing.
      }
    }
    let live;
    try {
      live = await liveShellKeys();
    } catch {
      // Without the other windows' panes nothing here can tell theirs from
      // orphans, so this boot collects nothing at all — it only learns which
      // of its own panes are still running.
      if (listed) bootLive = new Set(reconcileShells(persistedPaneKeys(), listed).attach);
      return;
    }
    const wanted = live.keys;
    // Prune snapshots even when nothing was listed — Tier 1 writes them
    // regardless, so the directory grows on every host.
    invoke("shell_snapshot_prune", { keep: wanted }).catch(() => {});
    // Layouts of windows nobody retired go now; their panes are not in
    // `wanted`, so their shells are swept below. That is also where ⌘Q with
    // a New Window window open lands, by design: quitting ends an extra
    // window's shells just as closing it would (only main's layout is
    // restored at launch, so nothing would ever re-attach them).
    if (inApp) dropStaleWindowStates(live.labels);
    if (!localPersists() || !listed) return;
    const { attach, orphans } = reconcileShells(wanted, listed);
    bootLive = new Set(attach);
    // Ids, never "everything", so this can only reach what we enumerated.
    if (orphans.length) invoke("pane_kill", { sessions: orphans }).catch(() => {});
  })();
  return readyPromise;
}

/// A closed window's shells end with it. main.rs has already hung up its
/// terminals; what outlives that is its panes (a hangup only detaches from
/// a holder), its snapshots and its layout blob. Exactly one open window does
/// the retiring (winState.js retirer); with none open, the next boot's sweep
/// collects the lot, since the blob is then stale and none of its panes are
/// wanted.
///
/// Only the closed window's own panes are killed — listed, not swept — so a
/// pane another window is minting at this very moment can't be mistaken for
/// an orphan. Remote hosts are covered where this window knows them; any
/// other host collects them at its next reconcile, like any orphan.
async function retireWindow(label) {
  if (!label || label === ownLabel) return;
  try {
    await shellsReady();
    const { keys, labels } = await liveShellKeys(label);
    if (retirer(labels) !== ownLabel) return;
    const wanted = new Set(keys);
    const [state] = windowStates([label]);
    const dead = persistedPaneKeys(state).filter((k) => !wanted.has(k));
    dropWindowState(label);
    invoke("shell_snapshot_prune", { keep: keys }).catch(() => {});
    if (!dead.length) return;
    if (localPersists()) {
      const names = new Set(parseWindowNames(await invoke("pane_list")));
      const sessions = dead.map((k) => sessionName(k)).filter((n) => names.has(n));
      if (sessions.length) invoke("pane_kill", { sessions }).catch(() => {});
    }
    if (!installId) return;
    for (const [key, conn] of hostConns) {
      if (!hostAvailable.get(key)) continue;
      const sessions = dead.map((k) => sessionName(k, installId));
      invoke("pane_kill_remote", { conn, sessions }).catch(() => {});
    }
  } catch {
    // Leaves them for the next boot's sweep.
  }
}

export const shellsReady = () => readyPromise ?? initShellPersistence();

/// Is this connection one we can persist shells on? Every SSH one is.
const persistable = (conn) => !!conn;

/// How long hostReady waits on each of its backend calls before settling
/// "unavailable, retry later". The backend bounds them itself (a dial is
/// CONNECT_TIMEOUT, 10 s, each exec 15 s, and the probe may install
/// conch-server), so this is the backstop for a call that never comes back at all:
/// `restoreTabs` awaits hostReady before a workspace's first terminal, and a
/// hung call there used to mean no terminal until restart. An object so a
/// test can shorten them.
export const hostTimeouts = { probeMs: 45_000, listMs: 30_000 };

/// `p`, or a rejection after `ms`.
function within(p, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the host after ${ms / 1000}s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/// Forget a host's settled "no", so the next spawn there probes again.
/// A pending probe is left to finish, and a settled "yes" stays: its panes
/// are attached already, and a second reconcile would only re-run the sweep.
/// Called when a connection to the host comes up (`ssh://state`), which also
/// covers ⌘⇧R's redial.
export function forgetHost(conn) {
  if (persistable(conn)) forgetHostKey(connKey(conn));
}

function forgetHostKey(key) {
  if (hostAvailable.get(key) === false) {
    hosts.delete(key);
    hostAvailable.delete(key);
  }
}

/// Probe and reconcile one SSH host, once it answers. Every pane on that
/// host awaits the same promise, so the sweep cannot run twice and race
/// itself — the same discipline `readyPromise` gives the local host.
///
/// Never throws and never rejects. A host conch-server can't be installed on
/// resolves "unavailable" for the run: its panes get a plain login shell with
/// Tier 1 catching the fall. A host that could not be ASKED — unreachable,
/// a connection lost mid-probe, a call that timed out — resolves
/// `{ available: false, retry: true, unreachable, error }` and is NOT
/// cached: the next caller probes again. Caching that answer (as this once did) turned a
/// launch with the Wi-Fi down into "no persistence on that host" until restart:
/// fresh shells for every pane, and live windows never re-attached.
export function hostReady(conn) {
  if (!persistable(conn)) return Promise.resolve({ available: false });
  const key = connKey(conn);
  if (!hosts.has(key)) {
    hostConns.set(key, conn);
    // Only the promise still in `hosts` may write: one that forgetHost
    // superseded must not settle the host behind a newer probe's back.
    const current = () => hosts.get(key) === pending;
    const settle = (available) => {
      if (current()) hostAvailable.set(key, available);
      return { available };
    };
    // `unreachable`: the probe itself got no answer, so the host can't take
    // a spawn either. A list that fails after a probe got through is more
    // likely a wedged host-side listing: a plain shell still works there.
    const retryLater = (e, unreachable) => {
      if (current()) hosts.delete(key);
      return { available: false, retry: true, unreachable, error: String(e?.message ?? e ?? "host unreachable") };
    };
    const pending = (async () => {
      // The local probe owns `installId`, and a remote name is unsafe
      // without one (rule 3), so the local side has to settle first.
      await shellsReady();
      if (!installId) return settle(false);
      let probe;
      try {
        // conch-server is what the host needs to hold panes (installed on
        // the way if it isn't). Rejects only when the host could not be
        // asked, or the install could not be done for now.
        probe = await within(invoke("holders_probe_remote", { conn }), hostTimeouts.probeMs);
      } catch (e) {
        return retryLater(e, true);
      }
      if (!probe?.available) return settle(false);
      let listed;
      try {
        listed = await within(invoke("pane_list_remote", { conn }), hostTimeouts.listMs);
      } catch (e) {
        // The probe just got through, so this is the link (or a host too
        // wedged to list): ask again next time, don't decide.
        return retryLater(e, false);
      }
      try {
        const windows = parseWindows(listed).map((w) => w.name);
        const wanted = (await liveShellKeys()).keys;
        const { attach, orphans } = reconcileShells(wanted, windows, installId);
        // One shared `bootLive` across hosts: pane keys are globally unique,
        // so a key can only ever belong to one host's window, and the set
        // is only ever asked "was this pane live when we found it".
        for (const k of attach) bootLive.add(k);
        if (orphans.length) {
          invoke("pane_kill_remote", { conn, sessions: orphans }).catch(() => {});
        }
      } catch {
        // A listing we cannot understand is a host we should not hand a
        // live shell to.
        return settle(false);
      }
      return settle(true);
    })();
    hosts.set(key, pending);
  }
  return hosts.get(key);
}

/// The host-side pane name a pane should attach to, or null to spawn a plain login
/// shell.
///
/// `conn` is the pane's anchor connection — null for a local anchor, an SSH
/// descriptor for a remote one. A remote pane gets a name only once
/// `hostReady(conn)` has resolved available, so callers must await that first;
/// unprobed, this answers null and the pane would spawn a fresh shell beside
/// its own still-running one.
export function sessionFor(paneKey, { conn = null } = {}) {
  if (!isPaneKey(paneKey)) return null;
  if (persistable(conn)) {
    return hostAvailable.get(connKey(conn)) && installId
      ? sessionName(paneKey, installId)
      : null;
  }
  if (!localPersists()) return null;
  return sessionName(paneKey);
}

/// Whether `conn`'s host holds this install's panes (its probe came back
/// available): what a remote project's host layout needs to name a new
/// pane's holder.
export function hostHolds(conn) {
  return persistable(conn) && !!hostAvailable.get(connKey(conn)) && !!installId;
}

/// The project a pane belongs to — the anchor's folder name, sanitised
/// (shellKeys.js). Paired with `sessionFor`: a spawn that has a pane name
/// needs its project, and both come from the same anchor. Null when the anchor has no usable path.
export function projectFor(anchor) {
  const name = projectSession(anchor?.path);
  return isProjectName(name) ? name : null;
}

/// Live shells per project on one host: this machine's for a null `conn`,
/// that SSH host's otherwise. Null when the host doesn't hold panes (a phone,
/// or a remote host not probed yet — this never probes, since the
/// start screen that asks must not wait on a sleeping machine). Never throws.
///
/// Counted over the same scoped names the sweep uses, so a remote host shared
/// with another install reports only this install's shells.
export async function shellCounts(conn = null) {
  try {
    if (persistable(conn)) {
      if (!hostAvailable.get(connKey(conn)) || !installId) return null;
      return countShells(parseWindows(await invoke("pane_list_remote", { conn }), installId));
    }
    if (!localPersists()) return null;
    return countShells(parseWindows(await invoke("pane_list")));
  } catch {
    return null;
  }
}

/// Every shell the Shell sessions panel (shellSessionsUi.js) lists, host by
/// host: `[{ conn, sessions }]`, this machine first (conn null). Local
/// rows are pane_sessions' (pid, last activity, attached clients included);
/// a remote host's come from the ordinary window list, so those three are
/// null, and only from hosts already probed — like shellCounts, this never
/// wakes a sleeping machine. Scoped like the sweep: a shared remote host
/// shows this install's shells only. A host that fails to answer is left
/// out rather than failing the rest.
export async function listSessions() {
  const out = [];
  if (localPersists()) {
    try {
      out.push({ conn: null, sessions: await invoke("pane_sessions") });
    } catch {
      // The panel says "nothing here" for this host.
    }
  }
  for (const [key, conn] of hostConns) {
    if (!hostAvailable.get(key) || !installId) continue;
    try {
      const rows = parseWindows(await invoke("pane_list_remote", { conn }), installId);
      out.push({
        conn,
        sessions: rows.filter((w) => w.paneKey).map((w) => ({
          window: w.id, session: w.name, project: w.project ?? "", dead: w.dead,
          pid: null, activity: null, clients: null, command: w.command, cwd: w.cwd,
        })),
      });
    } catch {
      // Down or unreachable: its shells are listed once it answers again.
    }
  }
  return out;
}

/// The panes the agents read (agentStore.js) looks at, host by host: this
/// machine's as listSessions has them, then each server in `conns` and every
/// host already probed, once each, with EVERY holder there — this install's
/// and every other device's, each marked (agentSessions.js agentPanes). A
/// phone has no shells of its own, so the agents it shows are all in panes
/// other devices started, on servers it may not have opened a terminal on.
/// listSessions stays scoped to this install: the Shell sessions panel ends
/// what it lists, and the sweep reconciles against the same scope. A host
/// that fails to answer is left out. Never throws.
export async function listAgentPanes(conns = []) {
  const out = [];
  if (localPersists()) {
    try {
      out.push({ conn: null, sessions: await invoke("pane_sessions") });
    } catch {
      // Nothing listed here this pass.
    }
  }
  const reach = new Map();
  for (const [key, conn] of hostConns) if (hostAvailable.get(key)) reach.set(key, conn);
  for (const conn of conns) if (persistable(conn) && !reach.has(connKey(conn))) reach.set(connKey(conn), conn);
  const listed = await Promise.all([...reach.values()].map(async (conn) => {
    try {
      const raw = await within(invoke("pane_list_remote", { conn }), hostTimeouts.listMs);
      return { conn, sessions: agentPanes(parseWindows(raw, installId), installId) };
    } catch {
      // Down, or no conch-server there: its agents are read once it answers.
      return null;
    }
  }));
  return [...out, ...listed.filter(Boolean)];
}

/// Stop shells by their host-side names (the panel's `session` field) on one
/// host. An attached tab sees its shell exit, so it shows "[process exited]"
/// rather than a lost link to reconnect. The pane's
/// snapshot is kept: a workspace that still lists the pane replays it above
/// a fresh shell, as for any shell that died while the app was away.
export async function stopSessions(sessions, conn = null) {
  if (!sessions.length) return;
  if (conn) await invoke("pane_kill_remote", { conn, sessions });
  else await invoke("pane_kill", { sessions });
}

/// Did this pane have a live shell when the app started? Decides whether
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

/// Snapshot writes still in flight, so a quit can wait them out
/// (snapshotsSettled) instead of exiting under them.
const pendingSnapshots = new Set();

/// Resolves once every snapshot write started so far has landed (or failed).
export function snapshotsSettled() {
  return Promise.all([...pendingSnapshots]);
}

/// Write a pane's scrollback tail. Fire-and-forget: a snapshot is a
/// convenience and must never make the caller wait or fail.
export function saveSnapshot(paneKey, tail, meta) {
  if (!isPaneKey(paneKey) || !tail?.length) return;
  try {
    const json = JSON.stringify(makeSnapshot(tail, meta));
    const p = invoke("shell_snapshot_save", { paneKey, json }).catch(() => {});
    pendingSnapshots.add(p);
    p.finally(() => pendingSnapshots.delete(p));
  } catch {
    // A buffer that will not serialize is a buffer we go without.
  }
}

/// Stop one pane's shell, wherever it lives. The single place that decides
/// local-vs-remote for a reap, so `dropShell` and `resetSession` cannot drift
/// apart on it — killing the LOCAL `hut_<paneKey>` for a pane whose shell is
/// a scoped name on some SSH host would leave the real one running forever and,
/// worse, could collide with a local pane that legitimately owns that name.
///
/// Returns a promise so `resetSession` can await it; `dropShell` doesn't.
function killSession(paneKey, conn, holder = null) {
  if (persistable(conn)) {
    if (!hostAvailable.get(connKey(conn)) || !installId) return Promise.resolve();
    // A pane of a host's layout may be another install's holder (#58):
    // closing it here ends that shell, as closing it there would.
    const name = holder && parseHolder(holder)?.key === paneKey ? holder : sessionName(paneKey, installId);
    return invoke("pane_kill_remote", {
      conn,
      sessions: [name],
    }).catch(() => {});
  }
  if (!localPersists() || conn) return Promise.resolve();
  return invoke("pane_kill", { sessions: [sessionName(paneKey)] }).catch(() => {});
}

/// Forget a pane for good: stop its shell and delete its snapshot. For a
/// pane the USER closed — not one merely evicted from the retain LRU, whose
/// whole point now is that it can be re-attached later.
export function dropShell(paneKey, conn = null, holder = null) {
  if (!isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  killSession(paneKey, conn, holder);
  // Snapshots are Tier 1 and always local — a remote pane's scrollback tail is
  // written on THIS machine, since it is our xterm that holds the buffer.
  // Kept: every open window's panes, not just ours (see liveShellKeys).
  liveShellKeys()
    .then(({ keys }) => invoke("shell_snapshot_prune", { keep: keys.filter((k) => k !== paneKey) }))
    .catch(() => {});
}

/// Stop a pane's shell but keep its snapshot — what ⌘R (restart) needs.
/// Re-attaching to a surviving shell is the opposite of a restart, so the
/// shell has to go first; the snapshot stays because restart() has always
/// replayed the old scrollback above the new shell.
export async function resetSession(paneKey, conn = null) {
  if (!isPaneKey(paneKey)) return;
  bootLive.delete(paneKey);
  await killSession(paneKey, conn);
}
