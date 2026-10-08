// The run / test gutter (#9) — the CodeMirror half: a ▶ in its own gutter
// column beside every runnable runnables.js finds, turned into ✓ / ✗ (or a
// pulsing ● while it runs) once a run comes back, a red ● on the line that
// failed, the failure's words at the end of that line ("Expected 0.85 ·
// Received 0.9 — run 09:14"), and a describe's tally at the end of its own
// ("2 passed · 1 failed · 0.4s").
//
// What this file owns is drawing. The results live in `store`, keyed by the
// file's path, so they outlive the editor state (a tab closed and reopened
// gets its ✓s back) and a run that finishes while its file is in a
// background tab lands there when the tab comes forward: every state's
// field remembers the store revision it last drew, and a view plugin asks
// for a redraw when the two differ. Results are keyed by runnable id (the
// name chain), and the failing line is held relative to its test, so typing
// above a test carries its ✗ and its note along with it.
//
// Clicks and keys are announced as window events, the way editorKeymap.js's
// ⌘⇧O is, and runGutterUi.js answers them — the terminal and the project's
// files are its business, and editor.js (which imports this) stays loadable
// under bun without either:
//   "run-gutter"  { view, action: "run" | "failed" | "menu", id?, x?, y? }
import {
  EditorView, StateField, StateEffect, RangeSet, RangeSetBuilder, GutterMarker, gutter,
  Decoration, WidgetType, ViewPlugin,
} from "../vendor/codemirror/codemirror.js";
import { findRunnables, fileKind } from "./runnables.js";
import { clockOf } from "./testResults.js";

// --- The store --------------------------------------------------------------
// path → { results: Map id → entry (testResults.mergeResults), running: Set
// of ids or null, last: the last run's { command, typed, termId, det, exit } }

const store = new Map();
let rev = 0;

export const runEntry = (path) => store.get(path) ?? null;

/// Change a file's entry and have every view of it redraw.
export function updateRunEntry(path, fn) {
  const cur = store.get(path) ?? { results: new Map(), running: null, last: null };
  store.set(path, fn(cur) ?? cur);
  rev++;
  globalThis.window?.dispatchEvent(new CustomEvent("run-gutter-changed", { detail: { path } }));
}

/// Forget every result (tests).
export function clearRunStore() {
  store.clear();
  rev++;
}

// --- The field ---------------------------------------------------------------

const refreshRun = StateEffect.define();

class RunMarker extends GutterMarker {
  constructor(kind, title = "") {
    super();
    this.kind = kind;
    this.title = title;
  }
  eq(o) { return o.kind === this.kind && o.title === this.title; }
  toDOM() {
    const s = document.createElement("span");
    s.className = `cm-run-mark cm-run-${this.kind}`;
    s.textContent = { run: "▶", pass: "✓", fail: "✗", skip: "○", running: "●", failline: "●" }[this.kind] ?? "▶";
    if (this.title) s.title = this.title;
    return s;
  }
}

class NoteWidget extends WidgetType {
  constructor(kind, text, parts = null) {
    super();
    this.kind = kind;
    this.text = text;
    this.parts = parts;
  }
  eq(o) { return o.kind === this.kind && o.text === this.text; }
  toDOM() {
    const s = document.createElement("span");
    s.className = `cm-run-note cm-run-note-${this.kind}`;
    if (this.kind === "summary") {
      // "2 passed · 1 failed · 0.4s", the counts in their colours.
      for (const [i, p] of this.text.split(" · ").entries()) {
        if (i) s.append(" · ");
        const t = document.createElement("span");
        t.textContent = p;
        if (/ failed$/.test(p) && !/^0 /.test(p)) t.className = "cm-run-n-fail";
        else if (/ passed$/.test(p) && !/^0 /.test(p)) t.className = "cm-run-n-pass";
        s.append(t);
      }
    } else s.textContent = this.text;
    return s;
  }
  ignoreEvent() { return false; }
}

const TITLE = {
  run: "Run (⌃R) — right-click for more",
  pass: "Passed — run again (⌃R), right-click for more",
  fail: "Failed — run again (⌃R), right-click for more",
  skip: "Skipped — run (⌃R), right-click for more",
  running: "Running in the terminal…",
};

function build(path, doc) {
  const list = fileKind(path) ? findRunnables(doc.toString(), path) : [];
  const entry = store.get(path);
  const marks = new Map(); // line → marker (first runnable on a line wins)
  const notes = []; // [line, widget]
  for (const r of list) {
    const res = entry?.results.get(r.id);
    const kind = entry?.running?.has(r.id) ? "running" : res?.status ?? "run";
    if (!marks.has(r.line)) marks.set(r.line, new RunMarker(kind, TITLE[kind]));
    if (!res || entry?.running?.has(r.id)) continue;
    if (res.summary) notes.push([r.line, new NoteWidget("summary", res.summary)]);
    else if (res.status === "fail" && r.type === "test") {
      const at = res.failLine != null && r.line + res.failLine <= Math.min(r.end, doc.lines) ? r.line + res.failLine : r.line;
      if (at !== r.line && !marks.has(at)) marks.set(at, new RunMarker("failline", res.short));
      notes.push([at, new NoteWidget("fail", `${res.short || "failed"} — run ${clockOf(res.at)}`)]);
    } else if (res.status === "fail" && res.short) {
      notes.push([r.line, new NoteWidget("fail", `${res.short} — run ${clockOf(res.at)}`)]);
    }
  }
  const mb = new RangeSetBuilder();
  for (const line of [...marks.keys()].sort((a, b) => a - b)) {
    if (line > doc.lines) continue;
    const at = doc.line(line).from;
    mb.add(at, at, marks.get(line));
  }
  const db = new RangeSetBuilder();
  notes.sort((a, b) => a[0] - b[0]);
  let prev = -1;
  for (const [line, w] of notes) {
    if (line > doc.lines || line === prev) continue; // one note per line
    prev = line;
    const end = doc.line(line).to;
    db.add(end, end, Decoration.widget({ widget: w, side: 1 }));
  }
  return { path, list, rev, markers: mb.finish(), decos: db.finish() };
}

