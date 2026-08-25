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
import { expEnabled } from "./settings.js";
import { invoke, listen } from "./tauri.js";
import { el, mkBtn } from "./dom.js";
import { openSshModal } from "./sshModal.js";
import { asButton } from "./a11y.js";
import { toast } from "./toast.js";
import { showMenu } from "./menu.js";
import { offerTrust, grantTrust } from "./claudeTrust.js";
import { peerBadge, ensurePeerStyles } from "./peerPair.js";
import { adoptDoc, shouldAdopt, mergeAliases, mirrorOps, resolveAlias, healActive } from "./anchorsSync.js";

// Anchor { id, path, lastSessionId, agentId, permMode, parentId?,
//          connection? { host, user?, port? }        // SSH
//                     | { kind:"peer", id }          // a paired device
//                     ,                              // absent ⇒ local folder
//          origin?,   // the peer id this anchor was MIRRORED from (see below)
//          peerId? }  // legacy: an SSH anchor decorated with a pairing
//
// Mirroring is how two paired devices show each other's workspaces. Each device
// publishes only its own *local* folders (that is all `anchors://changed`
// carries that means anything elsewhere), and the other side stores them as
// ordinary anchors whose connection is the pairing — so opening one runs its
// tree, terminals and git over there. `origin` marks those as somebody else's
// news: they are never published onward (they have a connection, so they are
// not local anywhere), and they are removed when the device that owns them
// stops listing them, or when it is unpaired.
//
// `agentId` is the detached agent this workspace is bound to. It survives app
// restarts on purpose: the process it names is still running on its host, and
// the next launch re-attaches to it rather than starting over. See
// docs/detached-agents.md.
let state = { anchors: [], activeAnchorId: null };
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
// Paired workstations by peer id, as last reported by peer_list. Transient:
// online/degraded are facts about right now, and an anchor's own persisted
// state must never claim a link is up. A paired anchor whose peer is missing
// here (or offline) still renders as an SSH anchor, because that is what it is
// actually running over.
const peers = new Map();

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
/// to resolve a path or a host to a workspace (the diff inbox, the new-agent
/// dialog, the fleet palette).
export function allAnchors() {
  return state.anchors.slice();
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
/// parts it doesn't carry; the device's name for a paired one. The one
/// rendering of a connection, shared by the titlebar and the switcher.
///
/// A peer whose pairing we can't resolve still gets a label rather than
/// `undefined`: the pairing table is fetched asynchronously, so a chip drawn in
/// the first frames of a launch legitimately has nothing to look up yet.
export function connLabel(c) {
  if (c.kind === "peer") return peers.get(c.id)?.displayName || "paired device";
  return `${c.user ? `${c.user}@` : ""}${c.host}${c.port ? `:${c.port}` : ""}`;
}

/// The backend's connection-pool key for a descriptor. Must stay byte-identical
/// to SshConn::key() in ssh.rs — it's how an `ssh://state` event is matched to
/// the workspace it's about, and unlike connLabel it spells out the defaults
/// rather than omitting them.
export function connKey(c) {
  // A peer is identified by its pairing, not an address: the same device moves
  // between networks and keeps being the same device, which is the whole
  // difference between pairing and connecting.
  if (c.kind === "peer") return `peer:${c.id}`;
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

/// Refresh the paired-workstation table and repaint the chips that depend on
/// it. Cheap and local (the daemon already holds the pairing store), so it is
/// simply re-run whenever the backend says something changed rather than
/// diffed. Failure leaves the table as it was: a peer list we couldn't fetch
/// must not silently downgrade every chip to "not paired" mid-session.
async function refreshPeers() {
  // Pairing off: no table to fetch, and the chips that read it fall back to
  // their unpaired rendering. Cleared rather than left alone, so switching the
  // experiment off drops the peer badges instead of stranding them.
  if (!expEnabled("Pairing")) {
    if (peers.size) {
      peers.clear();
      render();
    }
    return;
  }
  let list;
  try {
    list = await invoke("peer_list");
  } catch {
    return; // no peer support in this backend, or the store is unreadable
  }
  peers.clear();
  for (const p of list ?? []) peers.set(p.id, p);
  render();
}

/// Forget a pairing everywhere it is referenced. Called after peer_unpair:
/// leaving the id on a chip would keep it claiming a link that isn't there.
///
/// Workspaces *on* that device are deliberately left in place. They are not
/// broken so much as unreachable, and the fix is to pair again — deleting them
/// would turn "I revoked a key" into "I lost my workspaces", which is not what
/// anyone means by unpair. Their chip reads offline until the device is back.
export function unbindAnchorPeer(peerId) {
  peers.delete(peerId);
  for (const a of state.anchors.filter((x) => x.peerId === peerId)) {
    updateAnchor(a.id, { peerId: null });
  }
  // Mirrored workspaces go with the pairing: they were that device's news
  // about itself, and without it they are chips for folders on a machine we
  // can no longer reach or even name. Workspaces the user opened there by hand
  // stay — deleting those would turn "I revoked a key" into "I lost my
  // workspaces", which is not what anyone means by unpair.
  const mirrored = state.anchors.filter((a) => a.origin === peerId);
  if (mirrored.length) {
    state.anchors = state.anchors.filter((a) => a.origin !== peerId);
    if (mirrored.some((a) => a.id === state.activeAnchorId)) state.activeAnchorId = null;
    emitChange();
    apply(mirrored.map((a) => ({ op: "remove", id: a.id })));
  }
  render();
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

/// Add a remote (SSH) workspace. The modal owns the whole connect flow —
/// gathering the fields, preflighting the connection, and walking the user
/// through any key/host-key problem until it actually succeeds — so it only
/// resolves once we're authenticated. That means an SSH anchor never exists in
/// a state where it can't connect. Resolves null if the user backs out.
async function addSshFolder() {
  const result = await openSshModal();
  if (!result) return; // cancelled

  const { path, ...connection } = result;
  const anchor = makeAnchor(path, { connection });
  state.anchors.push(anchor);
  state.activeAnchorId = anchor.id;
  render();
  emitChange();
  await apply([{ op: "upsert", anchor }, { op: "setActive", id: anchor.id }]);
  // Active ⇒ watched ⇒ the snapshot event paints the chip; no refetch here.
  // Fire-and-forget, like addFolder — trust status is one more round trip to
  // this host and must not hold the fresh workspace hostage.
  offerTrust(anchor.path, anchor.connection);
}

/// Open a folder that lives on a paired device.
///
/// The anchor is created in *that device's* workspace list, not this one's, and
/// then arrives back here as a mirror. That ordering is the point: one device
/// owns each folder, so the workspace exists once and shows up on both screens
/// — adding it from here is the same act as walking over and adding it there.
/// The alternative (a peer anchor only this machine knows about) would make the
/// two lists disagree about a folder they can both open.
///
/// The path is resolved on the device for the same reason: `~` means that
/// machine's home, and a path that isn't there has to fail while there is still
/// a dialog to correct it in.
async function addPeerFolder() {
  const known = [...peers.values()];
  if (!known.length) {
    return toast("No paired devices yet — pair one in Settings ▸ Pairing", "err");
  }
  const peer = known.length === 1 ? known[0] : await pickPeer(known);
  if (!peer) return;
  if (!peer.online) {
    return toast(`${peer.displayName} is not reachable right now`, "err");
  }

  const typed = window.prompt(`Folder on ${peer.displayName}`, "~")?.trim();
  if (!typed) return; // cancelled
  const conn = { kind: "peer", id: peer.id };

  let path;
  try {
    path = await invoke("resolve_local_dir", { path: typed, conn });
  } catch (e) {
    return toast(`Cannot open "${typed}" on ${peer.displayName}: ${e}`, "err");
  }

  const already = state.anchors.find(
    (a) => a.path === path && a.connection?.kind === "peer" && a.connection.id === peer.id,
  );
  if (already) return setActiveAnchor(already.id);

  // A *local* anchor, because it is local to the machine that will hold it.
  let doc;
  try {
    doc = await invoke("anchors_apply", {
      ops: [{ op: "upsert", anchor: makeAnchor(path) }],
      conn,
    });
  } catch (e) {
    return toast(`${peer.displayName} could not add ${path}: ${e}`, "err");
  }

  // Mirror straight from the answer rather than waiting for the poll or the
  // push — the user just asked for this folder and should land in it.
  await mirrorFrom(peer.id, doc);
  const mine = state.anchors.find((a) => a.origin === peer.id && a.path === path);
  if (mine) setActiveAnchor(mine.id);
  offerTrust(path, conn);
}

/// Which device, when there is more than one. A menu rather than a modal: the
/// question is one word long and the answer is a name from a short list.
function pickPeer(list) {
  return new Promise((resolve) => {
    const btn = container()?.querySelector(".anchor-add-peer");
    const box = btn?.getBoundingClientRect?.();
    showMenu(
      box ? box.left : 0,
      box ? box.bottom : 0,
      list.map((p) => ({
        label: p.online ? p.displayName : `${p.displayName} (offline)`,
        run: () => resolve(p),
      })),
      () => resolve(null),
    );
  });
}

// --- Mirroring a paired device's workspaces ---------------------------------

/// How often we ask each paired device for its workspace list, on top of the
/// pushes. A device only pushes to peers that currently hold a connection to
/// it, and a connection is only opened when something is forwarded — so
/// without a poll, two idle machines would never learn about each other's new
/// folders. Slow, because it is the backstop and not the mechanism.
const MIRROR_POLL_MS = 30_000;

/// Turn one paired device's workspace document into anchors on this machine.
/// The rules live in anchorsSync.mirrorOps; this is the part with side effects.
async function mirrorFrom(peerId, doc) {
  if (!peers.has(peerId)) return; // unpaired between the request and the answer
  const { ops, anchors, removed } = mirrorOps(state.anchors, peerId, doc, (path) =>
    makeAnchor(path, { connection: { kind: "peer", id: peerId } }),
  );
  if (!ops.length) return;
  state.anchors = anchors;
  if (removed.some((a) => a.id === state.activeAnchorId)) state.activeAnchorId = null;
  render();
  // An active anchor that just vanished leaves the app pointing at nothing, so
  // tell the rest of the window before persisting.
  emitChange();
  await apply(ops);
}

/// Ask every paired device for its list. The backstop behind the push, and the
/// only path that runs at launch — where nothing has pushed anything yet.
///
/// Failures are silent by design: a device that is asleep is the ordinary case,
/// and its mirrored workspaces stay exactly where they are. Removing them
/// because we could not reach it would make an offline laptop look like an
/// unpaired one.
async function mirrorAll() {
  for (const p of peers.values()) {
    if (!p.online) continue;
    try {
      const doc = await invoke("anchors_load", { conn: { kind: "peer", id: p.id } });
      await mirrorFrom(p.id, doc);
    } catch {
      /* asleep, or on a build that cannot answer — leave the mirror as it is */
    }
  }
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

/// Switch the active anchor (chip click, or the bell jumping to a session).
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
  const removed = state.anchors
    .filter((a) => a.id === id || a.parentId === id)
    .map((a) => a.id);
  state.anchors = state.anchors.filter((a) => a.id !== id && a.parentId !== id);
  // Land somewhere real only if the removal took the project you were in.
  // Standing in "No project" is a choice, not a gap to fill.
  state.activeAnchorId = healActive(state.anchors, state.activeAnchorId);
  render();
  emitChange(); // switches away first, so the current view is already the survivor
  for (const rid of removed) dropAnchorState(rid);
  await apply([
    { op: "remove", ids: removed },
    { op: "setActive", id: state.activeAnchorId },
  ]);
}

// --- Rendering ---

function renderChip(a, depth) {
  const chip = el("div", "anchor-chip" + (a.id === state.activeAnchorId ? " active" : ""));
  chip.style.paddingLeft = 8 + depth * 14 + "px";
  chip.dataset.id = a.id;

  // The marker names which wire this workspace's commands actually travel
  // over, and the two are not interchangeable: `remote` is the pinned-
  // certificate direct link to a paired device, `ssh` is an SSH session.
  // Neither is a fallback for the other, so a device that is asleep or on a
  // build we can't speak to says *that* rather than borrowing the other's
  // label.
  if (a.connection) {
    const isPeer = a.connection.kind === "peer";
    // The legacy shape: an SSH anchor decorated with the device it was paired
    // from, back when pairing was a property of a workspace. It still renders,
    // but it is still an SSH workspace and says so.
    const peer = isPeer ? peers.get(a.connection.id) : null;
    if (isPeer) ensurePeerStyles();
    const badge = peerBadge(peer);
    const conn = el(
      "span",
      "aconn" + (isPeer ? " peer" : ""),
      isPeer ? badge?.label ?? "remote" : "ssh",
    );
    if (isPeer && peer && !(peer.online && !peer.degraded)) {
      conn.classList.add(peer.degraded ? "degraded" : "offline");
    }
    conn.title = isPeer
      ? `${connLabel(a.connection)}${badge ? ` — ${badge.title}` : " — pairing not found"}`
      : connLabel(a.connection);
    chip.appendChild(conn);
  }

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
      // already exists, to diagnose a connection that has stopped working.
      // A workspace on a paired device has no SSH connection to check — it
      // never had one — and a local folder has nothing to connect to at all.
      ...(a.connection && a.connection.kind !== "peer"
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
  root.appendChild(renderNoProject());
  // Top-level anchors, each followed by its nested children (worktrees).
  for (const a of state.anchors.filter((x) => !x.parentId)) {
    root.appendChild(renderChip(a, 0));
    for (const child of state.anchors.filter((c) => c.parentId === a.id)) {
      root.appendChild(renderChip(child, 1));
    }
  }
  // Redialing belongs to the workspace, so it lives in the workspace menu —
  // and only for a remote one, which is the only kind with a connection to
  // redial. Routed as an event rather than a call so this module doesn't have
  // to import the pane restarts, every one of which imports this module back.
  if (activeAnchor()?.connection) {
    root.appendChild(
      mkBtn("Reconnect project", "anchor-add", () =>
        window.dispatchEvent(new Event("reconnect-workspace"))),
    );
  }
  root.appendChild(mkBtn("+ Add a project", "anchor-add", addFolder));
  root.appendChild(mkBtn("+ SSH into a project", "anchor-add", addSshFolder));
  // Only once there is a device to open a folder on. Before that the button
  // could do nothing but explain itself, and the place that explains pairing
  // is the pane that performs it.
  if (peers.size) {
    root.appendChild(mkBtn("+ Project on a device", "anchor-add anchor-add-peer", addPeerFolder));
  }
}

/// "No project" — the deliberate destination for terminal-only work, not the
/// absence of a choice. Selecting it deselects every project: the file sidebar
/// closes, the terminal is left on its own (main.js), and the titlebar readout
/// follows the shell's own cwd — and that cwd's branch, when it is a repo —
/// instead of a project root. Rendered first, the way "None" heads a select.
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
      state = { anchors: loaded.anchors, activeAnchorId: loaded.activeAnchorId ?? null };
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
  // Free freshness for chips: fold every git://status snapshot into whichever
  // anchor owns that root. The active anchor's root is always watched
  // (tree.js), so its chip tracks branch switches and dirtiness with zero
  // extra round trips; other clients' watches feed background chips too.
  // Pairings change from three directions — this window, another client, and
  // the other machine going up or down — so the chips follow one broadcast
  // rather than polling. The initial fetch is deferred with the rest below:
  // a chip that reads "ssh" for one frame before the peer table lands is
  // honest, and it keeps the window off a round trip at launch.
  listen("peer://changed", () => refreshPeers().then(mirrorAll));
  // A paired device telling us its workspaces changed. Tagged with which
  // device, because an untagged workspace document from another machine is
  // exactly what must never be mistaken for ours (peer/route.rs relay_target).
  listen("peer://anchors", (e) => {
    const { peerId, doc } = e.payload ?? {};
    if (peerId) mirrorFrom(peerId, doc);
  });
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
    refreshPeers().then(mirrorAll);
    setInterval(mirrorAll, MIRROR_POLL_MS);
  });
}
