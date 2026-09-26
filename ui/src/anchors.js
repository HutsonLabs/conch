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
// The switcher renders into the titlebar's workspace path dropdown
// (#path-menu); titlebar.js owns opening/closing that menu.
import { invoke, listen } from "./tauri.js";
import { el, mkBtn } from "./dom.js";
import { openSshModal } from "./sshModal.js";
import { openServerPicker } from "./serverPicker.js";
import { serverMark, paintMark, openServerMenu } from "./serverUi.js";
import { remoteStatus } from "./remoteUi.js";
import { serverGroups } from "./servers.js";
import { asButton } from "./a11y.js";
import { toast, confirmDialog } from "./toast.js";
import { showMenu } from "./menu.js";
import { offerTrust, grantTrust } from "./claudeTrust.js";
import { adoptDoc, shouldAdopt, mergeAliases, resolveAlias, healActive } from "./anchorsSync.js";

// Anchor { id, path, lastSessionId, agentId, permMode, parentId?,
//          connection? { host, user?, port? } }       // SSH; absent ⇒ local folder
//
// `agentId` is the detached agent this workspace is bound to. It survives app
// restarts on purpose: the process it names is still running on its host, and
// the next launch re-attaches to it rather than starting over. See
// docs/detached-agents.md.
//
// `servers` is the saved remote servers ({ host, user?, port? }), logged into
// once and listed in the switcher whether or not a project on them is open
// (servers.js serverGroups).
let state = { anchors: [], activeAnchorId: null, servers: [] };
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
// Transient per-anchor git readout: id -> { branch, dirty }.
const gitInfo = new Map();
const container = () => document.getElementById("path-menu");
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
/// to resolve a path or a host to a workspace (the new-agent dialog, the fleet
/// palette).
export function allAnchors() {
  return state.anchors.slice();
}

/// The switcher's server groups: every saved server, and any a project names.
export function allServers() {
  return serverGroups(state.servers, state.anchors);
}

export function activeAnchor() {
  return state.anchors.find((a) => a.id === state.activeAnchorId) ?? null;
}

/// The active anchor's SSH connection descriptor, or null for a local anchor.
/// Passed as `conn` to every backend command that touches files or processes.
export function activeConn() {
  return activeAnchor()?.connection ?? null;
}

