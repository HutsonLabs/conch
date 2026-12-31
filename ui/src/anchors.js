// Anchored-workspaces switcher. An anchor is a directory the user has pinned;
// selecting one re-roots the file tree, the editor and the terminal onto it.
// This module is the source of truth for the anchor list + which one is
// active, and it broadcasts changes so every panel can follow.
//
// State is persisted through the Rust anchors_load / anchors_apply commands.
// The backend owns anchors.json: mutations are sent as op batches (upsert /
// patch / remove / setActive), applied under one lock for every client (GUI
// webview + serve-web browsers), persisted atomically, and broadcast back as
// `anchors://changed` so all clients converge — no client ever writes a whole
// stale blob over another's changes. Anchors are 100% manual: the shell's cwd
// is never auto-anchored.
//
// It renders the titlebar's two menus from locations.js's models: the
// server menu (#server-menu: every location, the selected server's actions,
// + Connect a server…) and the project menu (#path-menu: the selected
// location's projects only, its + Open folder…, No project). titlebar.js owns
// opening and closing them.
import { hasLocalMachine, onMac } from "./platform.js";
import { THIS_MAC, isThisMac, thisMacConn } from "./thisMac.js";
import { invoke, listen } from "./tauri.js";
import { pickPath } from "./picker.js";
import { el, mkBtn } from "./dom.js";
import { openSshModal } from "./sshModal.js";
import { openServerPicker } from "./serverPicker.js";
import { serverMark, localMark, paintMark, reconnectServer } from "./serverUi.js";
import { remoteStatus, incidentSections, onIncidentsChange } from "./remoteUi.js";
import { connLabel, serverLabel, hostKey, LOCAL_HOST } from "./hostPaths.js";
import {
  selectedLocation, locationConn, serverMenuEntries, projectMenuModel, projectPickerModel, chooseLocation, activationOps, removal,
  siblingIds, stepOp, dropOp, applyMove,
} from "./locations.js";
import { asButton } from "./a11y.js";
import { toast, confirmDialog, promptDialog } from "./toast.js";
import { projectRemovePrompt, serverForgetPrompt } from "./shellSessions.js";
import { showMenu } from "./menu.js";
import { grantTrust } from "./claudeTrust.js";
import { kitWorktreeBadge } from "./kit.js";
import { adoptDoc, shouldAdopt, mergeAliases, resolveAlias, healActive, serverNamesOf } from "./anchorsSync.js";

// Anchor { id, path, lastSessionId, agentId, permMode, parentId?,
//          connection? { host, user?, port? } }       // SSH; absent ⇒ local folder
//
// `agentId` is the detached agent this workspace is bound to. It survives app
// restarts on purpose: the process it names is still running on its host, and
// the next launch re-attaches to it rather than starting over. See
// docs/detached-agents.md.
//
// `servers` is the saved remote servers ({ host, user?, port? }), logged into
// once and listed in the server menu whether or not a project on them is open
// (locations.js). `location` is the location selected there ("local" or a
// server's key), which only speaks for itself in No project — otherwise the
// active project's location is the selected one.
//
// Every switch stamps the project's `lastUsed` (ms), so choosing a location
// can land on the project used there last.
//
// `trustedForges` lists the Spaces forges the user said yes to opening
// repositories from (spacesLinkUi.js).
//
// `serverNames` is this device's names for its places: hostKey (connKey, or
// "local" for this machine) → name (anchors.rs nameServer). Apart from the
// servers because a server object is passed verbatim as a project's
// `connection`; per device because anchors.json is.
let state = { anchors: [], activeAnchorId: null, servers: [], location: null, trustedForges: [], serverNames: {} };
// Backend doc revision + store epoch last adopted. The rev drops
// stale/duplicate anchors://changed echoes (including the broadcast of our
// own mutations); the epoch spots a restarted backend — whose revs start over
// while this page lives on across a WS reconnect — so fresh low-rev docs
// aren't mistaken for stale ones.
let rev = 0;
let epoch = null;
// Ids this client minted that the backend collapsed onto an already-existing
// anchor for the same path + connection (another client registered it first).
// Anything that stored the minted id before the response arrived — transient
// maps here, panels holding their own copies — resolves through this map.
const aliases = new Map();
const resolveId = (id) => resolveAlias(aliases, id);
const changeListeners = [];
const locationListeners = [];
// Transient per-anchor git readout: id -> { branch, dirty }.
const gitInfo = new Map();
const container = () => document.getElementById("path-menu");
const serverMenu = () => document.getElementById("server-menu");
const chipFor = (id) => container()?.querySelector(`.anchor-chip[data-id="${id}"]`);

/// The one place the anchor shape is built (see the field list above).
/// `connection` (SSH descriptor) is passed through verbatim and persists with
/// the rest of the blob; absent ⇒ a local workspace.
///
/// `permMode` stays null until a session actually runs (or a caller passes
/// one): it records the permission mode this workspace last used, persisted
/// with the rest of the anchor. "Never ran one" and "ran one in the default
/// mode" are different facts, which is why it is null rather than "default".
function makeAnchor(path, { permMode = null, parentId = null, connection = null } = {}) {
  return {
    id: genId(),
    path,
    lastSessionId: null,
    agentId: null,
    permMode,
    parentId,
    connection,
  };
}

/// Every anchor, in render order. Read-only view for the surfaces that need
/// to resolve a path or a host to a workspace (the new-agent dialog).
export function allAnchors() {
  return state.anchors.slice();
}

/// The saved servers and every project, for the phone layout's lists
/// (mobileUi.js), which draw from the same state the titlebar menus do.
/// Copies: callers can't reach into the module's state through them.
export function anchorsSnapshot() {
  return {
    anchors: state.anchors.slice(),
    servers: state.servers.slice(),
    activeAnchorId: state.activeAnchorId,
    serverNames: { ...state.serverNames },
  };
}

/// The name this device gave a place (`conn` null: this machine), or "".
export function serverName(conn) {
  return state.serverNames[hostKey(conn ?? null)] ?? "";
}

