// ⌘⇧F project-wide search. The DOM half: quickopen.js's overlay shape (same
// .modal-overlay class, so keys.js stands down) with a query input, the three
// mode toggles (case / whole word / regex — persisted in settings.js), and
// results grouped by file. The Rust content_search command does the matching;
// projectSearch.js holds the pure query/grouping/messaging logic this renders.
import { invoke } from "./tauri.js";
import { activePath, activeConn } from "./anchors.js";
import { openInEditor, rewriteFileText } from "./editor.js";
import { getSetting, setSettings } from "./settings.js";
import {
  searchArgs, groupResults, capMessage, highlightSegments,
  replaceInText, replacePlan, replaceSummary,
} from "./projectSearch.js";
import { confirmDialog, toast } from "./toast.js";

const DEBOUNCE_MS = 200;

let overlay = null; // non-null exactly while the panel is open
let inputEl, listEl, statusEl, replaceEl, replaceBtn, bufferBtn;
let replacing = false; // one replace at a time; the button is disabled meanwhile
let groups = []; // per-file groups, each match carrying its flat `index`
let flat = []; // flat match list, ↑/↓ order
let capped = false; // the backend stopped at its cap
let lastQuery = ""; // the query `flat` answers (the input may be ahead of it)
let sel = 0;
let searchTimer = null;
let seq = 0; // search generation, so a slow reply can't overwrite a fast one

export function closeProjectSearch() {
  if (!overlay) return;
  clearTimeout(searchTimer);
  searchTimer = null;
  overlay.remove();
  overlay = null;
  replaceEl = null;
  replaceBtn = null;
  bufferBtn = null;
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
  if (replaceBtn) replaceBtn.disabled = replacing || !flat.length;
  if (bufferBtn) bufferBtn.disabled = !flat.length;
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
  capped = !!reply.capped;
  lastQuery = query;
  groups = groupResults(reply.matches);
  sel = 0;
  render(capMessage(reply.matches.length, reply.capped));
}

/// Replace every match currently listed. Confirmed first: this is the one
/// action in the panel that writes to files the user hasn't looked at, and it
/// can touch dozens of them.
///
/// Each file is re-read (or taken from its open buffer) and checked line by
/// line against what the search matched — projectSearch.js skips anything that
/// moved, and the count of what was skipped is reported rather than swallowed.
async function replaceAll() {
  if (replacing || !flat.length) return;
  const root = activePath();
  if (!root) return;
  const replacement = replaceEl?.value ?? "";
  const plan = replacePlan(flat);
  const matchCount = flat.length;

  const ok = await confirmDialog({
    title: `Replace ${matchCount} ${matchCount === 1 ? "match" : "matches"}?`,
    body: `In ${plan.length} ${plan.length === 1 ? "file" : "files"}. ` +
      (replacement ? `Every match becomes "${replacement}".` : "Every match is deleted.") +
      " Files open in the editor change in their tabs, so \u2318Z undoes those.",
    confirmLabel: "Replace all",
    danger: true,
  });
  if (!ok || !overlay) return;

  replacing = true;
  if (replaceBtn) replaceBtn.disabled = true;
  const conn = activeConn();
  let applied = 0;
  let skipped = 0;
  let touched = 0;
  const failed = [];
  for (const file of plan) {
    const path = `${root}/${file.path}`;
    try {
      const r = await rewriteFileText(path, conn, (text) =>
        replaceInText(text, file.edits, replacement));
      applied += r.applied;
      skipped += r.skipped;
      if (r.applied) touched++;
    } catch (e) {
      failed.push(`${file.path}: ${e}`);
    }
  }
  replacing = false;

  if (failed.length) toast(`Some files couldn't be written — ${failed[0]}`, "err");
  const summary = replaceSummary(touched, applied, skipped);
  if (!overlay) {
    toast(summary, skipped || failed.length ? "err" : "ok");
    return;
  }
  // The listed matches are now stale by construction — re-run so the panel
  // shows what is actually left rather than what used to be there.
  await search(inputEl.value);
  if (overlay) render(summary);
}

/// ⌘↩: every result as one editable buffer (searchMulti.js), in an editor
/// tab. The panel's own results are what it's cut from — a pending debounce
/// is flushed first so the buffer answers the query on screen.
async function openAsBuffer() {
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
    await search(inputEl.value);
  }
  const root = activePath();
  if (!root || !flat.length || !overlay) return;
  const args = {
    root,
    conn: activeConn() ?? null,
    query: lastQuery,
    opts: {
      caseSensitive: getSetting("searchCaseSensitive"),
      wholeWord: getSetting("searchWholeWord"),
      regex: getSetting("searchRegex"),
    },
    matches: flat,
    capped,
    replacement: replaceEl?.value || null,
  };
  closeProjectSearch();
  try {
    // Loaded on first use: the multibuffer (and its excerpt view) is only
    // ever reached from here, so boot doesn't parse it.
    const { openSearchBuffer } = await import("./searchMulti.js");
    await openSearchBuffer(args);
  } catch (e) {
    toast(`Couldn't open the results as a buffer — ${e}`, "err");
  }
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
  } else if (e.key === "Enter" && e.metaKey) {
    e.preventDefault();
    openAsBuffer();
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
  inputEl.placeholder = activePath() ? "Search in project…" : "No project open";
  inputEl.disabled = !activePath();
  inputRow.append(inputEl, ...TOGGLES.map(toggleButton));
  // The replace row sits under the query, and does nothing until there are
  // results to act on — an enabled "Replace all" with no matches behind it is
  // a button that reads as broken.
  const replaceRow = document.createElement("div");
  replaceRow.className = "psearch-inputrow psearch-replacerow";
  replaceEl = document.createElement("input");
  replaceEl.className = "qopen-input psearch-input";
  replaceEl.type = "text";
  replaceEl.spellcheck = false;
  replaceEl.autocapitalize = "off";
  replaceEl.placeholder = "Replace with…";
  replaceEl.disabled = !activePath();
  replaceBtn = document.createElement("button");
  replaceBtn.type = "button";
  replaceBtn.className = "psearch-replaceall";
  replaceBtn.textContent = "Replace all";
  replaceBtn.disabled = true;
  replaceBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    replaceAll();
  });
  // Every result as one editable buffer — the review-then-save alternative
  // to Replace all writing straight to disk.
  bufferBtn = document.createElement("button");
  bufferBtn.type = "button";
  bufferBtn.className = "psearch-replaceall";
  bufferBtn.textContent = "Open as buffer ⌘↩";
  bufferBtn.title = "Open every result as one editable buffer — edit, then ⌘S writes the files";
  bufferBtn.disabled = true;
  bufferBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    openAsBuffer();
  });
  replaceRow.append(replaceEl, bufferBtn, replaceBtn);
  replaceEl.addEventListener("keydown", onKey);

  listEl = document.createElement("div");
  listEl.className = "qopen-list psearch-list";
  statusEl = document.createElement("div");
  statusEl.className = "qopen-empty psearch-status";
  statusEl.hidden = true;
  panel.append(inputRow, replaceRow, listEl, statusEl);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", onInput);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeProjectSearch();
  });

  groups = [];
  flat = [];
  capped = false;
  sel = 0;
  document.body.appendChild(overlay);
  render(activePath() ? "" : "add a folder first");
  inputEl.focus();
}
