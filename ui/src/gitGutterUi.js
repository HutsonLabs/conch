// Git change marks in the editor's gutter (#61): a dedicated CodeMirror gutter
// (.cm-git-gutter, before the line numbers) carrying a 3px bar per changed
// line — green added, blue modified — and a red triangle on the boundary
// where lines were removed. Clicking a mark opens a popover with the removed
// text and a "Revert" that puts the index's version back into the buffer.
//
// gitGutter.js decides *what* the marks are (pure, tested); this module
// paints them and owns the two CodeMirror pieces:
//  - gitMarksField: a RangeSet of GutterMarkers keyed by line start. Between
//    refreshes it is mapped through every change (RangeSet.map), so a mark
//    stays on its line while the user types above it, and a fresh diff after
//    the save trues everything up.
//  - the popover: a showTooltip field, so CodeMirror positions it against
//    the line and moves it on scroll. Any doc change closes it — the revert
//    it offers is one.
//
// The gutter used to be a hand-positioned overlay inside .cm-gutters (the
// bundle exported no gutter API then); the real gutter API replaced that —
// the elements are CodeMirror's own, sized and placed with the line numbers.
import {
  EditorView, StateField, StateEffect, RangeSet, RangeSetBuilder, GutterMarker, gutter,
  showTooltip, keymap,
} from "../vendor/codemirror/codemirror.js";
import { marksFromDiff, revertChange, createRefreshQueue } from "./gitGutter.js";

/// Replace every mark: marks[] (lines refer to the transaction's *new* doc)
/// or null to clear.
export const setGitMarks = StateEffect.define();
/// Remove one mark — the object setGitMarks installed, or the live view of
/// it gitMarkAt hands back (it carries `source`).
export const dropGitMark = StateEffect.define();

class GitMarker extends GutterMarker {
  constructor(mark) {
    super();
    this.mark = mark;
    // Position classes: a deletion after the last line hangs its triangle
    // off the bottom edge; one before the first line can't overhang the top
    // (the gutter clips), so it sits flush.
    const pos = mark.kind !== "deleted" ? "" : mark.atEnd ? " cm-git-at-end" : mark.line === 1 ? " cm-git-at-start" : "";
    this.elementClass = `cm-git-mark cm-git-${mark.kind}${pos}`;
  }
  eq(other) { return other.mark === this.mark; }
}

function buildSet(marks, doc) {
  const b = new RangeSetBuilder();
  const inDoc = marks.filter((m) => m.line >= 1 && m.line <= doc.lines);
  // A RangeSetBuilder wants its ranges in order; marks arrive per hunk, which
  // is in order too, but an EOF clamp can land one on a line already marked.
  inDoc.sort((x, y) => x.line - y.line);
  for (const m of inDoc) {
    const at = doc.line(m.line).from;
    b.add(at, at, new GitMarker(m));
  }
  return b.finish();
}

export const gitMarksField = StateField.define({
  create: () => RangeSet.empty,
  update(set, tr) {
    if (tr.docChanged) set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setGitMarks)) set = e.value ? buildSet(e.value, tr.state.doc) : RangeSet.empty;
      else if (e.is(dropGitMark)) {
        const gone = e.value;
        set = set.update({ filter: (_f, _t, v) => v.mark !== gone && v.mark !== gone?.source });
      }
    }
    return set;
  },
});

/// A mark as it stands now: `line` is where the marker actually sits after
/// mapping, and from/to are shifted by the same amount so revertChange acts
/// on the right lines. `source` is the object the field holds.
function liveMark(marker, pos, doc) {
  const m = marker.mark;
  const line = doc.lineAt(pos).number;
  const shift = line - m.line;
  return { ...m, line, from: m.from + shift, to: m.to + shift, source: m };
}

/// Every mark in `state`, in line order.
export function gitMarksIn(state) {
  const out = [];
  const it = state.field(gitMarksField, false)?.iter();
  for (; it && it.value; it.next()) out.push(liveMark(it.value, it.from, state.doc));
  return out;
}

/// The mark on buffer line `line` (1-based), or null.
export function gitMarkAt(state, line) {
  const set = state.field(gitMarksField, false);
  if (!set || line < 1 || line > state.doc.lines) return null;
  const at = state.doc.line(line).from;
  let found = null;
  set.between(at, at, (from, _to, v) => {
    if (from === at && !found) found = liveMark(v, from, state.doc);
  });
  return found;
}

