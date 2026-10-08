// ⌘⇧F results as one editable buffer (#8). From the search panel, ⌘↩ opens
// every result as an excerpt — the matching lines with a little context,
// merged where they overlap — in a single editor tab, where they can be
// typed into, multi-cursored (⌘D), and replaced in place (⌘⌥↩). ⌘S writes
// every file the edits touched; ⌥↩ opens the file at the excerpt under the
// caret.
//
// The parts: excerpts.js (pure: cut, map, plan the write), excerptView.js
// (the CodeMirror multibuffer), and editor.js's view tabs (the tab itself,
// plus readFileText / rewriteFileText — the same read and write routes the
// panel's own Replace all uses, so an open buffer is edited as a buffer and
// a remote file goes to its host). This file is only the search glue: the
// toolbar, the footer, the conflict bar and the keys.
//
// Saving is guarded the way the panel's replace is: each file is re-read at
// save time, and an edited excerpt is written only where its original text
// is still in the file (excerpts.js planFileWrite). A file that changed
// inside an edited excerpt isn't written; the conflict bar names it and
// offers the editor's two choices — reload those excerpts from disk, or
// keep mine and overwrite.
//
// The multibuffer is bound to the workspace (root + conn) it was opened in:
// its reads, writes and re-searches all carry that conn, and editor.js parks
// the tab with the workspace when you switch away.
import { invoke } from "./tauri.js";
import {
  openViewTab, findViewTab, updateViewTab, readFileText, rewriteFileText, openInEditor, editorLook,
} from "./editor.js";
import { createExcerptView } from "./excerptView.js";
import { matchRanges, buildExcerpts, planFileWrite, multibufferSummary } from "./excerpts.js";
import { searchArgs, groupResults } from "./projectSearch.js";
import { EDITOR_BINDINGS } from "./editorKeymap.js";
import { confirmDialog, toast } from "./toast.js";
import { parseConflict } from "./remoteSave.js";
import { el, div } from "./dom.js";
import { keymap, Prec } from "../vendor/codemirror/codemirror.js";

const CONTEXT = 2; // lines either side of a match
const READ_BATCH = 8; // files read at once — an SSH host is the slow case

// The editor's chords that make sense in a multibuffer. The ones that move or
// copy whole lines, fold, or open the file's own panels would reach across an
// excerpt's seam or into a file the buffer only shows a slice of.
const KEEP = new Set([
  "Mod-d", "Mod-Shift-l", "Mod-l", "Mod-Alt-ArrowUp", "Mod-Alt-ArrowDown", "Shift-Mod-k",
  "Mod-Enter", "Shift-Mod-Enter", "Mod-]", "Mod-[", "Mod-/", "Alt-A", "Shift-Mod-\\",
]);

/// The excerpts for one search: read every matched file (its open buffer if
/// it has one), drop matches whose line moved since the search, and cut.
async function buildFiles(root, conn, matches) {
  const groups = groupResults(matches);
  const files = new Array(groups.length).fill(null);
  let stale = 0;
  const failed = [];
  for (let i = 0; i < groups.length; i += READ_BATCH) {
    await Promise.all(groups.slice(i, i + READ_BATCH).map(async (g, k) => {
      const abs = `${root}/${g.path}`;
      let text;
      try {
        text = await readFileText(abs, conn);
      } catch (e) {
        failed.push(`${g.path}: ${e}`);
        return;
      }
      files[i + k] = fileSpec(g.path, abs, text, g.matches);
      stale += files[i + k].data.stale;
      if (!files[i + k].excerpts.length) files[i + k] = null;
    }));
  }
  return { files: files.filter(Boolean), stale, failed };
}

/// One file's spec for the view: excerpts around its matches, each match a
/// mark carrying the text it matched (replace-all only touches a mark whose
/// text still reads that way).
function fileSpec(path, abs, text, matches) {
  const { ranges, stale } = matchRanges(text, matches);
  const excerpts = buildExcerpts(text, ranges, { context: CONTEXT }).map((ex) => ({
    ...ex,
    marks: ex.ranges.map((r) => ({ from: r.from, to: r.to, class: "cm-mb-hit", data: ex.text.slice(r.from, r.to) })),
  }));
  return { path, base: text, excerpts, data: { abs, matches: ranges.length, stale } };
}

