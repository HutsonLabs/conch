// Search All Terminals (#27) — the panel. termSearch.js has the matching;
// terminals.js hands over the shells (searchSources) and shows a result
// (revealInShell). The overlay is the ⌘⇧F panel's shape and styling
// (searchPanel.js: .modal-overlay, so keys.js stands down while it's up), the
// toggles are the ⌘F bar's own (findBar.js TOGGLES — the same three settings,
// so "Aa" here is "Aa" there), and the results are grouped by tab instead of
// by file.
//
// Opened from the command palette — no chord: ⌥⌘F, the issue's pick, is
// already Filter output over a terminal block and the editor find bar's
// replace row (keys.js), and ⌘⇧F stays project file search.
import { getSetting, setSettings } from "./settings.js";
import { TOGGLES } from "./findBar.js";
import { searchTerminals, navTarget, clipPreview, resultLabel } from "./termSearch.js";
import { searchSources, revealInShell } from "./terminals.js";
import { setActiveAnchor, anchorsSettled } from "./anchors.js";
import { el, div } from "./dom.js";

const DEBOUNCE_MS = 150;

let overlay = null; // non-null exactly while the panel is open
let inputEl, listEl, statusEl;
let result = null; // the last searchTerminals answer
let flat = []; // its matches in ↑/↓ order, each with its group
let terms = new Map(); // termId -> xterm, from the sources that answer was cut from
let sel = 0;
let timer = null;

export function closeTerminalSearch() {
  if (!overlay) return;
  clearTimeout(timer);
  timer = null;
  overlay.remove();
  overlay = null;
}

const opts = () => ({
  regex: !!getSetting("findRegex"),
  caseSensitive: !!getSetting("findCase"),
  wholeWord: !!getSetting("findWord"),
});

function toggleButton({ setting, label, title }) {
  const b = el("button", "psearch-toggle" + (getSetting(setting) ? " on" : ""), label);
  b.type = "button";
  b.title = title.replace(/ \(.*\)$/, ""); // the ⌥⌘ letters are the find bar's
  b.setAttribute("aria-pressed", String(!!getSetting(setting)));
  b.addEventListener("mousedown", (e) => {
    e.preventDefault(); // keep the caret in the input
    const on = !getSetting(setting);
    setSettings({ [setting]: on });
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
    run();
  });
  return b;
}

function matchRow(m) {
  const row = div("psearch-match" + (m.index === sel ? " sel" : ""));
  row.setAttribute("role", "option");
  const pane = el("span", "psearch-line", m.pane ?? "");
  const text = el("span", "psearch-text");
  const p = clipPreview(m.text, m.hits);
  let at = 0;
  for (const [a, b] of p.hits) {
    if (a > at) text.append(p.text.slice(at, a));
    text.append(el("span", "psearch-hit", p.text.slice(a, b)));
    at = b;
  }
  if (at < p.text.length) text.append(p.text.slice(at));
  row.append(pane, text);
  row.addEventListener("mousedown", (e) => {
    e.preventDefault();
    choose(m.index);
  });
  return row;
}

function render() {
  const frags = [];
  for (const g of result?.groups ?? []) {
    const head = div("psearch-file");
    head.append(el("span", "qopen-name", g.title));
    if (g.project) head.append(el("span", "qopen-dir", g.project));
    frags.push(head, ...g.matches.map(matchRow));
  }
  listEl.replaceChildren(...frags);
  const msg = !inputEl.value ? "" : result?.error ? result.error : resultLabel(result);
  statusEl.textContent = msg;
  statusEl.hidden = !msg;
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function run() {
  clearTimeout(timer);
  timer = null;
  if (!overlay) return;
  const sources = searchSources();
  terms = new Map(sources.map((s) => [s.termId, s.term]));
  result = searchTerminals(sources, inputEl.value, opts());
  inputEl.classList.toggle("nomatch", !!result.error);
  flat = result.groups.flatMap((g) => g.matches.map((m) => ({ m, g })));
  sel = 0;
  render();
}

function move(delta) {
  if (!flat.length) return;
  sel = (sel + delta + flat.length) % flat.length;
  const rows = listEl.querySelectorAll(".psearch-match");
  for (const r of rows) r.classList.remove("sel");
  rows[sel]?.classList.add("sel");
  rows[sel]?.scrollIntoView({ block: "nearest" });
}

/// Go to a result: a parked workspace is switched to first (its tabs come
/// back as they were, scrollback and all), then the terminal panel is shown
/// and the shell scrolled to the line.
async function choose(i) {
  const hit = flat[i];
  if (!hit) return;
  const term = terms.get(hit.m.termId);
  closeTerminalSearch();
  if (!hit.g.live && hit.g.anchorId) {
    setActiveAnchor(hit.g.anchorId);
    await anchorsSettled();
  }
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  revealInShell(navTarget(hit.m, { cols: term?.cols ?? 0 }));
}

function onKey(e) {
  // The panel owns the keyboard while it's up (same contract as ⌘⇧F's).
  e.stopPropagation();
  if (e.key === "Escape") {
    e.preventDefault();
    closeTerminalSearch();
  } else if (e.key === "ArrowDown" || (e.key === "n" && e.ctrlKey)) {
    e.preventDefault();
    move(1);
  } else if (e.key === "ArrowUp" || (e.key === "p" && e.ctrlKey)) {
    e.preventDefault();
    move(-1);
  } else if (e.key === "Enter") {
    e.preventDefault();
    if (timer) run(); // answer the query on screen, not the one before it
    choose(sel);
  }
}

/// Open the panel (or, if it's already up, re-focus the input).
export function openTerminalSearch() {
  if (overlay) return inputEl.focus();
  overlay = div("modal-overlay qopen-overlay");
  const panel = div("qopen psearch tsearch");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Search all terminals");
  const inputRow = div("psearch-inputrow");
  inputEl = el("input", "qopen-input psearch-input");
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = "Search all terminals…";
  inputEl.setAttribute("aria-label", "Search all terminals");
  inputRow.append(inputEl, ...TOGGLES.map(toggleButton));
  listEl = div("qopen-list psearch-list");
  listEl.setAttribute("role", "listbox");
  statusEl = div("qopen-empty psearch-status");
  statusEl.hidden = true;
  panel.append(inputRow, listEl, statusEl);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, DEBOUNCE_MS);
  });
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeTerminalSearch();
  });

  result = null;
  flat = [];
  sel = 0;
  document.body.appendChild(overlay);
  render();
  inputEl.focus();
}

/// Claim the palette's `terminal-search-open` event (keys.js sends it, so the
/// keymap doesn't load this graph). Called once, from main.js.
export function initTerminalSearch() {
  window.addEventListener("terminal-search-open", () => openTerminalSearch());
}