// --- Popover (a showTooltip field) ---
// Value: { mark, pos } — the live mark and the doc position the tooltip is
// anchored to, fixed when it opens (any doc change closes it, so it never
// needs mapping) — or null.
const setPopover = StateEffect.define();

const popoverField = StateField.define({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setPopover)) v = e.value;
    // Any edit — the revert included — invalidates what the popover says.
    if (v && tr.docChanged) v = null;
    return v;
  },
  provide: (f) => showTooltip.from(f, (v) => (v ? popoverTooltip(v) : null)),
});

const KIND_TITLE = { added: "Added", modified: "Modified", deleted: "Removed" };

function popoverTooltip({ mark, pos }) {
  return {
    pos,
    above: false,
    arrow: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-git-popover";
      const head = document.createElement("div");
      head.className = "cm-git-popover-head";
      const title = document.createElement("span");
      title.className = "cm-git-popover-title";
      const n = mark.kind === "deleted" ? mark.oldLines.length : mark.to - mark.from + 1;
      const where = mark.kind === "deleted" ? ""
        : mark.from === mark.to ? ` · line ${mark.from}` : ` · lines ${mark.from}–${mark.to}`;
      title.textContent = `${KIND_TITLE[mark.kind]} ${n} line${n === 1 ? "" : "s"}${where}`;
      head.appendChild(title);
      const revert = document.createElement("button");
      revert.className = "cm-git-popover-act";
      revert.type = "button";
      revert.textContent = "Revert";
      revert.title = "Put the index's version of these lines back into the buffer";
      revert.addEventListener("click", () => {
        // Re-read the mark: the buffer may have moved since the click.
        const live = gitMarkAt(view.state, mark.line);
        const change = live && revertChange(live, view.state.doc);
        if (!change) return closePopover(view);
        view.dispatch({ changes: change, effects: [dropGitMark.of(live), setPopover.of(null)] });
        view.focus();
      });
      head.appendChild(revert);
      dom.appendChild(head);
      if (mark.oldLines?.length) {
        const pre = document.createElement("pre");
        pre.className = "cm-git-popover-old";
        pre.textContent = mark.oldLines.join("\n");
        dom.appendChild(pre);
      }
      return { dom, offset: { x: 0, y: 2 } };
    },
  };
}

function closePopover(view) {
  if (!view.state.field(popoverField)) return false;
  view.dispatch({ effects: setPopover.of(null) });
  return true;
}

/// Open the popover for the mark on `line`; a click on the mark already
/// open closes it. Anchored to the line's end for an EOF deletion (the
/// triangle hangs there), its start otherwise.
function togglePopover(view, line) {
  const mark = gitMarkAt(view.state, line);
  if (!mark) return closePopover(view);
  const open = view.state.field(popoverField);
  if (open && open.mark.source === mark.source) return closePopover(view);
  const ln = view.state.doc.line(mark.line);
  view.dispatch({ effects: setPopover.of({ mark, pos: mark.atEnd ? ln.to : ln.from }) });
  return true;
}

// --- The gutter itself ---
const gitGutter = gutter({
  class: "cm-git-gutter",
  markers: (view) => view.state.field(gitMarksField),
  domEventHandlers: {
    mousedown(view, block, ev) {
      if (ev.button !== 0) return false;
      const line = view.state.doc.lineAt(block.from).number;
      if (!gitMarkAt(view.state, line)) return false;
      ev.preventDefault();
      return togglePopover(view, line);
    },
  },
});

const closeHandlers = [
  EditorView.domEventHandlers({
    mousedown(ev, view) {
      // Anywhere but the popover (or a mark, which toggles it itself).
      if (!view.state.field(popoverField)) return false;
      const t = ev.target;
      if (t.closest?.(".cm-git-popover") || t.closest?.(".cm-git-gutter")) return false;
      closePopover(view);
      return false;
    },
  }),
  keymap.of([{ key: "Escape", run: closePopover }]),
];