/// The file header: name, folder, match count, and what's happened to it.
function renderHeader(open) {
  return (file, ctx) => {
    const h = div("cm-mb-header");
    const cut = file.path.lastIndexOf("/");
    const name = el("span", "cm-mb-name", file.path.slice(cut + 1));
    name.title = `Open ${file.path}`;
    name.addEventListener("mousedown", (e) => {
      e.preventDefault();
      open(file.data.abs, 1);
    });
    h.appendChild(name);
    if (cut > 0) h.appendChild(el("span", "cm-mb-dir", file.path.slice(0, cut)));
    const n = file.data.matches;
    const bits = [`${n} ${n === 1 ? "match" : "matches"}`];
    if (ctx.dirty) bits.push("edited");
    h.appendChild(el("span", "cm-mb-meta", bits.join(" · ")));
    if (ctx.status?.conflict) h.appendChild(el("span", "cm-mb-flag", "changed on disk"));
    else if (ctx.status?.saved && !ctx.dirty) h.appendChild(el("span", "cm-mb-ok", "saved"));
    return h;
  };
}

/// Open (or refresh) the multibuffer for a search the panel already ran.
/// `search` = { root, conn, query, opts, matches, capped, replacement }.
export async function openSearchBuffer(search) {
  const key = `search:${search.conn ? JSON.stringify(search.conn) : ""}:${search.root}:${search.query}`;
  const existing = findViewTab(key);
  if (existing?.dirty) {
    // Its edits are the only copy; never rebuild under them.
    await openViewTab({ key });
    toast("That search is already open with unsaved edits — save or refresh it there");
    return existing;
  }
  const built = await buildFiles(search.root, search.conn, search.matches);
  if (existing) {
    existing.mb.load(search, built);
    await openViewTab({ key });
    return existing;
  }
  const mb = createSearchBuffer(search, built);
  const tab = await openViewTab({
    key,
    title: `Search: ${search.query}`,
    tooltip: `“${search.query}” in ${search.root}`,
    el: mb.el,
    mb,
    save: () => mb.save(),
    onShow: () => mb.shown(),
    onClose: () => mb.destroy(),
  });
  mb.attach(tab);
  return tab;
}