/// What a place is called here: its name, else a server's host, else this
/// machine's label (hostPaths.js serverLabel). Every message that names a
/// server to a person reads it from this; an address stays connLabel.
export function placeLabel(conn) {
  return serverLabel(conn ?? null, state.serverNames, localLabel());
}

/// How a list of places tags one: its name, else its address (connLabel),
/// else this machine's label — for the lists (sessions) where an
/// unnamed server has always read as user@host:port.
export function placeTag(conn) {
  return serverName(conn) || (conn ? connLabel(conn) : localLabel());
}

/// Name a place on this device (`conn` null: this machine); an empty name
/// clears it. Local, so it works with every server unreachable.
export function nameServer(conn, name) {
  const key = hostKey(conn ?? null);
  const clean = String(name ?? "").trim();
  const names = { ...state.serverNames };
  if (clean) names[key] = clean;
  else delete names[key];
  if (names[key] === state.serverNames[key]) return Promise.resolve();
  state.serverNames = names;
  render();
  return apply([{ op: "nameServer", server: conn ?? LOCAL_HOST, name: clean }]);
}

/// The server menu's Rename…: ask for the place's name (empty: its own
/// again).
export async function renameServer(conn) {
  const fallback = conn ? conn.host : localLabel();
  const name = await promptDialog({
    title: `Rename ${placeLabel(conn)}`,
    body: conn
      ? `What this device calls ${connLabel(conn)}. Leave it empty for ${fallback}.`
      : `What this device calls itself in the server menu. Leave it empty for ${fallback}.`,
    value: serverName(conn),
    placeholder: fallback,
    confirmLabel: "Rename",
  });
  if (name != null) await nameServer(conn, name);
}

/// A project's last git readout ({ branch, dirty }), or null before one.
export function gitReadout(id) {
  return gitInfo.get(resolveId(id)) ?? null;
}

export function activeAnchor() {
  return state.anchors.find((a) => a.id === state.activeAnchorId) ?? null;
}

/// The active anchor's SSH connection descriptor, or null for a local anchor.
/// Passed as `conn` to every backend command that touches files or processes.
export function activeConn() {
  return activeAnchor()?.connection ?? null;
}

/// How a connection reads to a human (hostPaths.js, where the pure modules can
/// reach it too).
export { connLabel } from "./hostPaths.js";

/// No machine to stand on but the servers: the touch app, unless it runs on a
/// Mac, which it stands on through This Mac.
const remoteOnly = !hasLocalMachine && !onMac;

/// The state as locations.js wants it: with This Mac as home in the iPad app
/// on a Mac.
const placed = () => (onMac ? { ...state, home: thisMacConn(), homeReady: macReady } : state);
let macReady = false;

/// This Mac is set up, or not (main.js, from the backend's word at boot and
/// the setup sheet's).
export function setThisMacReady(ready) {
  macReady = ready;
  render();
}

/// The ⌘P project picker's rows for `query` (locations.js projectPickerModel).
export function projectPickerRows(query) {
  return projectPickerModel(placed(), query, { localLabel: localLabel(), remoteOnly });
}

/// The location selected in the server menu (locations.js): its key, and the
/// server's descriptor (null for this machine).
export function selectedPlace() {
  const key = selectedLocation(placed());
  return { key, conn: locationConn(placed(), key) };
}

/// The backend's connection-pool key for a descriptor. Must stay byte-identical
/// to SshConn::key() in ssh.rs — it's how an `ssh://state` event is matched to
/// the workspace it's about, and unlike connLabel it spells out the defaults
/// rather than omitting them.
export function connKey(c) {
  return `${c.user ?? ""}@${c.host}:${c.port ?? 0}`;
}

export function activePath() {
  return activeAnchor()?.path ?? null;
}

/// Subscribe to active-anchor changes. Called immediately-ish via the initial
/// load's emit, then on every switch / add / remove.
export function onAnchorChange(fn) {
  changeListeners.push(fn);
}

/// Subscribe to the menus being redrawn — which is when the selected location
/// may have moved without the active anchor doing so (No project on one
/// location, then No project on another).
export function onLocationChange(fn) {
  locationListeners.push(fn);
}

// --- Git branch/dirty readout + Claude worktree following (Phase 5) ---

// One-shot chip readout for a background anchor. Deliberately still the
// legacy git_status command: a non-active anchor must not spawn a status
// watcher of its own (N anchors would mean N pollers), and when the repo
// happens to be watched anyway the backend serves this from the snapshot
// cache for free. The active anchor's chip stays fresh without this — the
// git://status listener in initAnchors folds every event in.
async function refreshGit(anchor) {
  if (!anchor?.path) return;
  try {
    // Remote git runs the same subcommand over ssh; conn null ⇒ local.
    const g = await invoke("git_status", { path: anchor.path, conn: anchor.connection ?? null });
    gitInfo.set(anchor.id, g);
    const chip = chipFor(anchor.id);
    if (chip) paintGit(chip, anchor.id);
    window.dispatchEvent(new Event("anchors-git"));
  } catch {
    // not a repo / git unavailable
  }
}

function paintGit(chip, id) {
  const el = chip.querySelector(".abranch");
  if (!el) return;
  const g = gitInfo.get(id);
  el.textContent = g?.branch ? g.branch + (g.dirty ? " ●" : "") : "";
}

/// A worktree chip's kit row (kit.js kitWorktreeBadge: where it lands, how
/// far behind, edited or conflicted), while kit has read its repo.
function paintKit(chip, a) {
  const span = chip.querySelector(".akit");
  if (!span) return;
  const b = a.parentId && !a.connection ? kitWorktreeBadge(a.path) : null;
  span.hidden = !b?.text;
  span.textContent = b?.text ?? "";
  span.title = b?.title ?? "";
  span.classList.toggle("warn", !!b?.warn);
}

