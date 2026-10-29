// "Search Claude Sessions" — a ⌘⇧P row: full-text search over what the user
// and the assistant said in the current project's Claude Code sessions. A
// hit opens the session's transcript (preview.js → claudeLogView.js) at the
// turn.
//
// The logs are ~/.claude/projects/<slug>/*.jsonl on this machine (claudeLog.js
// says how the CLI names the directory), read with the plain file reads every
// file uses — fs_list for the directory, fs_read_head for each log, so a long
// session's first 12 MB is searched rather than none of it. Parsed once per
// file and kept until the file changes (its mtime), so a second search costs
// no reads. Matching and snippets are claudeLog.js's (pure, bun-tested); this
// is the overlay, in quickopen.js's shape (the same .modal-overlay class, so
// keys.js stands down while it's up).
//
// Read-only: it reads logs and opens them in a viewer, nothing more.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { activeAnchor } from "./anchors.js";
import { openClaudeLogAt, readClaudeLog } from "./editor.js";
import { parseClaudeLog, projectSlug, searchLogs } from "./claudeLog.js";

/// Logs read at once while loading.
const READERS = 4;
const TYPE_MS = 120;

/// path -> { mtime, log } across opens.
const cache = new Map();

let overlay = null;
let inputEl, listEl, statusEl;
let logs = []; // [{ path, log }] for the project in front
let shown = [];
let sel = 0;
let typeTimer = null;
let loading = null; // a note while the logs are still being read
let openSeq = 0;

export function closeClaudeLogSearch() {
  if (!overlay) return;
  clearTimeout(typeTimer);
  overlay.remove();
  overlay = null;
  inputEl = listEl = statusEl = null;
  logs = [];
  shown = [];
  openSeq++;
}

/// "14:02" today, "Sep 30" before.
function whenLabel(at) {
  const d = at ? new Date(at) : null;
  if (!d || Number.isNaN(d.getTime())) return "";
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/// The snippet with its matched words in <mark>, built as nodes (no markup
/// from the log ever reaches innerHTML).
function snippetEl({ text, marks }) {
  const box = div("clsearch-snippet");
  let at = 0;
  for (const [a, b] of marks) {
    if (a < at) continue;
    box.append(text.slice(at, a), el("mark", "", text.slice(a, b)));
    at = b;
  }
  box.append(text.slice(at));
  return box;
}

function row(hit, i) {
  const r = div("clsearch-row" + (i === sel ? " sel" : ""));
  const top = div("clsearch-top");
  top.append(
    el("span", "clsearch-title", hit.title ?? hit.sessionId ?? "session"),
    el("span", "clsearch-who", hit.role === "user" ? "you" : "claude"),
    el("span", "clsearch-when", whenLabel(hit.at)),
  );
  r.append(top, snippetEl(hit.snippet));
  r.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    sel = i;
    choose();
  });
  return r;
}

function render(message) {
  if (!listEl) return;
  listEl.replaceChildren(...shown.map(row));
  const note = message ?? loading ?? "";
  statusEl.textContent = note;
  statusEl.hidden = !note;
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function refilter() {
  if (!inputEl) return;
  const q = inputEl.value;
  shown = searchLogs(logs, q);
  sel = 0;
  if (!q.trim()) return render(logs.length || loading ? "" : "No Claude Code sessions in this project yet.");
  render(shown.length ? "" : loading ?? "Nothing said in this project's sessions matches every word.");
}

function choose() {
  const hit = shown[sel];
  if (!hit) return;
  closeClaudeLogSearch();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  openClaudeLogAt(hit.path, hit.n);
}

function move(delta) {
  if (!shown.length) return;
  sel = (sel + delta + shown.length) % shown.length;
  render();
}

function onKey(ev) {
  ev.stopPropagation(); // the overlay owns the keyboard while it is up
  if (ev.key === "Escape") {
    ev.preventDefault();
    closeClaudeLogSearch();
  } else if (ev.key === "ArrowDown" || (ev.key === "n" && ev.ctrlKey)) {
    ev.preventDefault();
    move(1);
  } else if (ev.key === "ArrowUp" || (ev.key === "p" && ev.ctrlKey)) {
    ev.preventDefault();
    move(-1);
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    choose();
  }
}

/// Read the project's logs into `logs`, repainting as they arrive.
async function load(seq, dir) {
  let listing;
  try {
    listing = await invoke("fs_list", { path: dir, includeIgnored: true, sort: "mtime" });
  } catch {
    listing = { entries: [] }; // no directory: the CLI never ran here
  }
  const files = (listing.entries ?? []).filter((e) => !e.isDir && e.name.endsWith(".jsonl"));
  let done = 0;
  const queue = [...files];
  const reader = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const path = `${dir}/${f.name}`;
      let hit = cache.get(path);
      if (!hit || hit.mtime !== f.mtime) {
        try {
          hit = { mtime: f.mtime, log: parseClaudeLog((await readClaudeLog(path)).text) };
          cache.set(path, hit);
        } catch {
          hit = null; // unreadable: left out, not fatal
        }
      }
      if (seq !== openSeq) return;
      if (hit) logs.push({ path, log: hit.log });
      done++;
      loading = done < files.length ? `Reading sessions… ${done} of ${files.length}` : null;
      clearTimeout(typeTimer);
      typeTimer = setTimeout(refilter, TYPE_MS);
    }
  };
  loading = files.length ? `Reading sessions… 0 of ${files.length}` : null;
  refilter();
  await Promise.all(Array.from({ length: READERS }, reader));
  if (seq === openSeq) {
    loading = null;
    refilter();
  }
}

/// Open the overlay over the active project's sessions (or re-focus it).
export async function openClaudeLogSearch() {
  if (overlay) return inputEl.focus();
  const seq = ++openSeq;
  overlay = div("modal-overlay qopen-overlay");
  const panel = div("qopen clsearch");
  const inputRow = div("psearch-inputrow");
  inputEl = el("input", "qopen-input");
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = "Search what was said in this project's Claude sessions…";
  inputRow.appendChild(inputEl);
  listEl = div("qopen-list clsearch-list");
  statusEl = div("qopen-empty");
  const foot = div("cmdp-foot");
  foot.append(el("span", "cmdp-hint", "↩ open the transcript at that turn"), el("span", "cmdp-hint", "every word must match"));
  panel.append(inputRow, listEl, statusEl, foot);
  overlay.appendChild(panel);
  inputEl.addEventListener("input", () => {
    clearTimeout(typeTimer);
    typeTimer = setTimeout(refilter, TYPE_MS);
  });
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (ev) => {
    if (ev.target === overlay) closeClaudeLogSearch();
  });
  document.body.appendChild(overlay);
  inputEl.focus();

  const anchor = activeAnchor();
  if (!anchor?.path) return render("Open a project first.");
  // The logs are this machine's; a server's sessions are on the server.
  if (anchor.connection) return render("Claude session search reads this machine's sessions; this project is on a server.");
  let home;
  try {
    home = await invoke("resolve_local_dir", { path: "~" });
  } catch (e) {
    return render(`Couldn't find the home directory: ${e}`);
  }
  if (seq !== openSeq) return;
  logs = [];
  await load(seq, `${home}/.claude/projects/${projectSlug(anchor.path)}`);
}
