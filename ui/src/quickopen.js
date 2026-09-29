// ⌘O quick open (⌘P until 26.9.18, which gave ⌘P to the project picker).
// The editor holds one file at a time (openInEditor replaces it wholesale),
// and until now the only way to reach another one was clicking it in the
// tree — which means knowing where it lives.
//
// No new backend: this is the Rust fs_search command (the same bounded,
// SSH-aware fuzzy walk over the anchor's files) with a list in
// front of it. An empty query lists the tree, shortest paths first, so the
// palette is also a browse surface.
import { invoke } from "./tauri.js";
import { activePath, activeConn } from "./anchors.js";
import { openInEditor } from "./editor.js";

const MAX_ROWS = 40;
const DEBOUNCE_MS = 90;

let overlay = null; // non-null exactly while the palette is open
let listEl, inputEl, emptyEl;
let rows = []; // the repo-relative paths currently shown
let sel = 0;
let searchTimer = null;
let seq = 0; // search generation, so a slow reply can't overwrite a fast one

export function closeQuickOpen() {
  if (!overlay) return;
  clearTimeout(searchTimer);
  searchTimer = null;
  overlay.remove();
  overlay = null;
}

/// Split a path into its directory and basename so the name can lead and the
/// directory recede — the same shape the git view's rows use.
function rowFor(rel, i) {
  const cut = rel.lastIndexOf("/");
  const row = document.createElement("div");
  row.className = "qopen-item" + (i === sel ? " sel" : "");
  const name = document.createElement("span");
  name.className = "qopen-name";
  name.textContent = rel.slice(cut + 1);
  row.appendChild(name);
  if (cut > 0) {
    const dir = document.createElement("span");
    dir.className = "qopen-dir";
    dir.textContent = rel.slice(0, cut);
    row.appendChild(dir);
  }
  // mousedown, not click: the input's blur would otherwise close the palette
  // before the click landed.
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(i);
  });
  return row;
}

function render() {
  listEl.replaceChildren(...rows.map(rowFor));
  emptyEl.hidden = rows.length > 0;
  listEl.children[sel]?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  if (!rows.length) return;
  sel = (sel + delta + rows.length) % rows.length;
  render();
}

function choose(i) {
  const rel = rows[i];
  if (!rel) return;
  const root = activePath();
  closeQuickOpen();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  openInEditor(`${root}/${rel}`);
}

async function search(query) {
  const root = activePath();
  const gen = ++seq;
  let hits = [];
  if (root) {
    hits = await invoke("fs_search", { root, query, conn: activeConn() }).catch(() => []);
  }
  if (gen !== seq || !overlay) return; // superseded, or the palette closed
  rows = hits.slice(0, MAX_ROWS);
  sel = 0;
  render();
}

function onInput() {
  clearTimeout(searchTimer);
  const q = inputEl.value.trim();
  searchTimer = setTimeout(() => {
    searchTimer = null;
    search(q);
  }, DEBOUNCE_MS);
}

function onKey(e) {
  // The palette owns the keyboard while it's up — nothing here should also
  // reach the global layer or whatever was focused underneath.
  e.stopPropagation();
  if (e.key === "Escape") {
    e.preventDefault();
    closeQuickOpen();
  } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    choose(sel);
  }
}

/// Open the palette (or, if it's already up, just re-focus it). Carries the
/// .modal-overlay class so keys.js stands down while it's on screen.
export function openQuickOpen() {
  if (overlay) return inputEl.focus();
  overlay = document.createElement("div");
  overlay.className = "modal-overlay qopen-overlay";

  const panel = document.createElement("div");
  panel.className = "qopen";
  inputEl = document.createElement("input");
  inputEl.className = "qopen-input";
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = activePath() ? "Go to file…" : "No project open";
  inputEl.disabled = !activePath();
  listEl = document.createElement("div");
  listEl.className = "qopen-list";
  emptyEl = document.createElement("div");
  emptyEl.className = "qopen-empty";
  emptyEl.textContent = activePath() ? "no matching files" : "add a folder first";
  panel.append(inputEl, listEl, emptyEl);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", onInput);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeQuickOpen();
  });

  rows = [];
  sel = 0;
  document.body.appendChild(overlay);
  render();
  inputEl.focus();
  if (activePath()) search(""); // open on the tree rather than on nothing
}
