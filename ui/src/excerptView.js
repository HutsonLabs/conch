// The multibuffer: one CodeMirror document stitched from excerpts of many
// files, editable in place and mapped back to each file. ⌘⇧F's "open as a
// buffer" (searchMulti.js) is the first user; #3's agent change review is
// meant to be the second — per-file headers, per-hunk bars with Keep / Undo /
// Stage, +/− line colouring — without reading past this comment.
//
// The pure half (cutting excerpts, merging, offset mapping, the guarded
// write plan) is excerpts.js; this file is only the CodeMirror half.
//
// ─── API ────────────────────────────────────────────────────────────────────
//
//   createExcerptView(opts) → handle
//   createExcerptState(files, opts) → EditorState   (the same, minus the view —
//                                                    what the bun tests drive)
//
// opts
//   parent          HTMLElement the view mounts in (createExcerptView only)
//   files           FileSpec[] — see below
//   extensions      extra CodeMirror extensions: a language, a keymap, a
//                   gutter of your own. Placed before the built-ins, so a
//                   keymap here wins over the default one.
//   theme()         → Extension; called again on window "theme-changed"
//   lineNumbers     true (default): the gutter shows *file* line numbers
//   readOnly        the whole buffer is read-only (a review of a diff)
//   renderHeader(file, ctx) → HTMLElement     one per file, above its first
//                   excerpt. ctx = { fi, dirty, status, excerpts } where
//                   `status` is whatever setFileStatus() last set (e.g.
//                   { conflict: true }). Default: path + excerpt count.
//   renderSeparator(hidden, file, excerpt) → HTMLElement   between two
//                   excerpts of a file. Default: "⋯ N lines".
//   renderExcerptBar(file, excerpt, ctx) → HTMLElement | null   a bar above
//                   each excerpt — the slot for per-hunk actions. ctx =
//                   { fi, ei, dirty, status }. Default: none.
//   widgetKey(file, excerpt, ctx) → string    optional: header/bar widgets
//                   are only rebuilt when this (plus dirty/status) changes.
//   onChange(handle)  after any edit or structural change
//
// FileSpec   { path, label?, readOnly?, data?, base?, eol?, excerpts }
//   base     the file's full text when the excerpts were cut (needed to save)
//   eol      its line break; derived from base when absent
//   data     anything — handed back untouched (turn ids, conn, …)
// ExcerptSpec — excerpts.js buildExcerpts() output, plus optional:
//   readOnly    this excerpt can't be edited (a removed-lines hunk)
//   data        anything, handed back untouched
//   marks       [{ from, to, class, data? }] doc offsets within the excerpt;
//               mapped through edits (search hits, a word-level diff)
//   lineClasses [{ line, class }] 0-based line within the excerpt (diff +/−)
//
// handle
//   view, state                     the EditorView / its current state
//   files()        → FileSpec[] with each excerpt extended by
//                    { current, dirty, docFrom, docTo } (empty files dropped)
//   dirtyPaths()   → paths with at least one edited excerpt
//   edits()        → [{ path, edits: [{ from, to, insert }] }] raw offsets into
//                    `base`, ascending — a CodeMirror change spec, or the input
//                    to workspaceEdit.js applyEdits
//   locate(pos?)   → { path, fi, ei, line, col, file, excerpt } (1-based line /
//                    col in the file) for a buffer offset, default the caret
//   rangeOf(path, ei) → { from, to } buffer range of one excerpt
//   marks(cls)     → [{ from, to, data }] current buffer ranges of a mark class
//   addMarks([{ from, to, class, data? }])   buffer offsets
//   setFiles(files)            replace everything (fresh undo history)
//   replaceFile(path, spec|null)  swap one file's excerpts (a reload); the
//                    other files keep their edits. null removes the file.
//   markSaved(path, plan)      after a write: plan is excerpts.js
//                    planFileWrite's ok result; the file's base and excerpt
//                    originals become what was written, so it reads clean
//   setFileStatus(path, status)   repaint that header with ctx.status
//   focus(), destroy()
//
// How it holds together: the document is every excerpt's text joined by one
// "\n" (excerpts.js layout). Those seam newlines belong to no excerpt, and a
// changeFilter refuses any change to them, so an edit can't merge two
// excerpts or leak across a file boundary — a delete across a seam is clipped
// to the two sides. Headers, separators and bars are block widgets sitting at
// an excerpt's first position, so they are never part of the text. Each
// excerpt's range is mapped through every change (start sticks left, end
// sticks right), so typing at either edge of an excerpt lands inside it.
import {
  EditorState, EditorView, Compartment, Facet, StateField, StateEffect,
  Decoration, WidgetType, RangeSet, keymap, lineNumbers, drawSelection, history,
  defaultKeymap, historyKeymap, highlightSelectionMatches, highlightActiveLine,
  highlightActiveLineGutter, highlightSpecialChars, rectangularSelection,
} from "../vendor/codemirror/codemirror.js";
import { layout, spanAt, excerptLineCol, fileEdits, eolOf } from "./excerpts.js";

