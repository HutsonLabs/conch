// ⇧F12 references panel. The same overlay shape as quick open and project
// search (.modal-overlay + .qopen, so keys.js stands down while it's up), but
// it opens with its results already in hand: the list is a language server's
// answer, not a query the user refines. That's the whole reason it isn't
// folded into the ⌘⇧F panel — there's nothing to type.
//
// Preview lines come from reading each hit's file (capped, deduplicated) —
// textDocument/references returns positions and no text. A file that fails to
// read still lists its hits, just without previews; that's strictly better
// than dropping locations the server was sure about.
import { invoke } from "./tauri.js";
import { groupReferences, previewLine, hitRange, refsSummary } from "./refs.js";

// Reading every file a widely-used symbol appears in would be a hundred round
// trips for a list nobody scrolls to the end of. The hits are all still
// listed; only the previews stop.
const PREVIEW_FILE_CAP = 60;

let overlay = null; // non-null exactly while the panel is open
let listEl, statusEl;
let groups = [];
let flat = [];
let sel = 0;
let onOpen = null;

export function closeReferences() {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  onOpen = null;
}

/// Read each file once and hand back path → text. Failures are simply absent
/// from the map (deleted, unreadable, or past the cap).
async function readFiles(paths, conn) {
  const texts = new Map();
  await Promise.all(paths.slice(0, PREVIEW_FILE_CAP).map(async (path) => {
    try {
      texts.set(path, await invoke("fs_read_text", { path, conn }));
    } catch {
      /* no preview for this file */
    }
  }));
  return texts;
}

function hitRow(hit, text) {
  const row = document.createElement("div");
  row.className = "psearch-match" + (hit.index === sel ? " sel" : "");
  const num = document.createElement("span");
  num.className = "psearch-line";
  num.textContent = hit.line + 1;
  const body = document.createElement("span");
  body.className = "psearch-text";
  const line = text === undefined ? "" : previewLine(text, hit.line);
  if (line) {
    // The preview keeps its leading indentation trimmed for density, so the
    // highlight offsets shift by however much came off the front.
    const lead = line.length - line.trimStart().length;
    const [from, to] = hitRange(hit, line);
    const shown = line.slice(lead);
    const s = Math.max(0, from - lead);
    const e = Math.max(s, to - lead);
    body.appendChild(document.createTextNode(shown.slice(0, s)));
    const em = document.createElement("span");
    em.className = "psearch-hit";
    em.textContent = shown.slice(s, e);
    body.appendChild(em);
    body.appendChild(document.createTextNode(shown.slice(e)));
  } else {
    body.className += " refs-nopreview";
    body.textContent = `column ${hit.character + 1}`;
  }
  row.append(num, body);
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(hit.index);
  });
  return row;
}

function render(texts, message) {
  const frags = [];
  for (const g of groups) {
    const head = document.createElement("div");
    head.className = "psearch-file";
    const cut = g.path.lastIndexOf("/");
    const name = document.createElement("span");
    name.className = "qopen-name";
    name.textContent = g.path.slice(cut + 1);
    head.appendChild(name);
    if (cut > 0) {
      const dir = document.createElement("span");
      dir.className = "qopen-dir";
      dir.textContent = g.path.slice(0, cut);
      head.appendChild(dir);
    }
    const count = document.createElement("span");
    count.className = "refs-count";
    count.textContent = g.hits.length;
    head.appendChild(count);
    frags.push(head, ...g.hits.map((h) => hitRow(h, texts.get(g.path))));
  }
  listEl.replaceChildren(...frags);
  statusEl.textContent = message;
  statusEl.hidden = !message;
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  if (!flat.length) return;
  sel = (sel + delta + flat.length) % flat.length;
  for (const el of listEl.querySelectorAll(".psearch-match.sel")) el.classList.remove("sel");
  const rows = listEl.querySelectorAll(".psearch-match");
  rows[sel]?.classList.add("sel");
  rows[sel]?.scrollIntoView({ block: "nearest" });
}

function choose(i) {
  const hit = flat[i];
  if (!hit) return;
  const open = onOpen;
  closeReferences();
  open?.(hit);
}

function onKey(e) {
  // The panel owns the keyboard while it's up (same contract as quickopen).
  e.stopPropagation();
  if (e.key === "Escape") {
    e.preventDefault();
    closeReferences();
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

/// Show the references to `symbol`. `hits` is the normalized location list,
/// `conn` the anchor's SSH connection (null local), and `open(hit)` is what a
/// chosen row does — editor.js passes its own jump, so this module never
/// imports the editor back.
export async function openReferences({ symbol, hits, conn, open }) {
  closeReferences();
  onOpen = open;
  groups = groupReferences(hits);
  flat = groups.flatMap((g) => g.hits);
  sel = 0;

  overlay = document.createElement("div");
  overlay.className = "modal-overlay qopen-overlay";
  const panel = document.createElement("div");
  panel.className = "qopen psearch refs";
  panel.tabIndex = -1;
  const title = document.createElement("div");
  title.className = "refs-title";
  title.textContent = `References to ${symbol}`;
  listEl = document.createElement("div");
  listEl.className = "qopen-list psearch-list";
  statusEl = document.createElement("div");
  statusEl.className = "qopen-empty psearch-status";
  panel.append(title, listEl, statusEl);
  overlay.appendChild(panel);
  panel.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeReferences();
  });
  document.body.appendChild(overlay);
  panel.focus();

  const summary = refsSummary(symbol, groups);
  render(new Map(), summary);

  // Previews land in a second pass so the list is usable immediately — the
  // panel is already interactive while the files are being read.
  const opened = overlay;
  const texts = await readFiles(groups.map((g) => g.path), conn);
  if (overlay !== opened) return; // closed, or superseded by another lookup
  render(texts, summary);
}