// Surface each worktree Claude created under a repo as a nested child anchor,
// and prune child anchors whose worktree dir is gone (purged out of band —
// possibly while the app wasn't running). Pruning is scoped to paths under the
// repo's worktree roots (`.worktrees/`, `.claude/worktrees/`), so nothing the
// user anchored by hand is ever touched.
function reconcileWorktrees(anchorId, worktreeList) {
  anchorId = resolveId(anchorId);
  const parent = state.anchors.find((a) => a.id === anchorId);
  if (!parent) return;
  const ops = [];
  const live = new Set((worktreeList || []).map((wt) => wt.path));
  const base = parent.path.replace(/\/+$/, "");
  const wtRoots = [base + "/.worktrees/", base + "/.claude/worktrees/"];
  const stale = state.anchors.filter(
    (a) => a.parentId === anchorId && wtRoots.some((r) => a.path.startsWith(r)) && !live.has(a.path)
  );
  if (stale.length) {
    state.anchors = state.anchors.filter((a) => !stale.includes(a));
    ops.push({ op: "remove", ids: stale.map((s) => s.id) });
    for (const s of stale) dropAnchorState(s.id);
    if (stale.some((s) => s.id === state.activeAnchorId)) {
      state.activeAnchorId = anchorId;
      ops.push({ op: "setActive", id: anchorId });
      emitChange();
    }
  }
  for (const wt of worktreeList || []) {
    if (state.anchors.some((a) => a.path === wt.path)) continue;
    const anchor = makeAnchor(wt.path, {
      permMode: parent.permMode ?? null,
      parentId: anchorId,
    });
    state.anchors.push(anchor);
    ops.push({ op: "upsert", anchor });
  }
  if (ops.length) {
    render();
    apply(ops);
    for (const child of state.anchors.filter((a) => a.parentId === anchorId)) {
      refreshGit(child);
    }
  }
}

// Only top-level repos are watched; children are the worktrees themselves.
async function registerWorktreeWatch(anchor) {
  if (!anchor?.path || anchor.parentId) return;
  if (anchor.connection) return; // remote worktrees are a later phase
  try {
    const existing = await invoke("list_worktrees", { repoPath: anchor.path });
    reconcileWorktrees(anchor.id, existing);
    await invoke("watch_worktrees", { anchorId: anchor.id, repoPath: anchor.path });
  } catch {
    // not a repo / watch unavailable
  }
}

// Resolves once every listener from the most recent emitChange has finished.
// Most callers rightly don't care — the switch is fire-and-forget and each
// panel settles on its own — but a caller that wants to act *on* the new
// workspace has to let it finish first: the editor's listener clears the pane
// and restores that workspace's remembered tabs, so opening a file into the
// switch is a race the restore wins (openWith.js).
let settled = Promise.resolve();

function emitChange() {
  const a = activeAnchor();
  const running = [];
  for (const fn of changeListeners) {
    try {
      running.push(fn(a));
    } catch (e) {
      console.error("anchor listener failed", e);
    }
  }
  settled = Promise.allSettled(running);
}

/// Await the last workspace switch's listeners (see `settled`).
export function anchorsSettled() {
  return settled;
}

/// Send a mutation batch to the backend, which owns anchors.json. It applies
/// the ops under one lock (serialized with every other client), persists
/// atomically, broadcasts anchors://changed, and returns the authoritative
/// doc — which may already carry another client's concurrent changes, so we
/// always adopt it.
async function apply(ops) {
  if (!ops.length) return;
  try {
    takeDoc(await invoke("anchors_apply", { ops }));
  } catch (e) {
    console.error("anchors_apply failed", e);
    toast(`project change was not saved: ${e}`, "err");
  }
}

/// Adopt an authoritative doc (invoke response or anchors://changed
/// broadcast). Rev-guarded, so stale echoes — including the broadcast of our
/// own mutation — are dropped. The local active anchor survives as long as it
/// exists (another client switching must not yank this window along).
function takeDoc(doc) {
  registerAliases(doc?.aliases);
  if (!shouldAdopt({ rev, epoch }, doc)) return;
  rev = doc.rev;
  epoch = doc.epoch ?? epoch;
  const res = adoptDoc(state, doc);
  state = res.state;
  render();
  if (res.activeChanged) emitChange();
}

/// The backend collapsed ids we minted onto surviving anchors. Remap every
/// local reference keyed by a dead id (transient maps, the active pointer)
/// and broadcast `anchor-aliased` so modules holding their own copies can
/// follow; from here on resolveId()
/// covers any straggler passed back into this module's API.
function registerAliases(incoming) {
  if (!incoming || typeof incoming !== "object") return;
  mergeAliases(aliases, incoming);
  for (const from of Object.keys(incoming)) {
    const to = resolveId(from);
    if (to === from) continue;
    for (const m of [gitInfo]) {
      if (m.has(from) && !m.has(to)) m.set(to, m.get(from));
      m.delete(from);
    }
    if (state.activeAnchorId === from) state.activeAnchorId = to;
    window.dispatchEvent(new CustomEvent("anchor-aliased", { detail: { from, to } }));
  }
}

