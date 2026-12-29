// The commit review: one commit's changes in one scrolling, read-only
// multibuffer, beside its files with how far the review has got and the notes
// on its lines. A hunk or a file is marked reviewed, and a note goes on any
// line shown. Marks and notes are kept on the repo's own machine by
// hut_core::review, so they survive a rebase and `conch review` can read them.
//
//   j / k      next / previous hunk        ]f / [f    next / previous file
//   ⌥↩         mark the hunk               ⌥⇧↩        mark the file
//   n          note on this line           ↩          open the file there
//
// Opened from a commit's menu in the panel; a view tab (editor.js
// openViewTab) hosts it, one per commit. The keys and the drawing are the
// agent review's (agentReviewUi.js, ⌘⇧Y). The pure half is
// commitReviewModel.js.
//
// The backend answers every edit with the review as it is after it. An edit
// carries the id of the version it was drawn from: when the commit has moved
// on, nothing is written and the new version shows.
import { invoke, listen } from "./tauri.js";
import { div, el } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { announce, asButton, asDialog, setPressed } from "./a11y.js";
import { showMenu } from "./menu.js";
import { copyText } from "./clipboard.js";
import { openViewTab, findViewTab, updateViewTab, openInEditor, editorLook } from "./editor.js";
import { createExcerptView } from "./excerptView.js";
import { ensureStyles as ensureReviewStyles, rowGutter } from "./agentReviewUi.js";
import { stepTo } from "./agentReview.js";
import {
  commitMoved, commitTitle, fileState, markWord, noteLine, notePlace, notesPrompt, noteTarget, plainError, progressText,
  shownUnits, sortNotes, unitExcerpt, unitHeader, unitStat,
} from "./commitReviewModel.js";
import {
  Decoration, EditorView, keymap, Prec, StateEffect, StateField, WidgetType,
} from "../vendor/codemirror/codemirror.js";

/// Sent on the window after a review was written, for the panel's row.
export const REVIEWED_EVENT = "commit-review-changed";

const NARROW_REM = 40; // below this the list stacks above the diff
const GLYPH = { pending: "●", partial: "◐", changed: "●", reviewed: "✓", agent: "✓" };

const open = new Map(); // tab key -> review

/// Open (or bring forward) the review of `change` in the repo at `root` on
/// `conn`'s machine.
export async function openCommitReview({ root, conn, change, description = "" }) {
  const key = `commit-review:${conn ? JSON.stringify(conn) : ""}:${root}:${change}`;
  if (findViewTab(key)) {
    await openViewTab({ key });
    return open.get(key)?.refresh();
  }
  ensureReviewStyles();
  ensureStyles();
  const r = createReview({ root, conn, change });
  open.set(key, r);
  const tab = await openViewTab({
    key,
    title: `Review: ${commitTitle(description)}`,
    tooltip: `Review of “${commitTitle(description)}”`,
    el: r.el,
    onShow: () => r.shown(),
    onClose: () => {
      open.delete(key);
      r.destroy();
    },
  });
  r.attach(tab);
  await r.refresh();
}

// --- notes in the buffer ------------------------------------------------------------------

const setNotes = StateEffect.define();

class NoteWidget extends WidgetType {
  constructor(note, make) {
    super();
    this.note = note;
    this.key = JSON.stringify(note);
    this.make = make;
  }
  eq(o) { return o.key === this.key; }
  toDOM() {
    const dom = this.make(this.note);
    dom.setAttribute("contenteditable", "false");
    return dom;
  }
  ignoreEvent() { return true; }
  get estimatedHeight() { return 56; }
}