const empty = () => ({ path: null, list: [], rev, markers: RangeSet.empty, decos: Decoration.none });

const runField = StateField.define({
  create: empty,
  update(v, tr) {
    if (!v.path) return v;
    if (tr.docChanged || tr.effects.some((e) => e.is(refreshRun))) return build(v.path, tr.state.doc);
    return v;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
});

/// The file's runnables, as the field last read them.
export const runnablesIn = (state) => state.field(runField, false)?.list ?? [];
export const runPathOf = (state) => state.field(runField, false)?.path ?? null;

/// What the gutter and the notes show, as [{ line, kind }] / [{ line, kind,
/// text }] — for the tests, which have no DOM to look at.
export function runMarksIn(state) {
  const out = [];
  const it = state.field(runField, false)?.markers.iter();
  for (; it && it.value; it.next()) out.push({ line: state.doc.lineAt(it.from).number, kind: it.value.kind });
  return out;
}
export function runNotesIn(state) {
  const out = [];
  const it = state.field(runField, false)?.decos.iter();
  for (; it && it.value; it.next()) {
    const w = it.value.spec.widget;
    out.push({ line: state.doc.lineAt(it.from).number, kind: w.kind, text: w.text });
  }
  return out;
}

/// Redraw from the store now.
export function refreshRunGutter(view) {
  if (view?.state.field(runField, false)?.path) view.dispatch({ effects: refreshRun.of(null) });
}

// A store change made while this state wasn't in a view (a background tab)
// is caught up when it is.
const catchUp = ViewPlugin.fromClass(class {
  constructor(view) { this.check(view); }
  update(u) { this.check(u.view); }
  check(view) {
    const f = view.state.field(runField, false);
    if (!f?.path || f.rev === rev || this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (view.state.field(runField, false)?.rev !== rev) view.dispatch({ effects: refreshRun.of(null) });
    });
  }
});

const announce = (view, detail) =>
  window.dispatchEvent(new CustomEvent("run-gutter", { detail: { view, ...detail } }));

function runnableOnLine(view, block) {
  const line = view.state.doc.lineAt(block.from).number;
  return runnablesIn(view.state).find((r) => r.line === line) ?? null;
}

const runGutter = gutter({
  class: "cm-run-gutter",
  markers: (view) => view.state.field(runField).markers,
  initialSpacer: () => new RunMarker("run"),
  domEventHandlers: {
    mousedown(view, block, ev) {
      const r = runnableOnLine(view, block);
      if (!r) return false;
      ev.preventDefault();
      if (ev.button === 2 || ev.ctrlKey) announce(view, { action: "menu", id: r.id, x: ev.clientX, y: ev.clientY });
      else if (ev.button === 0) announce(view, { action: "run", id: r.id });
      return true;
    },
    contextmenu(view, block, ev) {
      if (!runnableOnLine(view, block)) return false;
      ev.preventDefault(); // the menu opened on mousedown
      return true;
    },
  },
});

// Catppuccin through the app's tokens. The gutter is only as wide as its
// glyph.
const theme = EditorView.theme({
  ".cm-run-gutter": { width: "1.125rem" },
  ".cm-run-gutter .cm-gutterElement": { display: "flex", alignItems: "center", justifyContent: "center" },
  ".cm-run-mark": { cursor: "pointer", fontSize: "0.6875rem", lineHeight: "1", fontFamily: "var(--font-ui)" },
  ".cm-run-run": { color: "var(--ctp-overlay1)", fontSize: "0.5625rem" },
  ".cm-run-run:hover, .cm-run-pass:hover, .cm-run-fail:hover, .cm-run-skip:hover": { color: "var(--ctp-green)" },
  ".cm-run-pass": { color: "var(--ctp-green)" },
  ".cm-run-fail": { color: "var(--ctp-red)", fontWeight: "700" },
  ".cm-run-skip": { color: "var(--ctp-overlay1)" },
  ".cm-run-running": { color: "var(--ctp-peach)", animation: "cm-run-pulse 1s ease-in-out infinite", cursor: "default" },
  ".cm-run-failline": { color: "var(--ctp-red)", fontSize: "0.5rem", cursor: "default" },
  "@keyframes cm-run-pulse": { "0%, 100%": { opacity: "1" }, "50%": { opacity: "0.3" } },
  ".cm-run-note": {
    marginLeft: "1.5rem", fontFamily: "var(--font-ui)", fontSize: "0.75rem", whiteSpace: "pre",
    pointerEvents: "none",
  },
  ".cm-run-note-fail": {
    color: "var(--ctp-red)", padding: "0 0.375rem", borderRadius: "0.25rem",
    background: "color-mix(in srgb, var(--ctp-red) 12%, transparent)",
  },
  ".cm-run-note-summary": { color: "var(--ctp-overlay1)" },
  ".cm-run-n-pass": { color: "var(--ctp-green)" },
  ".cm-run-n-fail": { color: "var(--ctp-red)" },
});

/// The extension set for a buffer of `path`. Nothing at all for a file no
/// table reads (a README gets no empty column); the column stays for a file
/// that could hold runnables even while it holds none, so the line numbers
/// don't shift when the first ▶ appears.
export function runGutterExtension(path) {
  if (!path || !fileKind(path)) return [];
  return [runField.init((state) => build(path, state.doc)), runGutter, catchUp, theme];
}