function genId() {
  return "a_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function baseName(path) {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

// --- Mutations ---

// Exported for the tree's empty state ("Open a folder" runs this same flow).
export async function addFolder() {
  const dialog = window.__TAURI__?.dialog;
  let picked;
  if (dialog) {
    try {
      picked = await pickPath({
        directory: true,
        multiple: false,
        title: "Open a folder as a project",
      });
    } catch (e) {
      console.error("folder picker failed", e);
      return;
    }
  } else {
    // Browser mode: the folder lives on the server, so a native picker over
    // this machine's disk would be the wrong filesystem anyway. A typed path
    // is the honest equivalent — but unlike the picker it can hold '~', a
    // relative path, or a typo, so resolve it on the backend (whose user's
    // home dir is the authority) before any anchor exists. Mirrors how
    // sshModal resolves '~' via ssh_realpath before creating an SSH anchor.
    picked = window.prompt("Folder path", "~")?.trim();
    if (!picked) return; // cancelled
    try {
      picked = await invoke("resolve_local_dir", { path: picked });
    } catch (e) {
      console.error("resolve_local_dir rejected", picked, e);
      toast(`Cannot open "${picked}" as a project: ${e}`, "err");
      return;
    }
  }
  if (!picked || typeof picked !== "string") return; // cancelled
  await anchorFolder(picked);
}

/// Anchor an already-resolved local folder and make it active, returning its
/// anchor id. Reuses the existing anchor for that path rather than stacking a
/// duplicate — matched on path *and* locality, since a remote anchor can
/// legitimately carry the same path on another host.
///
/// Split out of addFolder because openWith.js needs the same tail without the
/// picker: a file opened from Finder anchors its repo before it opens.
export async function anchorFolder(path) {
  const existing = state.anchors.find((a) => a.path === path && !a.connection);
  if (existing) {
    setActiveAnchor(existing.id); // no-op if it's already active
    return existing.id;
  }
  const anchor = makeAnchor(path);
  state.anchors.push(anchor);
  const ops = activate(anchor.id);
  render();
  emitChange();
  await apply([{ op: "upsert", anchor }, ...ops]);
  // The new anchor is active, so the status service is already watching it
  // (emitChange above) — its snapshot event paints the chip.
  registerWorktreeWatch(anchor);
  return anchor.id;
}

/// Connect a new remote server. The modal owns the whole connect flow —
/// gathering the fields, preflighting the connection, and walking the user
/// through any key/host-key problem until it actually succeeds — so it only
/// resolves once we're authenticated, and the server is saved from then on.
/// Once the modal has walked the server's connect to the end, the folder
/// picker opens on it; a connect that failed leaves the modal's account of
/// why as the last word instead.
export async function connectServer() {
  let closed;
  const whenClosed = new Promise((r) => (closed = r));
  const result = await openSshModal({ onClose: () => closed() });
  if (!result) return; // cancelled
  const { path: home, name, ...conn } = result;
  saveServer(conn);
  if (name) nameServer(conn, name);
  await whenClosed;
  if (remoteStatus.get(conn)?.state === "disconnected") return;
  await openFolderOnServer(conn, home);
}

/// File ▸ Open Project… (⌥⌘O): the project menu's "+ Open folder…" — the
/// folder picker for the selected location, the OS picker on this machine.
export function openProject() {
  const { conn } = projectMenuModel(placed(), { localLabel: localLabel() }).open;
  return conn ? openFolderOnServer(conn) : addFolder();
}

/// Remember a server (the backend keys it). One already saved keeps what it
/// has and takes any field `conn` adds, as upsertServer does. Exported for
/// the phone's server sheet, which saves a server before any project is open
/// on it.
export function saveServer(conn) {
  const at = state.servers.findIndex((s) => connKey(s) === connKey(conn));
  state.servers =
    at < 0 ? [...state.servers, conn] : state.servers.map((s, i) => (i === at ? { ...s, ...conn } : s));
  render();
  return apply([{ op: "upsertServer", server: conn }]);
}

/// Has the user said yes to opening repositories from this Spaces forge?
export function isTrustedForge(forge) {
  return (state.trustedForges ?? []).includes(forge);
}

/// Remember that they did, with the servers.
export function trustForge(forge) {
  if (!isTrustedForge(forge)) state.trustedForges = [...(state.trustedForges ?? []), forge];
  return apply([{ op: "trustForge", forge }]);
}

/// Pick a folder on a server already logged into, and open it as a project.
/// No host to type: that was the connect dialog's job, once.
export async function openFolderOnServer(conn, home = null) {
  if (isThisMac(conn) && !(await import("./thisMacSheet.js").then((m) => m.ensureThisMac()))) return;
  const open = state.anchors
    .filter((a) => a.connection && connKey(a.connection) === connKey(conn) && !a.parentId)
    .map((a) => a.path);
  const path = await openServerPicker(conn, { home, open, onConnection: checkServerConnection });
  if (path) await anchorRemote(conn, path);
}

/// Anchor a resolved folder on a server and make it active, reusing the
/// project already open there rather than stacking a duplicate.
export async function anchorRemote(connection, path) {
  const existing = state.anchors.find(
    (a) => a.path === path && a.connection && connKey(a.connection) === connKey(connection));
  if (existing) {
    setActiveAnchor(existing.id);
    return existing.id;
  }
  const anchor = makeAnchor(path, { connection });
  state.anchors.push(anchor);
  const ops = activate(anchor.id);
  render();
  emitChange();
  // The server rides along: one saved before servers were, gets saved the
  // first time a project is opened on it.
  await apply([{ op: "upsert", anchor }, ...ops, { op: "upsertServer", server: connection }]);
  // Active ⇒ watched ⇒ the snapshot event paints the chip; no refetch here.
  return anchor.id;
}

/// File several projects under a server in one save, none of them made
/// active: what Add server found there (mobileServerSheet.js; add-server D,
/// "They're already in Projects too"). A path already a project on that
/// server keeps its anchor and isn't saved again; the server is saved with
/// them, as anchorRemote saves it. Resolves to each path's anchor id, in
/// order (one per distinct path).
export async function addRemoteProjects(connection, paths) {
  const key = connKey(connection);
  const ids = [];
  const added = [];
  for (const path of new Set(paths ?? [])) {
    if (!path) continue;
    const existing = state.anchors.find((a) => a.path === path && a.connection && connKey(a.connection) === key);
    if (existing) {
      ids.push(existing.id);
      continue;
    }
    const anchor = makeAnchor(path, { connection });
    state.anchors.push(anchor);
    added.push(anchor);
    ids.push(anchor.id);
  }
  if (!added.length) return ids;
  render();
  await apply([...added.map((anchor) => ({ op: "upsert", anchor })), { op: "upsertServer", server: connection }]);
  return ids;
}

/// The connect dialog over a server already saved, to diagnose a connection
/// that has stopped working.
function checkServerConnection(conn) {
  if (isThisMac(conn)) return void import("./thisMacSheet.js").then((m) => m.openThisMacSheet());
  const project = state.anchors.find((a) => a.connection && connKey(a.connection) === connKey(conn));
  openSshModal({ anchor: project ?? { connection: conn, path: "~" } });
}

/// Choose a location in the server menu (locations.js chooseLocation): the
/// one already selected stays put; another lands on the project used there
/// last; one with no projects yet is stood on in No project, and its folder
/// picker opens — cancelling it leaves the project menu's empty state.
function pickLocation(key) {
  const choice = chooseLocation(placed(), key);
  if (choice.kind === "switch") setActiveAnchor(choice.id);
  if (choice.kind !== "pick") return;
  const wasActive = state.activeAnchorId;
  state.activeAnchorId = null;
  state.location = choice.key;
  render();
  if (wasActive != null) emitChange();
  apply([{ op: "setActive", id: null }, { op: "setLocation", location: choice.key }]);
  if (choice.conn) openFolderOnServer(choice.conn);
  else addFolder();
}

/// The server menu's actions, by the `action` locations.js names them with.
const SERVER_ACTIONS = {
  openFolder: (conn) => openFolderOnServer(conn),
  reconnect: (conn) => reconnectServer(conn),
  connection: (conn) => checkServerConnection(conn),
  rename: (conn) => renameServer(conn),
  forget: (conn) => forgetServer(conn),
  connect: () => addServer(),
};

/// Connect to a server not saved yet. The touch app adds one through the
/// phone's sheet (key and all).
export function addServer() {
  return hasLocalMachine ? connectServer() : import("./mobileServerSheet.js").then((m) => m.openServerSheet());
}

/// Point a saved server at a new address (the phone's Edit server): the
/// server is saved under its new descriptor and every project on it follows,
/// in one batch. The projects keep their ids, so their tabs, layouts and
/// remembered files come along.
export async function replaceServer(from, to) {
  if (connKey(from) === connKey(to)) return;
  const ops = [];
  // Its name moves with it (removeServer drops the old key's).
  const name = serverName(from);
  if (name) {
    const names = { ...state.serverNames, [connKey(to)]: name };
    delete names[connKey(from)];
    state.serverNames = names;
  }
  for (const a of state.anchors) {
    if (!a.connection || connKey(a.connection) !== connKey(from)) continue;
    a.connection = { ...to };
    ops.push({ op: "patch", id: a.id, patch: { connection: a.connection } });
  }
  state.servers = [...state.servers.filter((s) => connKey(s) !== connKey(from)), to];
  render();
  await apply([
    { op: "removeServer", server: from },
    { op: "upsertServer", server: to },
    ...(name ? [{ op: "nameServer", server: to, name }] : []),
    ...ops,
  ]);
}

/// Take a server out of term.hut: the saved server and every project on it
/// leave the switcher, and those projects' shells are stopped (removeAnchors →
/// anchor-removed). Its files are not touched.
export async function forgetServer(conn) {
  const ids = state.anchors
    .filter((a) => a.connection && connKey(a.connection) === connKey(conn))
    .map((a) => a.id);
  const n = ids.filter((id) => !state.anchors.find((a) => a.id === id)?.parentId).length;
  const ok = await confirmDialog(serverForgetPrompt(placeLabel(conn), n));
  if (!ok) return;
  state.servers = state.servers.filter((s) => connKey(s) !== connKey(conn));
  state.serverNames = Object.fromEntries(Object.entries(state.serverNames).filter(([k]) => k !== connKey(conn)));
  await removeAnchors(ids, [{ op: "removeServer", server: conn }]);
}

/// Patch an anchor in place (e.g. lastSessionId, permMode) and persist. Does
/// not emit a change / re-render — the label and identity are unaffected.
export function updateAnchor(id, patch) {
  // A minted id the backend collapsed away resolves to its survivor here, so
  // late patches (agentId bindings especially) land instead of vanishing. No
  // path-based fallback beyond this: the alias map is fed by the very
  // response/broadcast that removed the dead id, and a dead id carries no
  // path left to re-resolve by.
  id = resolveId(id);
  const a = state.anchors.find((x) => x.id === id);
  if (!a) return;
  Object.assign(a, patch);
  apply([{ op: "patch", id, patch }]);
}

/// Make `id` the active anchor (null: No project) in local state, stamping
/// its lastUsed and recording its location; returns the ops that persist the
/// same (locations.js activationOps). Computed before the switch: No project
/// keeps the location it was chosen in.
function activate(id) {
  const ops = activationOps(placed(), id, Date.now());
  for (const op of ops) {
    if (op.op === "setActive") state.activeAnchorId = op.id;
    if (op.op === "setLocation") state.location = op.location;
    if (op.op === "patch") Object.assign(state.anchors.find((a) => a.id === op.id), op.patch);
  }
  return ops;
}

/// Switch the active anchor (chip click).
export function setActiveAnchor(id) {
  id = resolveId(id);
  if (state.activeAnchorId === id) return;
  const ops = activate(id);
  render();
  emitChange();
  apply(ops);
  // No git refetch: emitChange pointed the status service at this root
  // (tree.js), and the watch answers with an immediate snapshot event.
}

/// Per-anchor teardown once it's out of `state.anchors`: transient maps,
/// watcher, and the anchor-removed broadcast (terminals.js cleanup).
function dropAnchorState(id) {
  gitInfo.delete(id);
  invoke("unwatch_worktrees", { anchorId: id }).catch(() => {});
  window.dispatchEvent(new CustomEvent("anchor-removed", { detail: id }));
}

/// The chip's × and the phone's "Remove project…": ask first, because removing
/// a project ends its shells and whatever runs in them (shellSessions.js
/// projectRemovePrompt), then remove.
export async function confirmRemoveAnchor(id) {
  const a = state.anchors.find((x) => x.id === id);
  if (!a) return false;
  if (!(await confirmDialog(projectRemovePrompt(baseName(a.path))))) return false;
  await removeAnchor(id);
  return true;
}

export async function removeAnchor(id) {
  // Drop the anchor and any children nested under it (Claude worktrees).
  await removeAnchors(
    state.anchors.filter((a) => a.id === id || a.parentId === id).map((a) => a.id));
}

/// Drop anchors by id, plus any ops that belong in the same batch. Losing
/// the project you stood in keeps you at its location (locations.js removal).
async function removeAnchors(ids, extraOps = []) {
  const { ops, home: _home, homeReady: _ready, ...next } = removal(placed(), ids, Date.now());
  state = next;
  render();
  emitChange(); // switches away first, so the current view is already the survivor
  for (const rid of ids) dropAnchorState(rid);
  await apply([...ops, ...extraOps]);
}

/// Reorder the project menu (locations.js stepOp / dropOp): applied here
/// first so the menu redraws under the gesture, then persisted. Focus follows
/// the moved chip, so ⌥↑ ⌥↓ can keep going.
function moveProject(op) {
  if (!op) return;
  const refocus = document.activeElement === chipFor(op.id);
  state = { ...state, anchors: applyMove(state.anchors, op) };
  render();
  if (refocus) chipFor(op.id)?.focus();
  apply([op]);
}

/// Drag a chip onto a sibling to move it there: the upper half of the chip
/// under the pointer drops it before that one, the lower half after. Pointer
/// events, not HTML5 DnD, the same as the file tree's drags (dnd.js): Tauri's
/// native drag-drop handling owns that channel. Escape cancels.
function startChipDrag(e, chip, id) {
  if (e.button !== 0 || e.target.closest("button")) return;
  const startY = e.clientY;
  const sibs = new Set(siblingIds(state.anchors, id));
  let dragging = false;
  let drop = null; // { targetId, below }
  let marked = null;

  const mark = (el, below) => {
    if (marked && marked !== el) marked.classList.remove("drop-before", "drop-after");
    marked = el;
    el?.classList.toggle("drop-before", !below);
    el?.classList.toggle("drop-after", !!below);
  };
  const teardown = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("keydown", onKey, true);
    if (!dragging) return;
    mark(null);
    chip.classList.remove("dragging");
    // The click this pointerup is about to produce would switch to the
    // dragged project (and close the menu). Eat exactly that one.
    const eat = (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener("click", eat, true);
    setTimeout(() => window.removeEventListener("click", eat, true), 0);
  };
  const onMove = (ev) => {
    if (!dragging) {
      if (Math.abs(ev.clientY - startY) < 4) return;
      dragging = true;
      chip.setPointerCapture?.(e.pointerId);
      chip.classList.add("dragging");
    }
    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest?.("#path-menu .anchor-chip[data-id]");
    if (!over || !sibs.has(over.dataset.id) || over === chip) {
      drop = null;
      mark(null);
      return;
    }
    const r = over.getBoundingClientRect();
    const below = ev.clientY > r.top + r.height / 2;
    drop = { targetId: over.dataset.id, below };
    mark(over, below);
  };
  const onUp = () => {
    const d = dragging ? drop : null;
    teardown();
    if (d) moveProject(dropOp(state.anchors, id, d.targetId, d.below));
  };
  const onKey = (ev) => {
    if (ev.key !== "Escape" || !dragging) return;
    ev.stopPropagation();
    drop = null;
    teardown();
  };
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("keydown", onKey, true);
}

// --- Rendering ---

function renderChip(a, depth) {
  const chip = el("div", "anchor-chip" + (a.id === state.activeAnchorId ? " active" : ""));
  chip.style.paddingLeft = 8 + depth * 14 + "px";
  chip.dataset.id = a.id;

  const name = el("span", "aname", baseName(a.path));
  name.title = a.connection ? `${connLabel(a.connection)}:${a.path}` : a.path;
  chip.appendChild(name);

  chip.appendChild(el("span", "abranch"));
  if (a.parentId) chip.appendChild(el("span", "akit"));

  // Re-apply the git readout (it survives a re-render mid-task).
  paintGit(chip, a.id);
  paintKit(chip, a);

  const del = mkBtn("×", "anchor-del", (e) => {
    e.stopPropagation();
    confirmRemoveAnchor(a.id);
  });
  del.title = "Remove project…";
  chip.appendChild(del);

  chip.addEventListener("click", () => setActiveAnchor(a.id));
  chip.addEventListener("pointerdown", (e) => startChipDrag(e, chip, a.id));
  // ⌥↑ / ⌥↓ on a focused chip: the menu's Move up / Move down.
  chip.addEventListener("keydown", (e) => {
    const delta = e.altKey && { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!delta) return;
    e.preventDefault();
    e.stopPropagation();
    moveProject(stepOp(state.anchors, a.id, delta));
  });
  // The chip's context menu: the way into the context card, and the manual
  // Claude trust (claudeTrust.js) — the only offer outside a background
  // agent's launch, and the way back from a "not now" there.
  chip.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const up = stepOp(state.anchors, a.id, -1);
    const down = stepOp(state.anchors, a.id, 1);
    showMenu(e.clientX, e.clientY, [
      // "What does the agent in this workspace actually read?" — memory, the
      // CLAUDE.md chain, skills, hooks, MCP. The card reads the ACTIVE anchor,
      // so activating first is part of the gesture, not a side effect of it.
      {
        label: "What this agent knows…",
        run: () => {
          setActiveAnchor(a.id);
          import("./agentContextCard.js").then((m) => m.toggleAgentContextCard());
        },
      },
      // Only for an SSH workspace: the SSH modal reopened over an anchor that
      // already exists, to diagnose a connection that has stopped working. A
      // local folder has nothing to connect to at all.
      ...(a.connection
        ? [{ label: "Connection…", run: () => openSshModal({ anchor: a }) }]
        : []),
      // Closing tabs only hides a project's shells (their holders keep them); this
      // ends them, after a confirm (shellSessionsUi.js stopProjectShells).
      // An event, not an import: that module imports this one.
      {
        label: "Stop this project's shells…",
        run: () => window.dispatchEvent(new CustomEvent("sessions-stop-project", { detail: { anchorId: a.id } })),
      },
      // Sorting the menu (drag a chip, or ⌥↑ ⌥↓ on a focused one, does the
      // same). Dimmed at either end rather than hidden, so the pair stays put.
      { label: "Move up", disabled: !up, keepsDropdown: true, run: () => moveProject(up) },
      { label: "Move down", disabled: !down, keepsDropdown: true, run: () => moveProject(down) },
      {
        label: "Trust folder for Claude",
        run: async () => {
          if (await grantTrust(a.path, a.connection ?? null)) {
            toast(`${baseName(a.path)} is now trusted for Claude`, "ok");
          }
        },
      },
    ]);
  });
  // Switching workspace is the app's most consequential control; it was
  // mouse-only. aria-current marks which one you are in.
  asButton(chip, { label: `Switch to project ${a.path}` });
  if (a.id === state.activeAnchorId) chip.setAttribute("aria-current", "true");
  return chip;
}

