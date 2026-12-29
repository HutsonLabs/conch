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
import { openViewTab, findViewTab, updateViewTab } from "./editor.js";
import { actButton, createUnitsView } from "./unitsView.js";
import {
  commitMoved, commitTitle, fileState, markWord, noteLine, notePlace, notesPrompt, noteTarget, plainError, progressText,
  shownUnits, sinceShown, sinceText, sortNotes,
} from "./commitReviewModel.js";
import { Decoration, EditorView, StateEffect, StateField, WidgetType } from "../vendor/codemirror/codemirror.js";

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
  let sinceOn = false; // showing only what changed since `base`
  let base = null; // the version you last marked something on, for as long as the tab is open
  let compared = null; // jj_compare's answer for `base`, with the commit it is for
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
  const sinceBtn = tool("Since your last review", "Show only what changed since the version you last marked", async () => {
    sinceOn = !sinceOn;
    if (sinceOn) await compare();
    draw();
  });
  const copyBtn = tool("Copy notes for Claude", "Copy a prompt that says how to read and resolve these notes", copyNotes);
  const refreshBtn = tool("Refresh", "Read the commit again", () => refresh());
  bar.append(title, where, sinceBtn, leftBtn, copyBtn, refreshBtn);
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

  const view = createUnitsView({
    parent: host,
    root,
    label: "The commit's changes",
    keys: (onCaret) => [
      { key: "Alt-Enter", run: onCaret((c) => (c.file.since ? markFile(c.file) : mark(c.file, [c.index], !c.unit.mark))) },
      { key: "Shift-Alt-Enter", run: onCaret((c) => markFile(c.file)) },
      { key: "n", run: onCaret((c) => addNote(c.file, c.row)) },
    ],
    extensions: [notesField],
    head: (f) => {
      const st = fileState(f);
      return {
        before: el("span", `rv-glyph ${st.key}`, GLYPH[st.key]),
        note: st.text,
        buttons: f.gone ? [] : [f.reviewed
          ? actButton("Unmark file", "Take the file's marks back", () => mark(f, null, false))
          : actButton("Mark file", "⌥⇧↩ — the whole file is reviewed", () => mark(f, null, true), "keep")],
      };
    },
    // Since your last review, a file is marked whole: these hunks are the
    // difference between two versions, not the commit's own.
    bar: (f, unit, index) => (f.since ? {} : {
      cls: unit.mark ? "kept" : "",
      parts: [
        ...(unit.mark ? [el("span", `rv-verdict${unit.mark === "agent" ? " agent" : ""}`, markWord(unit.mark))] : []),
        unit.mark
          ? actButton("Unmark", "⌥↩ — take the mark back", () => mark(f, [index], false))
          : actButton("Mark", "⌥↩ — this hunk is reviewed", () => mark(f, [index], true), "keep"),
      ],
    }),
    key: (f, unit, index) => (unit
      ? `${review.commit}|${!!f.since}|${index}|${unit.mark ?? ""}`
      : `${review.commit}|${!!f.since}|${fileState(f).key}|${f.units.map((u) => u.mark ?? "-").join()}`),
  });

  function noteCard(note) {
    const card = div(`cr-note${note.state === "open" ? "" : ` ${note.state}`}`);
    card.setAttribute("role", "note");
    const f = div("cr-note-foot");
    f.append(el("span", "cr-note-by", noteLine(note)), ...noteActions(note).map((a) => actButton(a.label, "", a.run)));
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

  // --- painting ---

  function draw() {
    if (!review || destroyed) return;
    const cmp = sinceOn && compared?.for === review.commit && !compared.gone ? compared : null;
    shown = cmp ? sinceShown(review, cmp, onlyLeft) : shownUnits(review, onlyLeft);
    view.set(shown);
    drawNotes();
    paint();
  }

  /// Each note under its line.
  function drawNotes() {
    const at = [];
    for (const n of review.notes) {
      const p = notePlace(n, shown);
      const ex = p && view.excerptOf(p.path, p.unit);
      if (ex) at.push(Decoration.widget({ widget: new NoteWidget(n, noteCard), block: true, side: 1 }).range(view.lineAt(ex, p.row).to));
    }
    view.handle.view.dispatch({ effects: setNotes.of(Decoration.set(at, true)) });
  }

  function paint() {
    const s = review.summary;
    title.textContent = commitTitle(review.description);
    where.textContent = progressText(s);
    setPressed(leftBtn, onlyLeft);
    setPressed(sinceBtn, sinceOn);
    sinceBtn.hidden = !base;
    copyBtn.hidden = !s.notes;
    const since = sinceOn ? sinceText(compared, onlyLeft) : {};
    problem.textContent = [review.problem, since.note].filter(Boolean).join(" ");
    problem.hidden = !problem.textContent;
    empty.hidden = shown.length > 0;
    empty.textContent = since.empty ?? (review.files.length ? "Everything here is reviewed." : "This commit changes no files.");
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
      const r = view.handle.rangeOf(f.path, 0);
      if (r) goTo(r.from);
    });
    return row;
  }

  function goTo(pos) {
    if (narrow()) side.classList.add("folded");
    view.jump(pos);
    view.focus();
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
      const ex = place && view.excerptOf(place.path, place.unit);
      if (ex) goTo(view.lineAt(ex, place.row).from);
      else menu(e);
    });
    more.addEventListener("click", menu);
    wrap.append(b, more);
    return wrap;
  }

  const visible = () => page.isConnected && page.offsetParent !== null;
  const narrow = () => page.clientWidth > 0 && page.clientWidth < NARROW_REM * 16;

  // --- reading ---

  async function take(next) {
    review = next;
    if (!sinceOn) base = review.since ?? base;
    if (sinceOn) await compare();
    if (!destroyed && review === next) draw();
  }

  /// Read what changed since `base`, once per version of the commit.
  async function compare() {
    const { commit } = review;
    if (compared?.for === commit && compared.from === base) return;
    try {
      const c = await invoke("jj_compare", { path: root, change, from: base, to: commit, restore: false, conn });
      compared = { ...c, for: commit, from: base };
    } catch (e) {
      sinceOn = false;
      toast(plainError(e), "err");
    }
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
      await take(next);
    } catch (e) {
      if (destroyed || mine !== seq) return;
      if (review) {
        if (!quiet) toast(plainError(e), "err");
        return;
      }
      empty.hidden = false;
      empty.textContent = plainError(e);
      for (const b of [sinceBtn, leftBtn, copyBtn]) b.hidden = true;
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
        if (!destroyed && mine === seq) await take(next);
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

  /// Mark or unmark a whole file, unless its edits were taken back since.
  const markFile = (f) => (f.gone ? toast(`${f.path} is no longer in this commit`, "info") : mark(f, null, !f.reviewed));

  async function mark(file, units, on) {
    const { commit } = review;
    if (!(await edit({ op: on ? "mark" : "unmark", commit, files: [{ path: file.path, units }] })) || destroyed) return;
    announce(`${file.path}: ${on ? "marked" : "unmarked"}. ${progressText(review.summary)}`);
    if (!on) return;
    // On to the next hunk still waiting, so ⌥↩ walks the commit.
    const from = view.handle.view.state.selection.main.head;
    const left = view.excerpts().filter((e) => !file.since && !e.data.unit.mark).map((e) => e.docFrom);
    if (left.length) view.jump(left.find((p) => p >= from) ?? left[0]);
  }

  async function addNote(file, row) {
    const at = noteTarget(row);
    if (at && file.since && at.side === "old") {
      toast("This line is from the version you last reviewed. Turn off “Since your last review” to note a removed line", "info");
      return;
    }
    if (!at) {
      toast("A note goes on a line, and this file has none to show", "info");
      return;
    }
    const { commit } = review;
    const text = await noteDialog({ title: `Note on ${file.path}:${at.line}`, quote: row.text });
    if (text) await edit({ op: "note", commit, path: file.path, ...at, body: text });
    if (!destroyed) view.focus();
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
      view.shown();
      if (review) refresh({ quiet: true });
    },
    refresh,
    destroy() {
      destroyed = true;
      Promise.resolve(off).then((f) => f?.());
      view.destroy();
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
.cv-row{width:calc(100% - 1rem);margin:0 0.5rem}
.cv-row[aria-current="true"]{background:var(--accent-sel)}
.cv-more{color:var(--subtext)}
/* Fix conflict (commitConflicts.js) and two versions (commitTwins.js). */
.cc.busy{cursor:progress}
.cc-list{flex:1;min-height:0;overflow:auto;padding:0 1rem 2rem;position:relative}
.cc-file{margin-bottom:1.5rem}
.cc-head{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:0.5rem;padding:0.5rem 0;background:var(--bg)}
.cc-name{flex:1;min-width:0;font:0.8125rem var(--font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cc-why{font-size:0.75rem;color:var(--subtext);margin-bottom:0.5rem}
.cc-card{margin:0.25rem 0 1rem;padding:0.625rem 0.75rem;border:1px solid var(--border);border-left:3px solid var(--ctp-peach);
  border-radius:0.5rem;background:var(--bg-alt)}
.cc-card.settled{border-left-color:var(--green)}
.cc-stop:focus{outline:2px solid var(--accent);outline-offset:2px}
.cc-card-head{display:flex;gap:0.75rem;font-size:0.6875rem;color:var(--subtext)}
.cc-state{color:var(--green)}
.cc-card pre,.cc-result{font:0.75rem/1.5 var(--font-mono);color:var(--text)}
.cc-card pre{margin:0;overflow-x:auto;white-space:pre}
.cc-card pre.cc-near{padding:0.25rem 0.5rem;color:var(--subtext)}
.cc-sides{display:grid;grid-template-columns:1fr 1fr;gap:0.5rem;margin:0.25rem 0}
.cc-side{min-width:0;border-radius:0.375rem;overflow:hidden;background:color-mix(in srgb,var(--ctp-blue) 10%,transparent)}
.cc-side.b{background:color-mix(in srgb,var(--ctp-mauve) 10%,transparent)}
.cc-label{padding:0.1875rem 0.5rem;font-size:0.6875rem;color:var(--subtext);border-bottom:1px solid var(--border);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cc-side pre,.cc-card details pre{padding:0.25rem 0.5rem}
.cc-none{color:var(--subtext);font-style:italic}
.cc-card summary{font-size:0.6875rem;color:var(--subtext);cursor:pointer}
.cc-choices{display:flex;flex-wrap:wrap;gap:0.375rem;margin:0.5rem 0}
.cc-result{display:block;box-sizing:border-box;width:100%;resize:vertical;padding:0.375rem 0.5rem;border:1px solid var(--border);
  border-radius:0.375rem;background:var(--bg);white-space:pre;overflow-x:auto}
.ct-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(16rem,1fr));gap:0.75rem;padding:0.25rem 1rem 0.75rem}
.ct-card{padding:0.625rem 0.75rem;border:1px solid var(--border);border-radius:0.5rem;background:var(--bg-alt);font-size:0.75rem}
.ct-title{margin:0.125rem 0;font-size:0.8125rem;overflow-wrap:anywhere}
.cr-quote{margin:0.25rem 0 0.5rem;padding:0.375rem 0.5rem;max-height:6rem;overflow:auto;border-radius:0.375rem;
  background:color-mix(in srgb,var(--text) 6%,transparent);color:var(--text);font:0.6875rem/1.4 var(--font-mono);white-space:pre-wrap}
.cr-text{height:auto;resize:vertical;font:0.78125rem/1.45 var(--font-ui)}
@container rv-review (max-width: 40rem){
  .cr-note{margin-left:0.75rem;margin-right:0.75rem}
  .cr .rv-bar{flex-wrap:wrap}
  .cc-sides{grid-template-columns:1fr}
}
`;

/// The rules above, for the other commit tabs too.
export function ensureStyles() {
  if (document.getElementById("commit-review-style")) return;
  const s = document.createElement("style");
  s.id = "commit-review-style";
  s.textContent = CSS_TEXT;
  document.head.append(s);
}