function createSearchBuffer(search, built) {
  let s = search; // the search this buffer shows (refresh replaces it)
  let tab = null;
  let saving = false;
  let stale = built.stale;
  let conflicted = []; // paths whose last save found them changed on disk
  let note = ""; // a one-off line the footer shows until the next edit

  const root = div("mb");
  // Toolbar: what was searched, and the replace row.
  const bar = div("mb-bar");
  const label = el("span", "mb-label", "Search");
  const query = el("span", "mb-query");
  const flags = el("span", "mb-flags");
  const replaceEl = el("input", "mb-replace");
  replaceEl.type = "text";
  replaceEl.spellcheck = false;
  replaceEl.autocapitalize = "off";
  replaceEl.placeholder = "Replace with…";
  replaceEl.setAttribute("aria-label", "Replace with");
  const replaceBtn = el("button", "mb-btn", "Replace all");
  replaceBtn.type = "button";
  replaceBtn.title = "Replace every match in this buffer (⌘⌥↩) — ⌘S writes the files";
  const refreshBtn = el("button", "mb-btn", "Refresh");
  refreshBtn.type = "button";
  refreshBtn.title = "Search again and rebuild the buffer";
  bar.append(label, query, flags, replaceEl, replaceBtn, refreshBtn);

  // The conflict bar: the editor's choices, for the files that changed.
  const conflictBar = div("mb-conflict");
  conflictBar.hidden = true;
  const conflictText = el("span", "conflict-text");
  const reloadBtn = el("button", "", "Reload from disk (discard my edits)");
  reloadBtn.type = "button";
  const keepBtn = el("button", "", "Keep mine (overwrite)");
  keepBtn.type = "button";
  conflictBar.append(conflictText, reloadBtn, keepBtn);

  const host = div("mb-host");
  const foot = div("mb-foot");
  const summary = el("span", "mb-summary");
  const hints = el("span", "mb-hints");
  foot.append(summary, hints);
  root.append(bar, conflictBar, host, foot);

  const openAt = async (abs, line, col = 1) => {
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
    await openInEditor(abs, undefined, { line, col });
  };

  const extensions = (files) => {
    const exts = [
      Prec.high(keymap.of([
        { key: "Mod-s", run: () => { save(); return true; } },
        { key: "Alt-Enter", run: () => { openCaret(); return true; } },
        { key: "Mod-Alt-Enter", run: () => { replaceAll(); return true; } },
      ])),
      keymap.of(EDITOR_BINDINGS.filter((b) => KEEP.has(b.key)).map(({ key, run }) => ({ key, run }))),
      editorLook.highlight(),
    ];
    // One document can only carry one language. When every file shares an
    // extension, use it; a mixed buffer is plain text rather than wrongly
    // highlighted.
    const exts0 = new Set(files.map((f) => f.path.slice(f.path.lastIndexOf(".") + 1)));
    const lang = exts0.size === 1 && files[0] ? editorLook.language(files[0].path) : null;
    if (lang) exts.push(lang);
    return exts;
  };

  const handle = createExcerptView({
    parent: host,
    files: built.files,
    extensions: extensions(built.files),
    theme: editorLook.theme,
    renderHeader: renderHeader(openAt),
    widgetKey: (file) => String(file.data?.matches ?? ""),
    onChange: () => paint(),
  });

  function paint() {
    const dirty = handle.dirtyPaths();
    const files = handle.files();
    query.textContent = s.query;
    flags.textContent = [
      s.opts?.caseSensitive && "Aa", s.opts?.wholeWord && "ab", s.opts?.regex && ".*",
    ].filter(Boolean).join(" ");
    const matches = files.reduce((n, f) => n + (f.data?.matches ?? 0), 0);
    summary.textContent = note || multibufferSummary({ matches, files: files.length, edited: dirty.length, stale }) +
      (s.capped ? " · showing the first matches only" : "");
    const n = dirty.length;
    hints.textContent = `⌘D add next match · ⌥↩ open file at excerpt · ⌘S ${n ? `saves ${n} ${n === 1 ? "file" : "files"}` : "saves"}`;
    replaceBtn.disabled = !handle.marks("cm-mb-hit").length;
    conflicted = conflicted.filter((p) => files.some((f) => f.path === p));
    conflictBar.hidden = !conflicted.length;
    if (conflicted.length) {
      const names = conflicted.slice(0, 3).join(", ") + (conflicted.length > 3 ? ` +${conflicted.length - 3}` : "");
      conflictText.textContent = `${conflicted.length === 1 ? "Changed" : `${conflicted.length} files changed`} on disk where you edited — ${names}`;
    }
    if (tab) {
      updateViewTab(tab, {
        dirty: n > 0,
        statusText: conflicted.length ? "changed on disk — reload or keep your edits" : n ? "editing…" : "saved",
        statusClass: conflicted.length ? "err" : n ? "" : "saved",
      });
    }
  }

  function openCaret() {
    const at = handle.locate();
    if (at) openAt(at.file.data.abs, at.line, at.col);
  }

  /// Replace every match the buffer still shows, as one undoable edit in the
  /// buffer — nothing touches a file until ⌘S. The replacement is literal,
  /// as in the panel (projectSearch.js says why).
  function replaceAll() {
    const value = replaceEl.value;
    const state = handle.view.state;
    const hits = handle.marks("cm-mb-hit").filter((m) => state.doc.sliceString(m.from, m.to) === m.data);
    if (!hits.length) {
      note = "nothing to replace";
      paint();
      return;
    }
    const changes = hits.map((m) => ({ from: m.from, to: m.to, insert: value }));
    handle.view.dispatch({ changes, userEvent: "input.replace" });
    const replaced = [];
    let delta = 0;
    for (const m of hits) {
      replaced.push({ from: m.from + delta, to: m.from + delta + value.length, class: "cm-mb-replaced" });
      delta += value.length - (m.to - m.from);
    }
    handle.addMarks(replaced);
    const files = new Set(hits.map((m) => handle.locate(m.from)?.path)).size;
    note = `replaced ${hits.length} ${hits.length === 1 ? "match" : "matches"} in ${files} ${files === 1 ? "file" : "files"} — ⌘S writes them`;
    paint();
    note = "";
  }

  /// Write every edited file (or just `only`). `force` is keep-mine.
  async function save({ force = false, only = null } = {}) {
    if (saving) return;
    const files = handle.files().filter((f) =>
      f.excerpts.some((e) => e.dirty) && (!only || only.includes(f.path)));
    if (!files.length) {
      note = "nothing to save";
      paint();
      note = "";
      return;
    }
    saving = true;
    let written = 0;
    const newly = [];
    const failed = [];
    try {
      for (const f of files) {
        const texts = f.excerpts.map((e) => e.current);
        let plan = null;
        try {
          await rewriteFileText(f.data.abs, s.conn, (current) => {
            plan = planFileWrite({ base: f.base, current, excerpts: f.excerpts, texts, eol: f.eol, force });
            return { text: plan.ok ? plan.text : current };
          });
        } catch (e) {
          // A closed file's write is hash-checked against the read the plan
          // was made from (editor.js rewriteFileText): one that changed in
          // between is a conflict like any other, never overwritten.
          if (parseConflict(e)) {
            newly.push(f.path);
            handle.setFileStatus(f.path, { conflict: true });
          } else {
            failed.push(`${f.path}: ${e}`);
          }
          continue;
        }
        if (!plan?.ok) {
          newly.push(f.path);
          handle.setFileStatus(f.path, { conflict: true });
          continue;
        }
        handle.markSaved(f.path, plan);
        handle.setFileStatus(f.path, { saved: true });
        written++;
      }
    } finally {
      saving = false;
    }
    const done = new Set(files.map((f) => f.path).filter((p) => !newly.includes(p)));
    conflicted = [...conflicted.filter((p) => !done.has(p)), ...newly.filter((p) => !conflicted.includes(p))];
    if (failed.length) toast(`Some files couldn't be written — ${failed[0]}`, "err");
    const parts = [];
    if (written) parts.push(`saved ${written} ${written === 1 ? "file" : "files"}`);
    if (newly.length) parts.push(`${newly.length} changed on disk — not written`);
    note = parts.join(" · ");
    paint();
    note = "";
  }

  /// Rebuild the given files' excerpts from what the files hold now — the
  /// conflict bar's reload. A fresh search, so matches that moved are found
  /// where they went, and a file with none left drops out.
  async function reload(paths) {
    let reply;
    try {
      reply = await invoke("content_search", searchArgs(s.root, s.query, s.opts, s.conn));
    } catch (e) {
      toast(`Couldn't search again — ${e}`, "err");
      return;
    }
    const groups = new Map(groupResults(reply.matches).map((g) => [g.path, g.matches]));
    for (const p of paths) {
      const ms = groups.get(p);
      let spec = null;
      if (ms) {
        try {
          const abs = `${s.root}/${p}`;
          spec = fileSpec(p, abs, await readFileText(abs, s.conn), ms);
        } catch (e) {
          toast(`Couldn't read ${p} — ${e}`, "err");
          continue;
        }
      }
      handle.replaceFile(p, spec?.excerpts.length ? spec : null);
      handle.setFileStatus(p, null);
    }
    conflicted = conflicted.filter((p) => !paths.includes(p));
    paint();
  }

  async function refresh() {
    if (handle.dirtyPaths().length) {
      const ok = await confirmDialog({
        title: "Search again?",
        body: "The buffer has edits that aren't saved to their files. Rebuilding it discards them.",
        confirmLabel: "Discard and search",
        danger: true,
      });
      if (!ok) return;
    }
    let reply;
    try {
      reply = await invoke("content_search", searchArgs(s.root, s.query, s.opts, s.conn));
    } catch (e) {
      toast(`Couldn't search again — ${e}`, "err");
      return;
    }
    load({ ...s, matches: reply.matches, capped: reply.capped }, await buildFiles(s.root, s.conn, reply.matches));
  }

  function load(next, b) {
    s = next;
    stale = b.stale;
    conflicted = [];
    if (next.replacement != null) replaceEl.value = next.replacement;
    handle.setFiles(b.files);
    if (b.failed.length) toast(`Couldn't read ${b.failed.length} ${b.failed.length === 1 ? "file" : "files"} — ${b.failed[0]}`, "err");
    paint();
  }

  replaceBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    replaceAll();
  });
  refreshBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    refresh();
  });
  reloadBtn.addEventListener("click", () => reload([...conflicted]));
  keepBtn.addEventListener("click", () => save({ force: true, only: [...conflicted] }));
  replaceEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.metaKey && e.altKey) {
      e.preventDefault();
      replaceAll();
    } else if (e.key === "Enter" && !e.metaKey && !e.altKey) {
      e.preventDefault();
      handle.focus(); // ↩ in the field goes back to the buffer
    }
    // ⌘S here reaches save() through keys.js (the field is in the editor
    // pane, so the global ⌘S routes to the view tab's save).
  });

  if (search.replacement != null) replaceEl.value = search.replacement;
  if (built.failed.length) toast(`Couldn't read ${built.failed.length} ${built.failed.length === 1 ? "file" : "files"} — ${built.failed[0]}`, "err");

  return {
    el: root,
    handle,
    attach(t) {
      tab = t;
      paint();
    },
    shown() {
      paint();
      // After the tab's element is in the document: measure, then focus.
      requestAnimationFrame(() => {
        handle.view.requestMeasure();
        handle.focus();
      });
    },
    save: () => save(),
    load,
    destroy: () => handle.destroy(),
  };
}