function render() {
  renderProjectMenu();
  renderServerMenu();
  for (const fn of locationListeners) fn();
}

/// The project menu: the selected location's projects (worktrees under their
/// parent), or the words for having none there; its + Open folder…; then No
/// project, apart from them.
function renderProjectMenu() {
  const root = container();
  if (!root) return;
  root.textContent = "";
  const model = projectMenuModel(placed(), { localLabel: localLabel() });
  for (const { anchor, depth } of model.items) root.appendChild(renderChip(anchor, depth));
  if (model.empty) root.appendChild(el("div", "title-menu-empty", model.empty));
  const { conn } = model.open;
  // The touch app has no local folders and no local terminal for "No
  // project" to leave you in: a server's own "Open folder on …" only.
  if (conn || hasLocalMachine) {
    root.appendChild(mkBtn(model.open.label, "anchor-add", () => (conn ? openFolderOnServer(conn) : addFolder())));
  }
  if (remoteOnly) return;
  root.appendChild(el("div", "anchor-sep"));
  root.appendChild(renderNoProject());
}

/// The server menu (role=menu): what is wrong with a server, when something
/// is (remoteUi.js incidentSections: the headline, the detail, what was
/// tried, the remedies), then a radio row per location — this machine, then
/// each server with its status badge — the selected server's actions, and
/// + Connect a server…. titlebar.js opens it and drives its keyboard.
function renderServerMenu() {
  const root = serverMenu();
  if (!root) return;
  root.textContent = "";
  const incidents = incidentSections(selectedPlace().key);
  if (incidents.length) {
    root.append(...incidents);
    const sep = el("div", "anchor-sep");
    sep.setAttribute("role", "separator");
    root.appendChild(sep);
  }
  for (const e of serverMenuEntries(placed(), { localLabel: localLabel(), remoteOnly })) {
    if (e === "-") {
      const sep = el("div", "anchor-sep");
      sep.setAttribute("role", "separator");
      root.appendChild(sep);
    } else if (e.kind === "location") {
      root.appendChild(e.conn && !e.home ? serverItem(e) : locationRow(e));
    } else {
      const item = mkBtn(e.label, "srv-action" + (e.danger ? " danger" : ""), () =>
        SERVER_ACTIONS[e.action](e.conn));
      item.setAttribute("role", "menuitem");
      item.tabIndex = -1;
      root.appendChild(item);
    }
  }
}

