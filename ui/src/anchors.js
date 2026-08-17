// Anchored-workspaces switcher. An anchor is a directory the user has pinned;
// selecting one re-roots the file tree and scopes @-mentions to it. Later
// phases bind each anchor to its own Claude session and terminal — this module
// is the source of truth for the anchor list + which one is active, and it
// broadcasts changes so the tree / chat can follow.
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
import { asButton } from "./a11y.js";
import { toast } from "./toast.js";
import { showMenu } from "./menu.js";
import { offerTrust, grantTrust } from "./claudeTrust.js";
import { peerBadge, ensurePeerStyles } from "./peerPair.js";
import { adoptDoc, shouldAdopt, mergeAliases, resolveAlias } from "./anchorsSync.js";

// Anchor { id, path, lastSessionId, agentId, permMode, parentId?,
//          connection? { host, user?, port? },  // connection absent ⇒ local
//          peerId? }                            // set once that host is paired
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
// maps here, conversation keys in claude.js — resolves through this map.
const aliases = new Map();
const resolveId = (id) => resolveAlias(aliases, id);
const changeListeners = [];
// Transient per-anchor alert badge (idle | working | needs-input | done |
// error), kept out of persisted state. Driven by claude.js from the event
// stream and shown as a dot on the chip.
const badges = new Map();
// Transient per-anchor live-activity label (e.g. the running tool name), shown
// on the chip so a background agent's current action is visible at a glance.
const activity = new Map();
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
/// one): a stored mode reads as "this workspace remembers its mode" and wins
/// over the user's claudePermMode default, so baking one in at creation would
/// pin every new workspace to that mode no matter what the setting says.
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

/// Every anchor, in render order. Read-only view for the chat panel's
/// launch-time sweep over background agents.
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

/// `user@host:port` for an SSH descriptor, omitting the parts it doesn't carry.
/// The one rendering of a connection, shared by the titlebar and the switcher.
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

/// The top-level repo anchor for the active anchor (walking up out of any nested
/// worktree child). Null if nothing is anchored. Used when spawning a fresh
/// worktree, which must branch off the real repo, not another worktree.
export function activeRepoAnchor() {
  let a = activeAnchor();
  while (a?.parentId) a = state.anchors.find((x) => x.id === a.parentId) ?? null;
  return a;
}

/// Eagerly register a worktree we just created as a child anchor under `parentId`
/// and return its id, so a background session can be keyed to it immediately.
/// De-dupes by path (the worktree watcher would otherwise add it too).
export function addChildAnchor(parentId, path, opts = {}) {
  parentId = resolveId(parentId);
  const parent = state.anchors.find((a) => a.id === parentId);
  if (!parent) return null;
  const existing = state.anchors.find((a) => a.path === path);
  if (existing) return existing.id;
  const anchor = makeAnchor(path, {
    permMode: opts.permMode ?? parent.permMode ?? null,
    parentId,
  });
  state.anchors.push(anchor);
  render();
  apply([{ op: "upsert", anchor }]);
  refreshGit(anchor);
  return anchor.id;
}

/// Subscribe to active-anchor changes. Called immediately-ish via the initial
/// load's emit, then on every switch / add / remove.
export function onAnchorChange(fn) {
  changeListeners.push(fn);
}

/// Basename label for an anchor (for notifications / titles).
export function anchorName(id) {
  id = resolveId(id);
  const a = state.anchors.find((x) => x.id === id);
  return a ? baseName(a.path) : "workspace";
}

/// Set an anchor's alert badge. "idle" clears it. Only re-renders the dot.
export function setAnchorBadge(id, badge) {
  id = resolveId(id);
  if (!badge || badge === "idle") badges.delete(id);
  else badges.set(id, badge);
  const chip = chipFor(id);
  if (chip) paintBadge(chip, id);
  renderStrip();
}

function paintBadge(chip, id) {
  const dot = chip.querySelector(".abadge");
  if (!dot) return;
  const b = badges.get(id);
  dot.className = "abadge" + (b ? " abadge-" + b : "");
}

/// Set an anchor's live-activity label (the running tool/action). Falsy clears
/// it. Shown dimmed on the chip so background agents' work is legible.
export function setAnchorActivity(id, text) {
  id = resolveId(id);
  if (!text) activity.delete(id);
  else activity.set(id, text);
  const chip = chipFor(id);
  if (chip) paintActivity(chip, id);
  renderStrip();
}

// --- Titlebar agent strip ---
// One pill per anchor with a live/alerting conversation, always visible next
// to the bell. needs-input is the loud state (the agent is blocked on the
// user); working/done/error stay quiet. Clicking a pill jumps to that
// anchor's chat. Also broadcasts the blocked count for the bell/dock badges.

