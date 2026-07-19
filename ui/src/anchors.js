// Anchored-workspaces switcher. An anchor is a directory the user has pinned;
// selecting one re-roots the file tree and scopes @-mentions to it. Later
// phases bind each anchor to its own Claude session and terminal — this module
// is the source of truth for the anchor list + which one is active, and it
// broadcasts changes so the tree / chat can follow.
//
// State is persisted verbatim through the Rust anchors_load / anchors_save
// commands (a JSON blob in the app config dir). Anchors are 100% manual: the
// shell's cwd is never auto-anchored.
import { invoke } from "./tauri.js";

// Anchor { id, path, lastSessionId, permMode, parentId?, runningAtQuit }
let state = { anchors: [], activeAnchorId: null };
const changeListeners = [];
// Transient per-anchor alert badge (idle | working | needs-input | done |
// error), kept out of persisted state. Driven by claude.js from the event
// stream and shown as a dot on the chip.
const badges = new Map();

const container = () => document.getElementById("anchor-switcher");

export function activeAnchor() {
  return state.anchors.find((a) => a.id === state.activeAnchorId) ?? null;
}

export function activePath() {
  return activeAnchor()?.path ?? null;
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
  const chip = container()?.querySelector(`.anchor-chip[data-id="${id}"]`);
  if (chip) paintBadge(chip, id);
}

function paintBadge(chip, id) {
  const dot = chip.querySelector(".abadge");
  if (!dot) return;
  const b = badges.get(id);
  dot.className = "abadge" + (b ? " abadge-" + b : "");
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
  if (!dialog) return;
  let picked;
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
  if (!picked || typeof picked !== "string") return; // cancelled

  const existing = state.anchors.find((a) => a.path === picked);
  if (existing) {
    setActive(existing.id);
    return;
  }
  const anchor = {
    id: genId(),
    path: picked,
    lastSessionId: null,
    permMode: "default",
    parentId: null,
    runningAtQuit: false,
  };
  state.anchors.push(anchor);
  state.activeAnchorId = anchor.id;
  render();
  emitChange();
  await persist();
}

/// Patch an anchor in place (e.g. lastSessionId, permMode) and persist. Does
/// not emit a change / re-render — the label and identity are unaffected.
export function updateAnchor(id, patch) {
  const a = state.anchors.find((x) => x.id === id);
  if (!a) return;
  Object.assign(a, patch);
  persist();
}

function setActive(id) {
  if (state.activeAnchorId === id) return;
  state.activeAnchorId = id;
  render();
  emitChange();
  persist();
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
  for (const rid of removed) {
    window.dispatchEvent(new CustomEvent("anchor-removed", { detail: rid }));
  }
  await persist();
}

// --- Rendering ---

function renderChip(a, depth) {
  const chip = document.createElement("div");
  chip.className = "anchor-chip" + (a.id === state.activeAnchorId ? " active" : "");
  chip.style.paddingLeft = 8 + depth * 14 + "px";
  chip.dataset.id = a.id;

  const dot = document.createElement("span");
  const b = badges.get(a.id);
  dot.className = "abadge" + (b ? " abadge-" + b : "");
  chip.appendChild(dot);

  const name = document.createElement("span");
  name.className = "aname";
  name.textContent = baseName(a.path);
  name.title = a.path;
  chip.appendChild(name);

  const del = document.createElement("button");
  del.className = "anchor-del";
  del.textContent = "×";
  del.title = "Remove anchor";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    removeAnchor(a.id);
  });
  chip.appendChild(del);

  chip.addEventListener("click", () => setActive(a.id));
  return chip;
}

function render() {
  const el = container();
  if (!el) return;
  el.textContent = "";
  // Top-level anchors, each followed by its nested children (worktrees).
  for (const a of state.anchors.filter((x) => !x.parentId)) {
    el.appendChild(renderChip(a, 0));
    for (const child of state.anchors.filter((c) => c.parentId === a.id)) {
      el.appendChild(renderChip(child, 1));
    }
  }
  const add = document.createElement("button");
  add.className = "anchor-add";
  add.textContent = "+ Add folder";
  add.addEventListener("click", addFolder);
  el.appendChild(add);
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
  render();
  emitChange();
}