/// One location in the server menu: its glyph (this machine's laptop, or a
/// server's with the status badge), name and user@host:port, checked when it
/// is the selected one.
function locationRow(e) {
  const row = mkBtn("", "loc-row", () => pickLocation(e.key));
  row.dataset.location = e.key;
  row.setAttribute("role", "menuitemradio");
  row.setAttribute("aria-checked", String(e.selected));
  row.tabIndex = -1;
  row.appendChild(el("span", "loc-check", e.selected ? "✓" : ""));
  if (e.conn && !e.home) {
    const mark = serverMark();
    row.appendChild(mark);
    const s = paintMark(mark, e.conn);
    row.dataset.tone = s.tone;
    row.title = s.tooltip;
  } else {
    row.appendChild(localMark());
  }
  row.appendChild(el("span", "loc-name", e.name));
  row.appendChild(el("span", "loc-detail", e.detail));
  return row;
}

/// A server's row with its × beside it: forgetting a server must not first
/// mean selecting it, which connects (or opens its folder picker) — and the
/// selected server's "Forget server…" was the only way out before. A sibling
/// of the row, not inside it (no button in a button), and outside the menu's
/// arrow-key items: keyboard users have Forget server… for the same thing.
function serverItem(e) {
  const item = el("div", "loc-item");
  item.appendChild(locationRow(e));
  const del = mkBtn("×", "loc-forget", (ev) => {
    ev.stopPropagation();
    forgetServer(e.conn);
  });
  del.tabIndex = -1;
  del.title = `Forget ${e.name}`;
  del.setAttribute("aria-label", `Forget ${e.name}`);
  item.appendChild(del);
  return item;
}