function renderStrip() {
  const strip = document.getElementById("agent-strip");
  if (!strip) return;
  strip.textContent = "";
  for (const a of state.anchors) {
    const b = badges.get(a.id);
    const act = activity.get(a.id);
    if (!b && !act) continue; // nothing happening here — keep the strip quiet
    const pill = el("button", "agent-pill" + (b === "needs-input" ? " needs-input" : ""));
    pill.appendChild(el("span", "abadge" + (b ? " abadge-" + b : "")));
    pill.appendChild(el("span", "alabel", baseName(a.path)));
    pill.title =
      (b === "needs-input" ? "Needs your input — " : "") +
      (act ? `${act} — ${a.path}` : a.path);
    pill.addEventListener("click", () => {
      // First click jumps to the anchor's chat; a click on the pill of the
      // anchor you are already looking at asks the other question the pill
      // can answer — "what does this agent know?" (mockup 02-context).
      const already = state.activeAnchorId === a.id;
      setActiveAnchor(a.id);
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
      if (already) {
        import("./agentContextCard.js").then((m) => m.toggleAgentContextCard());
      }
    });
    pill.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      setActiveAnchor(a.id);
      import("./agentContextCard.js").then((m) => m.toggleAgentContextCard());
    });
    strip.appendChild(pill);
  }
  const blocked = [...badges.values()].filter((b) => b === "needs-input").length;
  window.dispatchEvent(new CustomEvent("agents-blocked", { detail: blocked }));
}