const notesField = StateField.define({
  create: () => Decoration.none,
  update(set, tr) {
    for (const e of tr.effects) if (e.is(setNotes)) return e.value;
    return set.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

// --- the tab --------------------------------------------------------------------------------

function createReview({ root, conn, change }) {
  let tab = null;
  let review = null; // jj_review's last answer
  let op = null; // the status snapshot's token it was read at
  let files = null; // the status snapshot's files then
  let onlyLeft = false;
  let shown = [];
  let destroyed = false;
  let stale = false; // the working copy's files changed since it was read
  let queue = Promise.resolve(); // edits go out one at a time, in order
  let seq = 0;

  const page = div("mb rv cr");
  const bar = div("mb-bar rv-bar");
  const title = el("span", "rv-title", "Review");
  const where = el("span", "rv-where");
  const tool = (label, hint, run) => {
    const b = el("button", "mb-btn", label);
    b.type = "button";
    if (hint) b.title = hint;
    b.addEventListener("click", run);
    return b;
  };
  const leftBtn = tool("Only what's left", "Hide what is already reviewed", () => {
    onlyLeft = !onlyLeft;
    draw();
  });
  const copyBtn = tool("Copy notes for Claude", "Copy a prompt that says how to read and resolve these notes", copyNotes);
  const refreshBtn = tool("Refresh", "Read the commit again", () => refresh());
  bar.append(title, where, leftBtn, copyBtn, refreshBtn);
  const problem = div("cr-problem");
  problem.setAttribute("role", "status");
  problem.hidden = true;
  const body = div("rv-body");
  const side = div("rv-list");
  side.setAttribute("role", "region");
  side.setAttribute("aria-label", "Files and notes");
  const host = div("mb-host rv-host");
  const empty = div("rv-empty", "Reading the commit…");
  host.append(empty);
  body.append(side, host);
  const foot = div("mb-foot");
  const live = el("span", "rv-live");
  foot.append(el("span", "mb-hints", "j k hunks · ]f next file · ⌥↩ mark · ⌥⇧↩ mark file · n note · ↩ open"), live);
  page.append(bar, problem, body, foot);

  // --- the multibuffer ---

  const btn = (label, hint, run, cls = "") => {
    const b = el("button", `rv-act ${cls}`.trim(), label);
    b.type = "button";
    if (hint) b.title = hint;
    b.addEventListener("mousedown", (e) => {
      e.preventDefault(); // the caret stays where it is
      e.stopPropagation();
    });
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      run();
    });
    return b;
  };

  function renderHeader(spec) {
    const f = spec.data.file;
    const wrap = div("rv-head");
    const h = div("cm-mb-header rv-file");
    const st = fileState(f);
    h.append(el("span", `rv-glyph ${st.key}`, GLYPH[st.key]));
    const cut = f.path.lastIndexOf("/");
    const name = el("span", "cm-mb-name", f.path.slice(cut + 1));
    name.title = `Open ${f.path}`;
    name.addEventListener("mousedown", (e) => {
      e.preventDefault();
      openAt(f, null);
    });
    h.append(name);
    if (cut > 0) h.append(el("span", "cm-mb-dir", f.path.slice(0, cut)));
    if (f.status === "A") h.append(el("span", "rv-chip new", "new file"));
    if (f.status === "D") h.append(el("span", "rv-chip del", "deleted"));
    const stat = f.units.map(unitStat).reduce((a, b) => ({ added: a.added + b.added, deleted: a.deleted + b.deleted }));
    const meta = el("span", "cm-mb-meta");
    meta.append(el("span", "rv-add", `+${stat.added}`), " ", el("span", "rv-del", `−${stat.deleted}`));
    if (st.text) meta.append(` · ${st.text}`);
    h.append(meta);
    h.append(f.reviewed
      ? btn("Unmark file", "Take the file's marks back", () => mark(f, null, false))
      : btn("Mark file", "⌥⇧↩ — the whole file is reviewed", () => mark(f, null, true), "keep"));
    wrap.append(h);
    return wrap;
  }

  function renderExcerptBar(spec, ex) {
    const { unit, index } = ex.data;
    const b = div(`rv-hunk${unit.mark ? " kept" : ""}`);
    b.append(el("span", "rv-hunk-h", unitHeader(unit)));
    if (unit.mark) b.append(el("span", `rv-verdict${unit.mark === "agent" ? " agent" : ""}`, markWord(unit.mark)));
    b.append(unit.mark
      ? btn("Unmark", "⌥↩ — take the mark back", () => mark(spec.data.file, [index], false))
      : btn("Mark", "⌥↩ — this hunk is reviewed", () => mark(spec.data.file, [index], true), "keep"));
    return b;
  }

  function noteCard(note) {
    const card = div(`cr-note${note.state === "open" ? "" : ` ${note.state}`}`);
    card.setAttribute("role", "note");
    const f = div("cr-note-foot");
    f.append(el("span", "cr-note-by", noteLine(note)), ...noteActions(note).map((a) => btn(a.label, "", a.run)));
    card.append(div("cr-note-body", note.body), f);
    return card;
  }

  const noteActions = (note) => [
    note.state === "resolved"
      ? { label: "Reopen", run: () => edit({ op: "reopen", id: note.id }) }
      : { label: "Resolve", run: () => edit({ op: "resolve", id: note.id }) },
    { label: "Edit", run: () => editNote(note) },
    { label: "Delete", run: () => deleteNote(note) },
  ];

  /// The file, unit and row under the caret.
  function caret() {
    const at = handle.locate();
    if (!at) return null;
    const { unit, index, hunk } = at.excerpt.data;
    return { file: at.file.data.file, unit, index, row: hunk.rows[at.line - 1] ?? null };
  }
  const onCaret = (fn) => () => {
    const c = caret();
    if (c) fn(c);
    return true;
  };
  const starts = () => handle.files().flatMap((f) => f.excerpts.map((e) => e.docFrom));
  const fileStarts = () => handle.files().map((f) => f.excerpts[0].docFrom);
  /// Where row `row` of the excerpt starting at `from` starts.
  const rowAt = (from, row) => {
    const doc = handle.view.state.doc;
    return doc.line(doc.lineAt(from).number + row);
  };
  const excerptOf = (path, index) => handle.files().find((f) => f.path === path)?.excerpts.find((e) => e.data.index === index);
  function jump(pos) {
    if (pos >= 0) {
      handle.view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 48 }),
      });
    }
    return true;
  }
  const step = (list, dir) => () => jump(stepTo(list(), handle.view.state.selection.main.head, dir));

  const handle = createExcerptView({
    parent: host,
    files: [],
    readOnly: true,
    lineNumbers: false,
    theme: editorLook.theme,
    extensions: [
      Prec.high(keymap.of([
        { key: "j", run: step(starts, 1) },
        { key: "k", run: step(starts, -1) },
        { key: "] f", run: step(fileStarts, 1) },
        { key: "[ f", run: step(fileStarts, -1) },
        { key: "Alt-Enter", run: onCaret((c) => mark(c.file, [c.index], !c.unit.mark)) },
        { key: "Shift-Alt-Enter", run: onCaret((c) => mark(c.file, null, !c.file.reviewed)) },
        { key: "n", run: onCaret((c) => addNote(c.file, c.row)) },
        { key: "Enter", run: onCaret((c) => openAt(c.file, c.row)) },
      ])),
      EditorView.contentAttributes.of({ "aria-label": "The commit's changes" }),
      rowGutter,
      notesField,
      editorLook.highlight(),
    ],
    renderHeader,
    renderExcerptBar,
    // The buttons close over the file they were drawn for.
    widgetKey: (spec, ex) => (ex
      ? `${review.commit}|${ex.data.index}|${ex.data.unit.mark ?? ""}`
      : `${review.commit}|${fileState(spec.data.file).key}|${spec.data.file.units.map((u) => u.mark ?? "-").join()}`),
  });

  // --- painting ---

  function draw() {
    if (!review || destroyed) return;
    shown = shownUnits(review, onlyLeft);
    const at = handle.files().length ? handle.locate() : null;
    const top = handle.view.scrollDOM.scrollTop;
    handle.setFiles(shown.map(({ file, units }) => ({
      path: file.path,
      readOnly: true,
      data: { file },
      excerpts: units.map((index) => unitExcerpt(file.units[index], { index })),
    })));
    // The reader stays on the hunk they were on, by what it says.
    const was = at?.excerpt.data;
    const same = at && (handle.files().find((f) => f.path === at.path)?.excerpts ?? []).filter((e) => e.data.unit.id === was.unit.id);
    const back = same?.find((e) => e.data.index === was.index) ?? same?.[0];
    if (back) handle.view.dispatch({ selection: { anchor: rowAt(back.docFrom, at.line - 1).from } });
    drawNotes();
    requestAnimationFrame(() => {
      if (destroyed) return;
      handle.view.requestMeasure();
      handle.view.scrollDOM.scrollTop = top;
    });
    paint();
  }

  /// Each note under its line.
  function drawNotes() {
    const at = [];
    for (const n of review.notes) {
      const p = notePlace(n, shown);
      const ex = p && excerptOf(p.path, p.unit);
      if (ex) at.push(Decoration.widget({ widget: new NoteWidget(n, noteCard), block: true, side: 1 }).range(rowAt(ex.docFrom, p.row).to));
    }
    handle.view.dispatch({ effects: setNotes.of(Decoration.set(at, true)) });
  }

  function paint() {
    const s = review.summary;
    title.textContent = commitTitle(review.description);
    where.textContent = progressText(s);
    setPressed(leftBtn, onlyLeft);
    copyBtn.hidden = !s.notes;
    problem.hidden = !review.problem;
    problem.textContent = review.problem ?? "";
    empty.hidden = shown.length > 0;
    empty.textContent = review.files.length ? "Everything here is reviewed." : "This commit changes no files.";
    live.textContent = stale ? "Your files changed since this was read. Refresh to see them." : "";
    const kept = side.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    side.textContent = "";
    const head = asButton(div("rv-list-head", progressText(s)));
    head.dataset.focus = "head";
    head.addEventListener("click", () => {
      if (narrow()) side.classList.toggle("folded");
    });
    side.append(head);
    for (const { file } of shown) side.append(fileRow(file));
    if (review.notes.length) {
      side.append(div("rv-list-turn", "Notes"));
      for (const n of sortNotes(review.notes)) side.append(noteRow(n));
    }
    if (kept) side.querySelector(`[data-focus="${CSS.escape(kept)}"]`)?.focus({ preventScroll: true });
    if (tab) updateViewTab(tab, { title: `Review: ${commitTitle(review.description)}`, statusText: progressText(s), statusClass: "" });
  }

  function fileRow(f) {
    const st = fileState(f);
    const row = asButton(div(`rv-row ${st.key === "agent" ? "reviewed" : st.key}`));
    row.dataset.focus = `f:${f.path}`;
    row.title = [f.path, st.text].filter(Boolean).join("\n");
    row.setAttribute("aria-label", `${f.path}, ${st.text || "Not reviewed"}`);
    const short = { changed: "changed", agent: "agent", partial: st.text }[st.key] ?? "";
    row.append(
      el("span", `rv-glyph ${st.key}`, GLYPH[st.key]),
      el("span", "rv-row-name", f.path.slice(f.path.lastIndexOf("/") + 1)),
      el("span", "rv-row-meta", short),
    );
    row.addEventListener("click", () => {
      const r = handle.rangeOf(f.path, 0);
      if (r) goTo(r.from);
    });
    return row;
  }

  function goTo(pos) {
    if (narrow()) side.classList.add("folded");
    jump(pos);
    handle.focus();
  }

  function noteRow(n) {
    const wrap = div(`cr-row${n.state === "resolved" ? " resolved" : ""}`);
    const place = notePlace(n, shown);
    const b = el("button", "cr-row-main");
    b.type = "button";
    b.dataset.focus = `n:${n.id}`;
    b.append(el("span", "cr-row-body", n.body), el("span", "cr-row-at", `${n.path.slice(n.path.lastIndexOf("/") + 1)}:${n.line}`));
    // A line that is gone can't be shown, so the row says what it was.
    if (!n.placed) b.append(el("span", "cr-row-was", n.text.trim() || "(an empty line)"));
    b.append(el("span", "cr-row-by", noteLine(n)));
    b.title = place ? "Go to the line" : `${n.path}\n${n.text}`;
    const more = el("button", "cr-row-more", "⋯");
    more.type = "button";
    more.dataset.focus = `m:${n.id}`;
    more.setAttribute("aria-label", "Note actions");
    const menu = (e) => {
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      showMenu(r.left, r.bottom, noteActions(n));
    };
    b.addEventListener("click", (e) => {
      const ex = place && excerptOf(place.path, place.unit);
      if (ex) goTo(rowAt(ex.docFrom, place.row).from);
      else menu(e);
    });
    more.addEventListener("click", menu);
    wrap.append(b, more);
    return wrap;
  }

  const visible = () => page.isConnected && page.offsetParent !== null;
  const narrow = () => page.clientWidth > 0 && page.clientWidth < NARROW_REM * 16;

  // --- reading ---

  function take(next) {
    review = next;
    draw();
  }

  /// Read the commit again. The working copy is read as its files are now
  /// only when asked to (not `quiet`), since that has jj record them.
  async function refresh({ quiet = false } = {}) {
    const mine = ++seq;
    const args = { path: root, change, conn };
    try {
      let next = await invoke("jj_review", args);
      if (next?.current && !quiet) next = await invoke("jj_review_edit", { ...args, edit: { op: "refresh" } });
      if (destroyed || mine !== seq) return;
      if (!quiet) stale = false;
      take(next);
    } catch (e) {
      if (destroyed || mine !== seq) return;
      if (review) {
        if (!quiet) toast(plainError(e), "err");
        return;
      }
      empty.hidden = false;
      empty.textContent = plainError(e);
      for (const b of [leftBtn, copyBtn]) b.hidden = true;
    }
  }

  // --- writing ---

  /// Send one edit; true once it is written.
  function edit(what) {
    const run = queue.then(async () => {
      if (destroyed) return false;
      const mine = ++seq;
      try {
        const next = await invoke("jj_review_edit", { path: root, change, edit: what, conn });
        window.dispatchEvent(new CustomEvent(REVIEWED_EVENT));
        if (!destroyed && mine === seq) take(next);
        return true;
      } catch (e) {
        toast(plainError(e), "err");
        if (commitMoved(e)) await refresh({ quiet: true });
        return false;
      }
    });
    queue = run.catch(() => {});
    return run;
  }

  async function mark(file, units, on) {
    const { commit } = review;
    if (!(await edit({ op: on ? "mark" : "unmark", commit, files: [{ path: file.path, units }] })) || destroyed) return;
    announce(`${file.path}: ${on ? "marked" : "unmarked"}. ${progressText(review.summary)}`);
    if (!on) return;
    // On to the next hunk still waiting, so ⌥↩ walks the commit.
    const from = handle.view.state.selection.main.head;
    const left = handle.files().flatMap((f) => f.excerpts).filter((e) => !e.data.unit.mark).map((e) => e.docFrom);
    if (left.length) jump(left.find((p) => p >= from) ?? left[0]);
  }

  async function addNote(file, row) {
    const at = noteTarget(row);
    if (!at) {
      toast("A note goes on a line, and this file has none to show", "info");
      return;
    }
    const { commit } = review;
    const text = await noteDialog({ title: `Note on ${file.path}:${at.line}`, quote: row.text });
    if (text) await edit({ op: "note", commit, path: file.path, ...at, body: text });
    if (!destroyed) handle.focus();
  }

  async function editNote(n) {
    const text = await noteDialog({ title: "Edit note", quote: n.text, value: n.body });
    if (text && text !== n.body) await edit({ op: "editNote", id: n.id, body: text });
  }

  async function deleteNote(n) {
    if (await confirmDialog({ title: "Delete this note?", body: n.body, confirmLabel: "Delete", danger: true })) {
      await edit({ op: "deleteNote", id: n.id });
    }
  }

  async function copyNotes() {
    if (await copyText(notesPrompt(review))) toast("Copied. Paste it to Claude.", "ok");
    else toast("Couldn't copy", "err");
  }

  function openAt(file, row) {
    if (file.status === "D") {
      toast(`${file.path} is deleted in this commit`, "info");
      return;
    }
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
    openInEditor(`${root.replace(/\/$/, "")}/${file.path}`, undefined, { line: row?.n != null ? row.n + 1 : 1, col: 1 });
  }

  // The status watch says when jj ran something, or an agent marked or
  // resolved from its shell (the token moves for both), and when the files
  // on disk changed under a review of the working copy.
  const off = listen("git://status", ({ payload }) => {
    if (destroyed || payload?.root !== root || !payload.snapshot) return;
    const nextOp = payload.snapshot.jjOp ?? null;
    const nextFiles = JSON.stringify([payload.snapshot.entries, payload.snapshot.stats]);
    const moved = nextOp !== op;
    const edited = files !== null && nextFiles !== files;
    op = nextOp;
    files = nextFiles;
    if (moved && visible()) refresh({ quiet: true });
    if (!moved && edited && review?.current && !stale) {
      stale = true;
      paint();
    }
  });

  return {
    el: page,
    attach(t) {
      tab = t;
      if (review) paint();
    },
    shown() {
      requestAnimationFrame(() => {
        if (destroyed) return;
        handle.view.requestMeasure();
        handle.focus();
      });
      if (review) refresh({ quiet: true });
    },
    refresh,
    destroy() {
      destroyed = true;
      Promise.resolve(off).then((f) => f?.());
      handle.destroy();
    },
  };
}