/// What local means where this page runs: this Mac in the app there, the
/// machine serving the page anywhere else.
export function localLabel() {
  if (onMac) return THIS_MAC;
  // No local machine: the server crumb, before one is chosen, reads "Servers".
  if (!hasLocalMachine) return "Servers";
  const mac = /Mac/.test(navigator.platform) && !document.documentElement.classList.contains("web");
  return mac ? "This Mac" : "Local";
}

/// Repaint the server rows' badges when a server's state moves.
function paintServerRows() {
  const entries = serverMenuEntries(placed(), { localLabel: localLabel(), remoteOnly });
  for (const row of serverMenu()?.querySelectorAll(".loc-row") ?? []) {
    const e = entries.find((x) => x !== "-" && x.kind === "location" && x.key === row.dataset.location);
    const mark = row.querySelector(".srv-mark");
    if (!e?.conn || !mark) continue;
    const s = paintMark(mark, e.conn);
    row.dataset.tone = s.tone;
    row.title = s.tooltip;
  }
}

/// "No project" — the deliberate destination for terminal-only work, not the
/// absence of a choice. Selecting it deselects every project: the file sidebar
/// closes, the terminal is left on its own (main.js), and the titlebar readout
/// follows the shell's own cwd — and that cwd's branch, when it is a repo —
/// instead of a project root. Rendered after the groups, apart from them: it
/// belongs to no machine.
function renderNoProject() {
  const chip = el("div", "anchor-chip anchor-none" + (state.activeAnchorId ? "" : " active"));
  chip.appendChild(el("span", "aname", "No project"));
  chip.title = "Work in the terminal with no project open";
  chip.addEventListener("click", () => setActiveAnchor(null));
  asButton(chip, { label: "Work with no project open" });
  if (!state.activeAnchorId) chip.setAttribute("aria-current", "true");
  return chip;
}