// --- State ------------------------------------------------------------------

const config = Facet.define({ combine: (v) => v[0] ?? {} });
const setLayout = StateEffect.define();
const patchLayout = StateEffect.define(); // { files?, status? } — no doc change
const addMarksEffect = StateEffect.define();

/// A fresh layout value for `files`: per-span bookkeeping, nothing dirty.
function freshLayout(files, status = new Map()) {
  const { doc, spans } = layout(files);
  return {
    doc,
    value: { files, status, spans: spans.map((s) => ({ ...s, dirty: false })) },
  };
}

function isDirty(doc, L, s) {
  return doc.sliceString(s.from, s.to) !== (L.files[s.fi].excerpts[s.ei].text ?? "");
}

const layoutField = StateField.define({
  create: () => ({ files: [], status: new Map(), spans: [] }),
  update(L, tr) {
    for (const e of tr.effects) {
      if (e.is(setLayout)) {
        const { fresh, ...value } = e.value;
        return value;
      }
    }
    let next = L;
    if (tr.docChanged) {
      const touched = [];
      tr.changes.iterChangedRanges((fromA, toA) => touched.push([fromA, toA]));
      const hit = (s) => touched.some(([a, b]) => a <= s.to && b >= s.from);
      next = {
        ...L,
        spans: L.spans.map((s) => ({
          ...s,
          from: tr.changes.mapPos(s.from, -1),
          to: tr.changes.mapPos(s.to, 1),
          touched: hit(s),
        })),
      };
      next.spans = next.spans.map(({ touched: t, ...s }) =>
        t ? { ...s, dirty: isDirty(tr.newDoc, next, s) } : s);
    }
    for (const e of tr.effects) {
      if (!e.is(patchLayout)) continue;
      next = { ...next, ...e.value };
      if (e.value.files) next.spans = next.spans.map((s) => ({ ...s, dirty: isDirty(tr.newDoc, next, s) }));
    }
    return next;
  },
});

/// Mark and line decorations from the specs, mapped through every edit.
function markRanges(files, spans) {
  const out = [];
  for (const s of spans) {
    const ex = files[s.fi].excerpts[s.ei];
    for (const m of ex.marks || []) {
      const from = s.from + Math.max(0, m.from);
      const to = s.from + Math.min(m.to, s.to - s.from);
      if (to > from) out.push(Decoration.mark({ class: m.class, data: m.data }).range(from, to));
    }
    if (ex.lineClasses?.length) {
      const starts = [s.from];
      const text = ex.text ?? "";
      for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(s.from + i + 1);
      for (const lc of ex.lineClasses) {
        if (starts[lc.line] != null) out.push(Decoration.line({ class: lc.class }).range(starts[lc.line]));
      }
    }
  }
  return out;
}

const specMarks = (files, spans) => RangeSet.of(markRanges(files, spans), true);

