// Anchored-workspaces switcher. An anchor is a directory the user has pinned;
// selecting one re-roots the file tree and scopes @-mentions to it. Later
// phases bind each anchor to its own Claude session and terminal — this module
// is the source of truth for the anchor list + which one is active, and it
// broadcasts changes so the tree / chat can follow.
//
// State is persisted verbatim through the Rust anchors_load / anchors_save
// commands (a JSON blob in the app config dir). Anchors are 100% manual: the
// shell's cwd is never auto-anchored.
//
// The switcher renders into the titlebar's workspace path dropdown
// (#path-menu); titlebar.js owns opening/closing that menu.
import { invoke, listen } from "./tauri.js";
import { el, mkBtn } from "./dom.js";
import { openSshModal } from "./sshModal.js";
import { asButton } from "./a11y.js";

// Anchor { id, path, lastSessionId, agentId, permMode, parentId?,
//          connection? { host, user?, port? } }  // connection absent ⇒ local
//
// `agentId` is the detached agent this workspace is bound to. It survives app
// restarts on purpose: the process it names is still running on its host, and
// the next launch re-attaches to it rather than starting over. See
// docs/detached-agents.md.
let state = { anchors: [], activeAnchorId: null };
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
  persist();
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
  const a = state.anchors.find((x) => x.id === id);
  return a ? baseName(a.path) : "workspace";
}

/// Set an anchor's alert badge. "idle" clears it. Only re-renders the dot.
export function setAnchorBadge(id, badge) {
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
      setActiveAnchor(a.id);
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "claude" }));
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

/// Re-read the active anchor's git readout (e.g. after the titlebar branch
/// selector checks out a different branch).
export function refreshActiveGit() {
  refreshGit(activeAnchor());
}

// Surface each worktree Claude created under a repo as a nested child anchor,
// and prune child anchors whose worktree dir is gone (purged out of band —
// possibly while the app wasn't running). Pruning is scoped to paths under the
// repo's `.claude/worktrees/` root, so nothing the user anchored by hand is
// ever touched.
function reconcileWorktrees(anchorId, worktreeList) {
  const parent = state.anchors.find((a) => a.id === anchorId);
  if (!parent) return;
  let changed = false;
  const live = new Set((worktreeList || []).map((wt) => wt.path));
  const wtRoot = parent.path.replace(/\/+$/, "") + "/.claude/worktrees/";
  const stale = state.anchors.filter(
    (a) => a.parentId === anchorId && a.path.startsWith(wtRoot) && !live.has(a.path)
  );
  if (stale.length) {
    state.anchors = state.anchors.filter((a) => !stale.includes(a));
    for (const s of stale) dropAnchorState(s.id);
    if (stale.some((s) => s.id === state.activeAnchorId)) {
      state.activeAnchorId = anchorId;
      emitChange();
    }
    renderStrip();
    changed = true;
  }
  for (const wt of worktreeList || []) {
    if (state.anchors.some((a) => a.path === wt.path)) continue;
    state.anchors.push(makeAnchor(wt.path, {
      permMode: parent.permMode ?? null,
      parentId: anchorId,
    }));
    changed = true;
  }
  if (changed) {
    render();
    persist();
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

function emitChange() {
  const a = activeAnchor();
  for (const fn of changeListeners) {
    try {
      fn(a);
    } catch (e) {
      console.error("anchor listener failed", e);
    }
  }
}

async function persist() {
  await invoke("anchors_save", { state }).catch((e) =>
    console.error("anchors_save failed", e)
  );
}

function genId() {
  return "a_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function baseName(path) {
  return path.replace(/\/+$/, "").split("/").pop() || path;
}

// --- Mutations ---

async function addFolder() {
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
    // is the honest equivalent.
    picked = window.prompt("Folder path", "~")?.trim();
  }
  if (!picked || typeof picked !== "string") return; // cancelled

  const existing = state.anchors.find((a) => a.path === picked);
  if (existing) {
    setActiveAnchor(existing.id);
    return;
  }
  const anchor = makeAnchor(picked);
  state.anchors.push(anchor);
  state.activeAnchorId = anchor.id;
  render();
  emitChange();
  await persist();
  refreshGit(anchor);
  registerWorktreeWatch(anchor);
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
  await persist();
  refreshGit(anchor);
}

/// Patch an anchor in place (e.g. lastSessionId, permMode) and persist. Does
/// not emit a change / re-render — the label and identity are unaffected.
export function updateAnchor(id, patch) {
  const a = state.anchors.find((x) => x.id === id);
  if (!a) return;
  Object.assign(a, patch);
  persist();
}

/// Switch the active anchor (chip click, or the bell jumping to a session).
export function setActiveAnchor(id) {
  if (state.activeAnchorId === id) return;
  state.activeAnchorId = id;
  render();
  emitChange();
  persist();
  refreshGit(activeAnchor()); // dirty state may have changed since last look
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
  await persist();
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
  if (a.connection) {
    const conn = el("span", "aconn", "ssh");
    conn.title = connLabel(a.connection);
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
  let changed = false;
  for (const hit of healed) {
    if (!hit) continue;
    hit[0].path = hit[1];
    changed = true;
  }
  if (!changed) return;
  await persist();
  // The tree / terminal / chat were handed a `~` path a moment ago; tell them
  // the real one.
  render();
  emitChange();
}

export async function initAnchors() {
  try {
    const loaded = await invoke("anchors_load");
    if (loaded && Array.isArray(loaded.anchors)) state = loaded;
  } catch (e) {
    console.error("anchors_load failed", e);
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
  let scrubbed = false;
  for (const a of state.anchors) {
    if (a.permMode === "default" && !a.lastSessionId && !a.agentId) {
      a.permMode = null;
      scrubbed = true;
    }
  }
  if (scrubbed) persist();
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
  const active = activeAnchor();
  const rest = state.anchors.filter((a) => a !== active);
  if (active) refreshGit(active);
  queueMicrotask(() => {
    for (const a of rest) refreshGit(a);
    for (const a of state.anchors.filter((x) => !x.parentId)) registerWorktreeWatch(a);
    healTildePaths();
  });
}