// Palette from the app's theme tokens (--ctp-*, painted onto :root by
// themes.js) — the same green/blue/red the diff views use. Bars are an inset
// box-shadow so a marked element is exactly as wide as an unmarked one.
const theme = EditorView.theme({
  ".cm-git-gutter": { width: "0.5rem" },
  ".cm-git-gutter .cm-gutterElement": { position: "relative" },
  ".cm-git-gutter .cm-git-mark": { cursor: "pointer" },
  ".cm-git-gutter .cm-git-added": { boxShadow: "inset 3px 0 0 var(--ctp-green)" },
  ".cm-git-gutter .cm-git-modified": { boxShadow: "inset 3px 0 0 var(--ctp-blue)" },
  ".cm-git-gutter .cm-git-deleted::before": {
    content: '""', position: "absolute", left: "0", top: "-0.25rem", width: "0", height: "0",
    borderTop: "0.25rem solid transparent", borderBottom: "0.25rem solid transparent",
    borderLeft: "0.4375rem solid var(--ctp-red)",
  },
  ".cm-git-gutter .cm-git-deleted.cm-git-at-start::before": { top: "0" },
  ".cm-git-gutter .cm-git-deleted.cm-git-at-end::before": { top: "auto", bottom: "-0.25rem" },
  "&.cm-git-gutter-off .cm-git-gutter": { display: "none" },
  // The popover: the hover card's chrome (index.html .lsp-hover), inside
  // CodeMirror's tooltip layer.
  ".cm-tooltip.cm-git-popover": {
    background: "var(--surface)", border: "1px solid var(--border)", borderRadius: "0.5rem",
    color: "var(--text-alt)", fontSize: "0.75rem", maxWidth: "36rem",
    boxShadow: "0 0.375rem 1.25rem hsla(0, 0%, 0%, 0.4)",
  },
  ".cm-git-popover-head": {
    display: "flex", alignItems: "center", gap: "0.5rem", padding: "0.375rem 0.625rem",
    fontFamily: "var(--font-ui)",
  },
  ".cm-git-popover-title": { flex: "1", color: "var(--subtext)" },
  ".cm-git-popover-act": {
    border: "0", cursor: "pointer", background: "var(--bg-alt)", color: "var(--text-alt)",
    borderRadius: "0.25rem", padding: "0.0625rem 0.5rem", fontSize: "0.6875rem",
    fontFamily: "var(--font-ui)",
  },
  ".cm-git-popover-act:hover": { background: "var(--ctp-red)", color: "var(--bg)" },
  ".cm-git-popover-old": {
    margin: "0", padding: "0.375rem 0.625rem", maxHeight: "12rem", overflow: "auto",
    borderTop: "1px solid var(--border)", fontFamily: "var(--font-mono)",
    fontSize: "0.6875rem", color: "var(--ctp-red)", whiteSpace: "pre",
  },
});

/// The extension set, state-only pieces first so a test can build an
/// EditorState from it without a DOM.
export function gitGutterExtension() {
  return [gitMarksField, popoverField, gitGutter, closeHandlers, theme];
}

/// The editor pane's controller. `ctx`:
///   view()        → the EditorView (null before the first open)
///   doc()         → { root, file, conn, path } for the buffer in front, or
///                   null when nothing should be marked (no file, outside a
///                   repo, untracked, or clean per the status snapshot)
///   fetchDiff(d)  → Promise<string>: `git diff -U0` for d on d's host
///   enabled()     → the editorGitGutter preference
export function createGitGutter(ctx) {
  const queue = createRefreshQueue({
    current: () => (ctx.enabled() ? ctx.doc() : null),
    fetch: ctx.fetchDiff,
    apply: (text) => {
      const view = ctx.view();
      if (!view) return;
      const marks = text == null ? null : marksFromDiff(text, { lines: view.state.doc.lines });
      view.dispatch({ effects: [setGitMarks.of(marks), setPopover.of(null)] });
    },
  });
  // The preference hides the gutter through a class on the editor; the
  // attribute is re-evaluated on every update, and applySetting dispatches one.
  const hidden = EditorView.editorAttributes.of(() => (ctx.enabled() ? null : { class: "cm-git-gutter-off" }));
  return {
    extensions: () => [...gitGutterExtension(), hidden],
    refresh: () => queue.refresh(),
    schedule: (ms) => queue.schedule(ms),
    clear: () => queue.clear(),
    /// editorGitGutter flipped: off clears (and the fetch is skipped from
    /// now on); on fetches straight away.
    applySetting: () => (ctx.enabled() ? queue.refresh() : queue.clear()),
  };
}