/// Rewrite `~`-relative paths on SSH anchors to their absolute remote form.
/// Anchors whose host is unreachable are left alone — the next launch retries.
///
/// This needs the remote host, so it runs *after* the first paint and re-emits
/// when it lands rather than holding the window closed until every host has
/// answered. Only anchors saved before the connect modal started resolving
/// paths are affected, so usually there's nothing to do at all.
async function healTildePaths() {
  // LOCAL anchors first: a pre-fix serve-web build stored the typed '~'
  // verbatim, and that anchor persists — permanently broken cwd/tree. The
  // backend now expands/validates local paths at the anchors_apply seam, so a
  // patch echoing the anchor's own path back is enough to heal it. One batch
  // per anchor (a '~/gone' typo must not block healing '~'), failures quiet:
  // an unhealable anchor just stays as it was, and the user can remove it.
  for (const a of state.anchors.filter((x) => !x.connection && x.path.startsWith("~"))) {
    try {
      takeDoc(
        await invoke("anchors_apply", {
          ops: [{ op: "patch", id: a.id, patch: { path: a.path } }],
        })
      );
    } catch (e) {
      console.error("could not heal local '~' anchor", a.path, e);
    }
  }
  const stale = state.anchors.filter((a) => a.connection && a.path.startsWith("~"));
  if (!stale.length) return;
  const healed = await Promise.all(
    stale.map((a) =>
      invoke("ssh_realpath", { conn: a.connection, path: a.path })
        .then((p) => [a, p])
        .catch((e) => {
          console.error("ssh_realpath failed for", a.path, e);
          return null;
        })
    )
  );
  const ops = [];
  for (const hit of healed) {
    if (!hit) continue;
    hit[0].path = hit[1];
    ops.push({ op: "patch", id: hit[0].id, patch: { path: hit[1] } });
  }
  if (!ops.length) return;
  await apply(ops);
  // The tree / terminal / editor were handed a `~` path a moment ago; tell
  // them the real one.
  render();
  emitChange();
}

export async function initAnchors() {
  try {
    const loaded = await invoke("anchors_load");
    if (loaded && Array.isArray(loaded.anchors)) {
      state = {
        anchors: loaded.anchors,
        activeAnchorId: loaded.activeAnchorId ?? null,
        servers: Array.isArray(loaded.servers) ? loaded.servers : [],
        trustedForges: Array.isArray(loaded.trustedForges) ? loaded.trustedForges : [],
        location: typeof loaded.location === "string" ? loaded.location : null,
        serverNames: serverNamesOf(loaded),
      };
      if (typeof loaded.rev === "number") rev = loaded.rev;
      epoch = loaded.epoch ?? null;
    }
    // A corrupt anchors.json was preserved aside by the backend. Say so out
    // loud: silently starting empty is how workspaces and detached-agent
    // bindings used to vanish for good.
    if (loaded?.loadError) {
      console.error("anchors.json was corrupt", loaded.loadError);
      toast(
        loaded.loadError.restored
          ? `Project list was damaged; the previous save was restored. ` +
              `The damaged file was preserved at ${loaded.loadError.backup}.`
          : `Project list could not be read (${loaded.loadError.message}). ` +
              `The damaged file was preserved at ${loaded.loadError.backup}.`,
        "err",
        15000
      );
    }
  } catch (e) {
    console.error("anchors_load failed", e);
    toast(`Project list failed to load: ${e}`, "err");
  }
  // Heal a *dangling* active id (e.g. anchor removed out of band). A null id
  // is not dangling: it is the user's "No project" choice, and restoring it is
  // the whole point of persisting it.
  state.activeAnchorId = healActive(state.anchors, state.activeAnchorId);
  // Paint and hand the active anchor to every panel *before* anything talks to
  // a remote host. Launch used to await an ssh round trip here, so a saved SSH
  // workspace held the window shut until its host answered.
  render();
  emitChange();
  // Follow Claude's worktrees + fetch git readouts for every anchor. All of
  // this is deferred: none of it gates the window, and for a remote anchor
  // every call is a round trip. The *active* anchor goes first so the titlebar
  // fills in before workspaces you can't currently see.
  listen("worktree://changed", (e) => reconcileWorktrees(e.payload.anchorId, e.payload.worktrees));
  // kit read a repo (kitUi.js): repaint its worktrees' kit rows.
  window.addEventListener("kit-status", () => {
    for (const a of state.anchors.filter((x) => x.parentId)) {
      const chip = chipFor(a.id);
      if (chip) paintKit(chip, a);
    }
  });
  // Another client (GUI vs. a serve-web browser on the same backend) changed
  // the shared anchor state; adopt its doc so a workspace added over there
  // exists over here too — instead of being clobbered by our next mutation.
  listen("anchors://changed", (e) => takeDoc(e.payload));
  // The server rows' badges follow each server's connection.
  remoteStatus.subscribe(() => paintServerRows());
  onIncidentsChange(() => renderServerMenu());
  // Free freshness for chips: fold every git://status snapshot into whichever
  // anchor owns that root. The active anchor's root is always watched
  // (tree.js), so its chip tracks branch switches and dirtiness with zero
  // extra round trips; other clients' watches feed background chips too.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (!root) return;
    for (const a of state.anchors.filter((x) => x.path === root)) {
      gitInfo.set(a.id, { branch: snapshot?.branch ?? null, dirty: !!snapshot?.dirty });
      const chip = chipFor(a.id);
      if (chip) paintGit(chip, a.id);
    }
    window.dispatchEvent(new Event("anchors-git"));
  });
  const active = activeAnchor();
  const rest = state.anchors.filter((a) => a !== active);
  // One belt-and-braces one-shot for the active chip: the watch's immediate
  // snapshot usually beats it, but the listener above may register after that
  // first event on some transports.
  if (active) refreshGit(active);
  queueMicrotask(() => {
    // Background chips get one-shot readouts a few at a time — every one is
    // a git subprocess (or an SSH round trip), and a long anchor list used to
    // fire them all at once.
    const queue = rest.slice();
    const lane = async () => {
      for (let a; (a = queue.shift()); ) await refreshGit(a);
    };
    Promise.all(Array.from({ length: 3 }, lane)).catch(() => {});
    for (const a of state.anchors.filter((x) => !x.parentId)) registerWorktreeWatch(a);
    healTildePaths();
  });
}