const markField = StateField.define({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      // A structural change adds the marks of the excerpts it brought in;
      // the ones it replaced went with their text in the map above.
      if (e.is(setLayout)) set = set.update({ add: markRanges(e.value.files, e.value.fresh ?? []), sort: true });
      else if (e.is(addMarksEffect)) {
        set = set.update({
          add: e.value
            .filter((m) => m.to > m.from)
            .map((m) => Decoration.mark({ class: m.class, data: m.data }).range(m.from, m.to)),
          sort: true,
        });
      }
    }
    return set;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/// The seams, plus every read-only excerpt, are off limits. Edits elsewhere
/// pass; one that crosses a seam is clipped to the parts on either side.
const guard = EditorState.changeFilter.of((tr) => {
  if (tr.isUserEvent("multibuffer.layout")) return true;
  const L = tr.startState.field(layoutField);
  const cfg = tr.startState.facet(config);
  const ranges = [];
  const locked = [];
  L.spans.forEach((s, k) => {
    const next = L.spans[k + 1];
    if (next) ranges.push(s.to, next.from);
    if (cfg.readOnly || L.files[s.fi].readOnly || L.files[s.fi].excerpts[s.ei].readOnly) {
      ranges.push(s.from, s.to);
      locked.push(s);
    }
  });
  // A pure insertion at the edge of a read-only excerpt would join it (the
  // filter only suppresses changes *inside* a range), so those are refused
  // outright.
  let refuse = false;
  tr.changes.iterChanges((fromA, toA) => {
    if (fromA === toA && locked.some((s) => fromA >= s.from && fromA <= s.to)) refuse = true;
  });
  if (refuse) return false;
  return ranges;
});

// --- Widgets ------------------------------------------------------------------

class Block extends WidgetType {
  constructor(key, make) {
    super();
    this.key = key;
    this.make = make;
  }
  eq(other) { return other.key === this.key; }
  toDOM() {
    const el = this.make() ?? document.createElement("div");
    el.setAttribute("contenteditable", "false");
    return el;
  }
  ignoreEvent() { return true; }
  get estimatedHeight() { return 24; }
}

function defaultHeader(file, ctx) {
  const el = document.createElement("div");
  el.className = "cm-mb-header";
  const name = document.createElement("span");
  name.className = "cm-mb-path";
  name.textContent = file.label ?? file.path;
  const meta = document.createElement("span");
  meta.className = "cm-mb-meta";
  const n = ctx.excerpts;
  meta.textContent = `${n} ${n === 1 ? "excerpt" : "excerpts"}${ctx.dirty ? " · edited" : ""}`;
  el.append(name, meta);
  return el;
}

function defaultSeparator(hidden) {
  const el = document.createElement("div");
  el.className = "cm-mb-sep";
  el.textContent = `⋯ ${hidden} ${hidden === 1 ? "line" : "lines"}`;
  return el;
}

const widgets = EditorView.decorations.compute([layoutField, config], (state) => {
  const L = state.field(layoutField);
  const cfg = state.facet(config);
  const header = cfg.renderHeader ?? defaultHeader;
  const sep = cfg.renderSeparator ?? defaultSeparator;
  const out = [];
  const dirtyBy = new Map();
  const countBy = new Map();
  for (const s of L.spans) {
    if (s.dirty) dirtyBy.set(s.fi, true);
    countBy.set(s.fi, (countBy.get(s.fi) ?? 0) + 1);
  }
  let lastFi = -1;
  for (const s of L.spans) {
    const file = L.files[s.fi];
    const ex = file.excerpts[s.ei];
    const status = L.status.get(file.path) ?? null;
    const st = JSON.stringify(status);
    if (s.fi !== lastFi) {
      const ctx = { fi: s.fi, dirty: !!dirtyBy.get(s.fi), status, excerpts: countBy.get(s.fi) };
      const key = `h|${file.path}|${ctx.dirty}|${ctx.excerpts}|${st}|${cfg.widgetKey?.(file, null, ctx) ?? ""}`;
      out.push(Decoration.widget({ widget: new Block(key, () => header(file, ctx)), block: true, side: -3 }).range(s.from));
    } else if (ex.hiddenBefore > 0) {
      const key = `s|${ex.hiddenBefore}`;
      out.push(Decoration.widget({ widget: new Block(key, () => sep(ex.hiddenBefore, file, ex)), block: true, side: -2 }).range(s.from));
    }
    lastFi = s.fi;
    if (cfg.renderExcerptBar) {
      const ctx = { fi: s.fi, ei: s.ei, dirty: s.dirty, status };
      const key = `b|${file.path}|${s.ei}|${s.dirty}|${st}|${cfg.widgetKey?.(file, ex, ctx) ?? ""}`;
      out.push(Decoration.widget({
        widget: new Block(key, () => cfg.renderExcerptBar(file, ex, ctx)), block: true, side: -1,
      }).range(s.from));
    }
  }
  return Decoration.set(out, true);
});

/// File line numbers in the gutter: excerpt k's first line is its startLine.
function fileLineNumbers() {
  return lineNumbers({
    formatNumber(n, state) {
      const L = state.field(layoutField, false);
      if (!L?.spans.length || n > state.doc.lines) return "";
      const k = spanAt(L.spans, state.doc.line(n).from);
      const s = L.spans[k];
      const ex = L.files[s.fi].excerpts[s.ei];
      return String(ex.startLine + (n - state.doc.lineAt(s.from).number) + 1);
    },
  });
}

// --- The state -------------------------------------------------------------------

const themeSlot = new Compartment();

/// The EditorState for `files` — every extension the multibuffer needs. The
/// view-free half of createExcerptView, exported for tests.
export function createExcerptState(files, opts = {}) {
  const { doc, value } = freshLayout(normalizeFiles(files));
  return EditorState.create({
    doc,
    extensions: [
      config.of(opts),
      layoutField.init(() => value),
      markField.init(() => specMarks(value.files, value.spans)),
      guard,
      ...(opts.extensions ?? []),
      ...(opts.readOnly ? [EditorState.readOnly.of(true)] : []),
      ...(opts.lineNumbers === false ? [] : [fileLineNumbers(), highlightActiveLineGutter()]),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      EditorState.allowMultipleSelections.of(true),
      rectangularSelection(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      widgets,
      keymap.of([...defaultKeymap, ...historyKeymap]),
      themeSlot.of(opts.theme ? opts.theme() : []),
      EditorView.editorAttributes.of({ class: "cm-multibuffer" }),
    ],
  });
}

/// Specs as given, plus the bits the rest of the file relies on.
function normalizeFiles(files) {
  return (files || []).map((f) => ({
    ...f,
    eol: f.eol ?? (f.base != null ? eolOf(f.base) : "\n"),
    excerpts: (f.excerpts || []).map((ex) => ({ ...ex, text: ex.text ?? "" })),
  }));
}

// --- Reading the state (all pure over an EditorState) ------------------------------

export function stateFiles(state) {
  const L = state.field(layoutField);
  const out = L.files.map((f) => ({ ...f, excerpts: [] }));
  for (const s of L.spans) {
    const ex = L.files[s.fi].excerpts[s.ei];
    out[s.fi].excerpts.push({
      ...ex,
      current: state.doc.sliceString(s.from, s.to),
      dirty: s.dirty,
      docFrom: s.from,
      docTo: s.to,
    });
  }
  return out.filter((f) => f.excerpts.length);
}

export const stateDirtyPaths = (state) => {
  const L = state.field(layoutField);
  return [...new Set(L.spans.filter((s) => s.dirty).map((s) => L.files[s.fi].path))];
};

export function stateEdits(state) {
  return stateFiles(state)
    .filter((f) => f.excerpts.some((e) => e.dirty))
    .map((f) => ({ path: f.path, edits: fileEdits(f.excerpts, f.excerpts.map((e) => e.current), f.eol) }));
}

export function stateLocate(state, pos = state.selection.main.head) {
  const L = state.field(layoutField);
  const k = spanAt(L.spans, pos);
  if (k < 0) return null;
  const s = L.spans[k];
  const file = L.files[s.fi];
  const excerpt = file.excerpts[s.ei];
  const { line, col } = excerptLineCol(excerpt, state.doc.sliceString(s.from, s.to), pos - s.from);
  return { path: file.path, fi: s.fi, ei: s.ei, line: line + 1, col: col + 1, file, excerpt };
}

export function stateMarks(state, cls) {
  const out = [];
  state.field(markField).between(0, state.doc.length, (from, to, deco) => {
    if (deco.spec.class === cls && to > from) out.push({ from, to, data: deco.spec.data });
  });
  return out;
}

/// The transaction spec that swaps one file's excerpts for `spec`'s (null:
/// remove the file). Other files' spans are mapped, so their edits survive.
export function replaceFileSpec(state, path, spec) {
  const L = state.field(layoutField);
  const fi = L.files.findIndex((f) => f.path === path);
  const files = [...L.files];
  const nextFile = spec ? normalizeFiles([spec])[0] : null;
  if (fi < 0) {
    if (!nextFile) return null;
    // A file new to the buffer goes at the end.
    files.push(nextFile);
    const { doc, spans } = layout([nextFile]);
    const at = state.doc.length;
    const sep = L.spans.length ? 1 : 0;
    const added = spans.map((s) => ({ ...s, fi: files.length - 1, from: s.from + at + sep, to: s.to + at + sep, dirty: false }));
    return {
      changes: { from: at, insert: (sep ? "\n" : "") + doc },
      effects: setLayout.of({ ...L, files, spans: [...L.spans, ...added], fresh: added }),
      userEvent: "multibuffer.layout",
    };
  }
  const mine = L.spans.filter((s) => s.fi === fi);
  const others = L.spans.filter((s) => s.fi !== fi);
  const A = mine[0]?.from;
  const B = mine[mine.length - 1]?.to;
  files[fi] = nextFile ?? { ...L.files[fi], excerpts: [] };
  const { doc, spans } = layout([files[fi]]);
  let change;
  let insertAt;
  if (!mine.length) {
    // Present but empty (removed earlier): re-add at the end.
    insertAt = state.doc.length + (L.spans.length ? 1 : 0);
    change = { from: state.doc.length, insert: (L.spans.length ? "\n" : "") + doc };
    if (!spans.length) return null;
  } else if (spans.length) {
    insertAt = A;
    change = { from: A, to: B, insert: doc };
  } else {
    const before = L.spans.some((s) => s.to === A - 1);
    change = before ? { from: A - 1, to: B } : { from: A, to: Math.min(state.doc.length, B + 1) };
  }
  const cs = state.changes(change);
  const mapped = others.map((s) => ({ ...s, from: cs.mapPos(s.from, -1), to: cs.mapPos(s.to, 1) }));
  const fresh = spans.map((s) => ({ ...s, fi, from: s.from + insertAt, to: s.to + insertAt, dirty: false }));
  const all = [...mapped, ...fresh].sort((a, b) => a.from - b.from);
  return {
    changes: cs,
    effects: setLayout.of({ ...L, files, spans: all, fresh }),
    userEvent: "multibuffer.layout",
  };
}

/// After a write: the file's base becomes what was written and each placed
/// excerpt's original becomes its written text and position.
export function markSavedSpec(state, path, plan) {
  const L = state.field(layoutField);
  const fi = L.files.findIndex((f) => f.path === path);
  if (fi < 0 || !plan?.ok) return null;
  const f = L.files[fi];
  const files = [...L.files];
  files[fi] = {
    ...f,
    base: plan.text,
    excerpts: f.excerpts.map((ex, i) => (plan.excerpts[i] ? { ...ex, ...plan.excerpts[i] } : ex)),
  };
  const status = new Map(L.status);
  status.delete(path);
  return { effects: patchLayout.of({ files, status }) };
}

export function fileStatusSpec(state, path, value) {
  const status = new Map(state.field(layoutField).status);
  if (value == null) status.delete(path);
  else status.set(path, value);
  return { effects: patchLayout.of({ status }) };
}

// --- The view ----------------------------------------------------------------------

export function createExcerptView(opts) {
  let handle;
  const listener = EditorView.updateListener.of((u) => {
    if (u.docChanged || u.transactions.some((t) => t.effects.length)) opts.onChange?.(handle);
  });
  const cfg = { ...opts, extensions: [...(opts.extensions ?? []), listener] };
  const make = (files) => createExcerptState(files, cfg);
  const view = new EditorView({ parent: opts.parent, state: make(opts.files) });
  const onTheme = () => {
    if (cfg.theme) view.dispatch({ effects: themeSlot.reconfigure(cfg.theme()) });
  };
  window.addEventListener("theme-changed", onTheme);

  const run = (spec) => {
    if (spec) view.dispatch(spec);
  };
  handle = {
    view,
    get state() { return view.state; },
    files: () => stateFiles(view.state),
    dirtyPaths: () => stateDirtyPaths(view.state),
    edits: () => stateEdits(view.state),
    locate: (pos) => stateLocate(view.state, pos),
    marks: (cls) => stateMarks(view.state, cls),
    addMarks: (list) => run({ effects: addMarksEffect.of(list) }),
    rangeOf(path, ei) {
      const L = view.state.field(layoutField);
      const fi = L.files.findIndex((f) => f.path === path);
      const s = L.spans.find((x) => x.fi === fi && x.ei === ei);
      return s ? { from: s.from, to: s.to } : null;
    },
    setFiles(files) {
      view.setState(make(files));
      cfg.onChange?.(handle);
    },
    replaceFile: (path, spec) => run(replaceFileSpec(view.state, path, spec)),
    markSaved: (path, plan) => run(markSavedSpec(view.state, path, plan)),
    setFileStatus: (path, status) => run(fileStatusSpec(view.state, path, status)),
    focus: () => view.focus(),
    destroy() {
      window.removeEventListener("theme-changed", onTheme);
      view.destroy();
    },
  };
  return handle;
}