/// Write a note: several lines, ⌘↵ saves. Resolves the text, or null.
function noteDialog({ title, quote, value = "" }) {
  return new Promise((resolve) => {
    const overlay = div("modal-overlay confirm-overlay");
    const panel = div("modal confirm-modal");
    panel.append(el("h2", "modal-title", title));
    if (quote?.trim()) panel.append(el("pre", "cr-quote", quote));
    const text = document.createElement("textarea");
    text.className = "prompt-input cr-text";
    text.rows = 4;
    text.value = value;
    text.placeholder = "What should change, or what you want to know";
    text.setAttribute("aria-label", "Note");
    panel.append(text);
    const actions = div("modal-actions");
    const cancel = el("button", "modal-btn", "Cancel");
    const ok = el("button", "modal-btn primary", "Save");
    actions.append(cancel, ok);
    panel.append(actions);
    overlay.append(panel);
    let release = null;
    const finish = (v) => {
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(v);
    };
    const save = () => {
      if (text.value.trim()) finish(text.value.trim());
    };
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        save();
      }
    };
    const check = () => { ok.disabled = !text.value.trim(); };
    text.addEventListener("input", check);
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", save);
    document.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    release = asDialog(overlay, panel);
    check();
    text.focus();
  });
}

// The agent review's rules (.rv-*) draw most of it; these are the notes.
const CSS_TEXT = `
.cr .rv-glyph.changed{color:var(--ctp-peach)}
.cr .rv-glyph.agent,.cr .rv-verdict.agent{color:var(--ctp-mauve)}
.cr .rv-row.changed .rv-row-meta{color:var(--ctp-peach)}
.cr .rv-row:focus-visible,.cr .cr-row-main:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}
.cr .mb-btn[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
.cr .mb-btn[hidden],.cr-problem[hidden]{display:none}
.cr-problem{margin:0 1rem 0.375rem;padding:0.375rem 0.625rem;border-radius:0.375rem;font-size:0.75rem;color:var(--text);
  background:color-mix(in srgb,var(--ctp-peach) 16%,transparent)}
.cm-cr-whole{color:var(--subtext);font-style:italic}
.cr-note{margin:0.125rem 1rem 0.375rem 3.5rem;padding:0.375rem 0.625rem;max-width:44rem;border-radius:0.5rem;
  border:1px solid var(--border);border-left:3px solid var(--ctp-blue);background:var(--bg-alt);color:var(--text);
  font:0.75rem/1.45 var(--font-ui);contain:inline-size;white-space:normal}
.cr-note.outdated{border-left-color:var(--ctp-peach)}
.cr-note.resolved{border-left-color:var(--ctp-overlay1);color:var(--subtext)}
.cr-note-body,.cr-row-body{white-space:pre-wrap;overflow-wrap:anywhere}
.cr-note-foot{display:flex;align-items:center;flex-wrap:wrap;gap:0.375rem;margin-top:0.25rem}
.cr-note-by{flex:1;min-width:6rem;font-size:0.6875rem;color:var(--subtext)}
.cr-row{display:flex;align-items:flex-start;padding:0 0.375rem 0 0.5rem}
.cr-row-main{flex:1;min-width:0;display:grid;gap:0.0625rem;padding:0.3125rem 0.5rem;border:0;border-radius:0.375rem;
  background:none;color:var(--text);text-align:left;font:0.6875rem/1.4 var(--font-ui);cursor:pointer}
.cr-row-main:hover{background:var(--row-stripe)}
.cr-row.resolved .cr-row-main{color:var(--subtext)}
.cr-row-body{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.cr-row-at,.cr-row-was{font-family:var(--font-mono);font-size:0.625rem;color:var(--subtext);overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.cr-row-by{font-size:0.625rem;color:var(--subtext)}
.cr-row-was{text-decoration:line-through}
.cr-row-more{flex:none;width:1.375rem;height:1.375rem;margin-top:0.1875rem;border:0;border-radius:0.3125rem;background:none;
  color:var(--ctp-overlay2);cursor:pointer}
.cr-row-more:hover{background:color-mix(in srgb,var(--text) 10%,transparent);color:var(--text)}
.cr-quote{margin:0.25rem 0 0.5rem;padding:0.375rem 0.5rem;max-height:6rem;overflow:auto;border-radius:0.375rem;
  background:color-mix(in srgb,var(--text) 6%,transparent);color:var(--text);font:0.6875rem/1.4 var(--font-mono);white-space:pre-wrap}
.cr-text{height:auto;resize:vertical;font:0.78125rem/1.45 var(--font-ui)}
@container rv-review (max-width: 40rem){
  .cr-note{margin-left:0.75rem;margin-right:0.75rem}
  .cr .rv-bar{flex-wrap:wrap}
}
`;

function ensureStyles() {
  if (document.getElementById("commit-review-style")) return;
  const s = document.createElement("style");
  s.id = "commit-review-style";
  s.textContent = CSS_TEXT;
  document.head.append(s);
}