function paintActivity(chip, id) {
  const el = chip.querySelector(".aactivity");
  if (!el) return;
  const a = activity.get(id);
  el.textContent = a ?? "";
  // The activity label crowds out the git branch while it's present.
  const branch = chip.querySelector(".abranch");
  if (branch) branch.style.display = a ? "none" : "";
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

/// Bind a just-paired workstation to the anchor it was paired from, matched on
/// the device fingerprint the six-word approval covered. `peer_confirm` answers
/// whether it paired, not *which* pairing, and the fingerprint is the identity
/// the user actually verified — so it is the only safe thing to match on.
/// Persisted with the anchor, so the chip still reads `peer` next launch.
export async function bindAnchorPeer(anchorId, fingerprint) {
  await refreshPeers();
  const peer = [...peers.values()].find((p) => p.fingerprint === fingerprint);
  if (!peer) return null;
  updateAnchor(resolveId(anchorId), { peerId: peer.id });
  render();
  return peer.id;
}

/// Forget a pairing everywhere it is referenced. Called after peer_unpair:
/// leaving the id on the anchor would keep it pointing at a pairing the daemon
/// no longer has, and the chip would go on claiming a link that isn't there.
export function unbindAnchorPeer(peerId) {
  peers.delete(peerId);
  for (const a of state.anchors.filter((x) => x.peerId === peerId)) {
    updateAnchor(a.id, { peerId: null });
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
    renderStrip();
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
    toast(`workspace change was not saved: ${e}`, "err");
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
  renderStrip();
  if (res.activeChanged) emitChange();
}

/// The backend collapsed ids we minted onto surviving anchors. Remap every
/// local reference keyed by a dead id (transient maps, the active pointer)
/// and broadcast `anchor-aliased` so modules holding their own copies
/// (claude.js conversation anchorIds) can follow; from here on resolveId()
/// covers any straggler passed back into this module's API.
function registerAliases(incoming) {
  if (!incoming || typeof incoming !== "object") return;
  mergeAliases(aliases, incoming);
  for (const from of Object.keys(incoming)) {
    const to = resolveId(from);
    if (to === from) continue;
    for (const m of [badges, activity, gitInfo]) {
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
/// watcher, and the anchor-removed broadcast (chat/terminal cleanup).
function dropAnchorState(id) {
  badges.delete(id);
  activity.delete(id);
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
  if (!state.anchors.some((a) => a.id === state.activeAnchorId)) {
    state.activeAnchorId = state.anchors[0]?.id ?? null;
  }
  render();
  emitChange(); // switches away first, so the current view is already the survivor
  for (const rid of removed) dropAnchorState(rid);
  renderStrip(); // badges for the removed anchors are gone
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

  const b = badges.get(a.id);
  chip.appendChild(el("span", "abadge" + (b ? " abadge-" + b : "")));

  // Same `ssh` marker the titlebar wears, so a remote workspace reads as remote
  // in the switcher too — with the destination in the tooltip.
  //
  // A paired workspace says `peer` instead. That is not decoration: it names
  // which wire the files are actually moving over, and the two are not
  // equivalent — `peer` is the pinned-certificate direct link, `ssh` is the
  // bootstrap and fallback. A peer that is offline or degraded is running over
  // SSH right now, so it says so rather than claiming a link it hasn't got.
  if (a.connection) {
    const peer = a.peerId ? peers.get(a.peerId) : null;
    if (peer) ensurePeerStyles();
    const badge = peerBadge(peer);
    const live = peer?.online && !peer?.degraded;
    const conn = el("span", "aconn" + (peer ? " peer" : ""), live ? "peer" : "ssh");
    if (peer && !live) conn.classList.add(peer.degraded ? "degraded" : "offline");
    conn.title = peer
      ? `${peer.displayName ?? connLabel(a.connection)} — ${badge.label}\n${badge.title}`
      : connLabel(a.connection);
    chip.appendChild(conn);
  }

  const name = el("span", "aname", baseName(a.path));
  name.title = a.connection ? `${connLabel(a.connection)}:${a.path}` : a.path;
  chip.appendChild(name);

  chip.appendChild(el("span", "aactivity"));

  chip.appendChild(el("span", "abranch"));

  // Re-apply the git readout + any live activity label (survives a re-render
  // mid-task).
  paintGit(chip, a.id);
  paintActivity(chip, a.id);

  const del = mkBtn("×", "anchor-del", (e) => {
    e.stopPropagation();
    removeAnchor(a.id);
  });
  del.title = "Remove anchor";
  chip.appendChild(del);

  chip.addEventListener("click", () => setActiveAnchor(a.id));
  // The chip had no context menu before this; it exists so a "not now" on the
  // anchor-time trust prompt (claudeTrust.js) is recoverable — the offer never
  // re-fires on its own once declined.
  chip.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    showMenu(e.clientX, e.clientY, [
      // Only for a remote workspace: it's the SSH modal reopened over an
      // anchor that already exists, which is where a *verified* connection
      // offers pairing. A local workspace has neither a connection to check
      // nor another machine to pair with.
      ...(a.connection
        ? [{ label: "Connection & pairing…", run: () => openSshModal({ anchor: a }) }]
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
  asButton(chip, { label: `Switch to workspace ${a.path}` });
  if (a.id === state.activeAnchorId) chip.setAttribute("aria-current", "true");
  return chip;
}

function render() {
  const root = container();
  if (!root) return;
  root.textContent = "";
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
      mkBtn("Reconnect workspace", "anchor-add", () =>
        window.dispatchEvent(new Event("reconnect-workspace"))),
    );
  }
  root.appendChild(mkBtn("+ Add folder", "anchor-add", addFolder));
  root.appendChild(mkBtn("Connect over SSH…", "anchor-add", addSshFolder));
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
  // The tree / terminal / chat were handed a `~` path a moment ago; tell them
  // the real one.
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
        `Workspace list could not be read (${loaded.loadError.message}). ` +
          `The damaged file was preserved at ${loaded.loadError.backup}.`,
        "err",
        15000
      );
    }
  } catch (e) {
    console.error("anchors_load failed", e);
    toast(`Workspace list failed to load: ${e}`, "err");
  }
  // Heal a dangling active id (e.g. anchor removed out of band).
  if (!state.anchors.some((a) => a.id === state.activeAnchorId)) {
    state.activeAnchorId = state.anchors[0]?.id ?? null;
  }
  // makeAnchor used to bake permMode "default" in at creation, which shadowed
  // the user's claudePermMode setting for the life of the workspace. A stored
  // "default" on a workspace that never ran a session can only be that
  // artifact — the mode is only ever confirmed by use — so unset it and let
  // the setting apply again.
  const scrubOps = [];
  for (const a of state.anchors) {
    if (a.permMode === "default" && !a.lastSessionId && !a.agentId) {
      a.permMode = null;
      scrubOps.push({ op: "patch", id: a.id, patch: { permMode: null } });
    }
  }
  if (scrubOps.length) apply(scrubOps);
  // Paint and hand the active anchor to every panel *before* anything talks to
  // a remote host. Launch used to await an ssh round trip here, so a saved SSH
  // workspace held the window shut until its host answered.
  render();
  emitChange();
  // The chat panel re-attaches to any agent still running on a *background*
  // anchor's host, so their badges and notifications resume without the user
  // visiting each workspace first.
  window.dispatchEvent(new CustomEvent("anchors-loaded"));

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
  listen("peer://changed", () => refreshPeers());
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
    refreshPeers();
  });
}
