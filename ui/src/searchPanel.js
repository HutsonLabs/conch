// ⌘⇧F project-wide search. The DOM half: quickopen.js's overlay shape (same
// .modal-overlay class, so keys.js stands down) with a query input, the three
// mode toggles (case / whole word / regex — persisted in settings.js), and
// results grouped by file. The Rust content_search command does the matching;
// projectSearch.js holds the pure query/grouping/messaging logic this renders.
import { invoke } from "./tauri.js";
import { activePath, activeConn } from "./anchors.js";
import { openInEditor } from "./editor.js";
import { getSetting, setSettings } from "./settings.js";
import { searchArgs, groupResults, capMessage, highlightSegments } from "./projectSearch.js";

const DEBOUNCE_MS = 200;

let overlay = null; // non-null exactly while the panel is open
let inputEl, listEl, statusEl;
let groups = []; // per-file groups, each match carrying its flat `index`
let flat = []; // flat match list, ↑/↓ order
let sel = 0;
let searchTimer = null;
let seq = 0; // search generation, so a slow reply can't overwrite a fast one

export function closeProjectSearch() {
  if (!overlay) return;
  clearTimeout(searchTimer);
  searchTimer = null;
  overlay.remove();
  overlay = null;
}

// The three toggles, keyed by their settings.js name. Flipping one re-runs
// the current query immediately — a debounce there would just feel broken.
const TOGGLES = [
  { key: "searchCaseSensitive", label: "Aa", title: "Match case" },
  { key: "searchWholeWord", label: "ab", title: "Whole word" },
  { key: "searchRegex", label: ".*", title: "Regular expression" },
];

function toggleButton({ key, label, title }) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "psearch-toggle" + (getSetting(key) ? " on" : "");
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute("aria-pressed", String(!!getSetting(key)));
  // mousedown + preventDefault keeps focus in the input, same as the rows.
  btn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const on = !getSetting(key);
    setSettings({ [key]: on });
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
    clearTimeout(searchTimer);
    searchTimer = null;
    search(inputEl.value);
  });
  return btn;
}

function matchRow(m) {
  const row = document.createElement("div");
  row.className = "psearch-match" + (m.index === sel ? " sel" : "");
  const num = document.createElement("span");
  num.className = "psearch-line";
  num.textContent = m.lineNumber;
  const text = document.createElement("span");
  text.className = "psearch-text";
  for (const seg of highlightSegments(m.lineText, m.ranges)) {
    if (!seg.hit) {
      text.appendChild(document.createTextNode(seg.text));
    } else {
      const em = document.createElement("span");
      em.className = "psearch-hit";
      em.textContent = seg.text;
      text.appendChild(em);
    }
  }
  row.append(num, text);
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(m.index);
  });
  return row;
}

function render(message) {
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
    frags.push(head, ...g.matches.map(matchRow));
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
  const m = flat[i];
  if (!m) return;
  const root = activePath();
  closeProjectSearch();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  // The { line } locate lands the caret on the hit's line once the file text
  // is in hand (editor.js resolveCaret) — no offsets needed here.
  openInEditor(`${root}/${m.path}`, undefined, { line: m.lineNumber });
}

async function search(query) {
  const root = activePath();
  const gen = ++seq;
  if (!root || !query) {
    groups = [];
    flat = [];
    sel = 0;
    if (overlay) render("");
    return;
  }
  const opts = {
    caseSensitive: getSetting("searchCaseSensitive"),
    wholeWord: getSetting("searchWholeWord"),
    regex: getSetting("searchRegex"),
  };
  let reply;
  try {
    reply = await invoke("content_search", searchArgs(root, query, opts, activeConn()));
  } catch (err) {
    if (gen !== seq || !overlay) return;
    groups = [];
    flat = [];
    sel = 0;
    render(String(err)); // "bad pattern: …" mid-typing a regex, mostly
    return;
  }
  if (gen !== seq || !overlay) return; // superseded, or the panel closed
  flat = reply.matches;
  groups = groupResults(reply.matches);
  sel = 0;
  render(capMessage(reply.matches.length, reply.capped));
}

function onInput() {
  clearTimeout(searchTimer);
  const q = inputEl.value;
  searchTimer = setTimeout(() => {
    searchTimer = null;
    search(q);
  }, DEBOUNCE_MS);
}

function onKey(e) {
  // The panel owns the keyboard while it's up (same contract as quickopen).
  e.stopPropagation();
  if (e.key === "Escape") {
    e.preventDefault();
    closeProjectSearch();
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

/// Open the panel (or, if it's already up, just re-focus the input).
export function openProjectSearch() {
  if (overlay) return inputEl.focus();
  overlay = document.createElement("div");
  overlay.className = "modal-overlay qopen-overlay";

  const panel = document.createElement("div");
  panel.className = "qopen psearch";
  const inputRow = document.createElement("div");
  inputRow.className = "psearch-inputrow";
  inputEl = document.createElement("input");
  inputEl.className = "qopen-input psearch-input";
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = activePath() ? "Search in project…" : "No workspace open";
  inputEl.disabled = !activePath();
  inputRow.append(inputEl, ...TOGGLES.map(toggleButton));
  listEl = document.createElement("div");
  listEl.className = "qopen-list psearch-list";
  statusEl = document.createElement("div");
  statusEl.className = "qopen-empty psearch-status";
  statusEl.hidden = true;
  panel.append(inputRow, listEl, statusEl);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", onInput);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeProjectSearch();
  });

  groups = [];
  flat = [];
  sel = 0;
  document.body.appendChild(overlay);
  render(activePath() ? "" : "add a folder first");
  inputEl.focus();
}