/// How a connection reads to a human. `user@host:port` for SSH, omitting the
/// parts it doesn't carry. The one rendering of a connection, shared by the
/// titlebar and the switcher.
export function connLabel(c) {
  return `${c.user ? `${c.user}@` : ""}${c.host}${c.port ? `:${c.port}` : ""}`;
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

// Surface each worktree Claude created under a repo as a nested child anchor,
// and prune child anchors whose worktree dir is gone (purged out of band —
// possibly while the app wasn't running). Pruning is scoped to paths under the
// repo's `.claude/worktrees/` root, so nothing the user anchored by hand is
// ever touched.
function reconcileWorktrees(anchorId, worktreeList) {
  anchorId = resolveId(anchorId);
  const parent = state.anchors.find((a) => a.id === anchorId);
  if (!parent) return;
  const ops = [];
  const live = new Set((worktreeList || []).map((wt) => wt.path));
  const wtRoot = parent.path.replace(/\/+$/, "") + "/.claude/worktrees/";
  const stale = state.anchors.filter(
    (a) => a.parentId === anchorId && a.path.startsWith(wtRoot) && !live.has(a.path)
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
      picked = await dialog.open({
        directory: true,
        multiple: false,
        title: "Anchor a folder",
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
      toast(`Cannot anchor "${picked}": ${e}`, "err");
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
  state.activeAnchorId = anchor.id;
  render();
  emitChange();
  await apply([{ op: "upsert", anchor }, { op: "setActive", id: anchor.id }]);
  // The new anchor is active, so the status service is already watching it
  // (emitChange above) — its snapshot event paints the chip.
  registerWorktreeWatch(anchor);
  // Fire-and-forget: anchoring never waits on the Claude-trust answer.
  offerTrust(anchor.path, null);
  return anchor.id;
}

/// Connect a new remote server. The modal owns the whole connect flow —
/// gathering the fields, preflighting the connection, and walking the user
/// through any key/host-key problem until it actually succeeds — so it only
/// resolves once we're authenticated, and the server is saved from then on.
/// Once the modal has walked the server's connect to the end, the folder
/// picker opens on it; a connect that failed leaves the modal's account of
/// why as the last word instead.
async function connectServer() {
  let closed;
  const whenClosed = new Promise((r) => (closed = r));
  const result = await openSshModal({ onClose: () => closed() });
  if (!result) return; // cancelled
  const { path: home, ...conn } = result;
  saveServer(conn);
  await whenClosed;
  if (remoteStatus.get(conn)?.state === "disconnected") return;
  await openFolderOnServer(conn, home);
}

/// Remember a server (a no-op for one already saved; the backend keys it).
function saveServer(conn) {
  if (!state.servers.some((s) => connKey(s) === connKey(conn))) {
    state.servers = [...state.servers, conn];
    render();
  }
  apply([{ op: "upsertServer", server: conn }]);
}

/// Pick a folder on a server already logged into, and open it as a project.
/// No host to type: that was the connect dialog's job, once.
export async function openFolderOnServer(conn, home = null) {
  const open = state.anchors
    .filter((a) => a.connection && connKey(a.connection) === connKey(conn) && !a.parentId)
    .map((a) => a.path);
  const path = await openServerPicker(conn, { home, open, onConnection: checkServerConnection });
  if (path) await anchorRemote(conn, path);
}

/// Anchor a resolved folder on a server and make it active, reusing the
/// project already open there rather than stacking a duplicate.
async function anchorRemote(connection, path) {
  const existing = state.anchors.find(
    (a) => a.path === path && a.connection && connKey(a.connection) === connKey(connection));
  if (existing) {
    setActiveAnchor(existing.id);
    return existing.id;
  }
  const anchor = makeAnchor(path, { connection });
  state.anchors.push(anchor);
  state.activeAnchorId = anchor.id;
  render();
  emitChange();
  // The server rides along: one saved before servers were, gets saved the
  // first time a project is opened on it.
  await apply([
    { op: "upsert", anchor },
    { op: "setActive", id: anchor.id },
    { op: "upsertServer", server: connection },
  ]);
  // Active ⇒ watched ⇒ the snapshot event paints the chip; no refetch here.
  // Fire-and-forget, like addFolder — trust status is one more round trip to
  // this host and must not hold the fresh workspace hostage.
  offerTrust(anchor.path, anchor.connection);
  return anchor.id;
}

/// The connect dialog over a server already saved, to diagnose a connection
/// that has stopped working.
function checkServerConnection(conn) {
  const project = state.anchors.find((a) => a.connection && connKey(a.connection) === connKey(conn));
  openSshModal({ anchor: project ?? { connection: conn, path: "~" } });
}

/// The server menu's actions (serverUi.js openServerMenu), for the titlebar's
/// server button; the switcher's headers use the same.
export const serverActions = {
  openFolder: (conn) => openFolderOnServer(conn),
  checkConnection: (conn) => checkServerConnection(conn),
  forget: (conn) => forgetServer(conn),
};

/// Take a server out of term.hut: the saved server and every project on it
/// leave the switcher. Nothing on the server itself is touched.
async function forgetServer(conn) {
  const ids = state.anchors
    .filter((a) => a.connection && connKey(a.connection) === connKey(conn))
    .map((a) => a.id);
  const n = ids.filter((id) => !state.anchors.find((a) => a.id === id)?.parentId).length;
  const ok = await confirmDialog({
    title: `Forget ${conn.host}?`,
    body:
      (n ? `Its ${n} project${n === 1 ? "" : "s"} leave${n === 1 ? "s" : ""} the list too. ` : "") +
      "Nothing on the server is deleted; connect to it again any time.",
    confirmLabel: "Forget server",
    danger: true,
  });
  if (!ok) return;
  state.servers = state.servers.filter((s) => connKey(s) !== connKey(conn));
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

/// Switch the active anchor (chip click, or the fleet palette opening an agent).
export function setActiveAnchor(id) {
  id = resolveId(id);
  if (state.activeAnchorId === id) return;
  state.activeAnchorId = id;
  render();
  emitChange();
  apply([{ op: "setActive", id }]);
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

async function removeAnchor(id) {
  // Drop the anchor and any children nested under it (Claude worktrees).
  await removeAnchors(
    state.anchors.filter((a) => a.id === id || a.parentId === id).map((a) => a.id));
}

/// Drop anchors by id, plus any ops that belong in the same batch.
async function removeAnchors(ids, extraOps = []) {
  const removed = ids;
  state.anchors = state.anchors.filter((a) => !ids.includes(a.id));
  // Land somewhere real only if the removal took the project you were in.
  // Standing in "No project" is a choice, not a gap to fill.
  state.activeAnchorId = healActive(state.anchors, state.activeAnchorId);
  render();
  emitChange(); // switches away first, so the current view is already the survivor
  for (const rid of removed) dropAnchorState(rid);
  await apply([
    { op: "remove", ids: removed },
    { op: "setActive", id: state.activeAnchorId },
    ...extraOps,
  ]);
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

  // Re-apply the git readout (it survives a re-render mid-task).
  paintGit(chip, a.id);

  const del = mkBtn("×", "anchor-del", (e) => {
    e.stopPropagation();
    removeAnchor(a.id);
  });
  del.title = "Remove anchor";
  chip.appendChild(del);

  chip.addEventListener("click", () => setActiveAnchor(a.id));
  // The chip's context menu: the way into the context card, and the recovery
  // path for a "not now" on the anchor-time trust prompt (claudeTrust.js,
  // which never re-fires on its own once declined).
  chip.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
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
  const root = container();
  if (!root) return;
  root.textContent = "";
  // Local projects, then one group per server — each with the way to open
  // another folder there, the host already known.
  root.appendChild(sectionHead(null));
  for (const a of state.anchors.filter((x) => !x.parentId && !x.connection)) appendWithChildren(root, a);
  root.appendChild(mkBtn("+ Open folder…", "anchor-add", addFolder));
  for (const g of allServers()) {
    root.appendChild(sectionHead(g.conn));
    for (const a of g.projects) appendWithChildren(root, a);
    root.appendChild(
      mkBtn(`+ Open folder on ${g.conn.host}…`, "anchor-add", () => openFolderOnServer(g.conn)));
  }
  root.appendChild(el("div", "anchor-sep"));
  root.appendChild(renderNoProject());
  root.appendChild(mkBtn("+ Connect a server…", "anchor-add", connectServer));
}

/// A project, followed by its nested children (worktrees).
function appendWithChildren(root, a) {
  root.appendChild(renderChip(a, 0));
  for (const child of state.anchors.filter((c) => c.parentId === a.id)) {
    root.appendChild(renderChip(child, 1));
  }
}

/// A group's header: "This Mac" for local projects, or the server — its
/// glyph and status badge, host, user@host, and its menu (⋯ or right-click).
function sectionHead(conn) {
  const head = el("div", "anchor-sect");
  if (!conn) {
    head.appendChild(el("span", "sect-host", localLabel()));
    return head;
  }
  head.dataset.server = connKey(conn);
  const mark = serverMark();
  head.appendChild(mark);
  head.appendChild(el("span", "sect-host", conn.host));
  head.appendChild(el("span", "sect-user", connLabel(conn)));
  const s = paintMark(mark, conn);
  head.dataset.tone = s.tone;
  head.title = s.tooltip;
  const menu = (e) => {
    e.preventDefault();
    e.stopPropagation();
    openServerMenu(e.clientX, e.clientY, conn, serverActions);
  };
  const more = mkBtn("⋯", "sect-more", menu);
  more.title = `${conn.host} — server menu`;
  more.setAttribute("aria-label", `Server menu for ${conn.host}`);
  head.appendChild(more);
  head.addEventListener("contextmenu", menu);
  return head;
}

/// What local means where this page runs: this Mac in the app there, the
/// machine serving the page anywhere else.
function localLabel() {
  const mac = /Mac/.test(navigator.platform) && !document.documentElement.classList.contains("web");
  return mac ? "This Mac" : "Local";
}

/// Repaint the server headers' badges when a server's state moves.
function paintServerHeads() {
  for (const head of container()?.querySelectorAll(".anchor-sect[data-server]") ?? []) {
    const g = allServers().find((x) => connKey(x.conn) === head.dataset.server);
    if (!g) continue;
    const s = paintMark(head.querySelector(".srv-mark"), g.conn);
    head.dataset.tone = s.tone;
    head.title = s.tooltip;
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
        `Project list could not be read (${loaded.loadError.message}). ` +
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
  // Another client (GUI vs. a serve-web browser on the same backend) changed
  // the shared anchor state; adopt its doc so a workspace added over there
  // exists over here too — instead of being clobbered by our next mutation.
  listen("anchors://changed", (e) => takeDoc(e.payload));
  // The server headers' badges follow each server's connection.
  remoteStatus.subscribe(() => paintServerHeads());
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
