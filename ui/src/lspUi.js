// LSP-powered editor UI: diagnostics (squiggles + gutter dots + status-line
// counts), symbol hover, and a completion source — wired into CodeMirror in
// ui/src/editor.js via createLspUi().extensions().
//
// The vendored CM bundle deliberately excludes @codemirror/lint, hoverTooltip
// and the gutter API, so everything here is built on the primitives it does
// export: mark decorations for the squiggles, a hand-positioned overlay inside
// .cm-gutters for the dots, and a plain fixed-position popover for hover.
// The pure LSP↔CM mapping lives in lspMap.js (tested); this module is the DOM.
import { listen } from "./tauri.js";
import { lspHover, lspCompletion } from "./lsp.js";
import { renderMarkdown } from "./markdown.js";
import {
  mapDiagnostics, diagnosticCounts, hoverContents, mapCompletions,
} from "./lspMap.js";
import {
  EditorState, EditorView, StateField, Decoration,
} from "../vendor/codemirror/codemirror.js";

const HOVER_IDLE_MS = 500;
const SEV_RANK = { error: 0, warning: 1, info: 2, hint: 3 };

const marks = {
  error: Decoration.mark({ class: "cm-lsp-mark cm-lsp-error" }),
  warning: Decoration.mark({ class: "cm-lsp-mark cm-lsp-warning" }),
  info: Decoration.mark({ class: "cm-lsp-mark cm-lsp-info" }),
  hint: Decoration.mark({ class: "cm-lsp-mark cm-lsp-hint" }),
};

/// `ctx` is the editor's live context: doc() → { root, path, ext } for the
/// buffer in front (null when none), view() → the EditorView (null before the
/// first open). Returns { extensions, refresh }.
export function createLspUi(ctx) {
  // Latest publishDiagnostics per path, exactly as the server sent them —
  // they're re-mapped against the live text on every recompute, so edits made
  // after the publish still get clamped, position-correct squiggles.
  const diagStore = new Map();
  let storeVersion = 1;

  // path → mapped spans, recomputed lazily inside the state field.
  const field = StateField.define({
    create: (state) => build(state),
    update: (val, tr) =>
      tr.docChanged || val.version !== storeVersion ? build(tr.state) : val,
  });

  function build(state) {
    const path = ctx.doc()?.path;
    const mapped = path
      ? mapDiagnostics(diagStore.get(path) ?? [], state.doc.toString())
      : [];
    return {
      version: storeVersion,
      mapped,
      deco: Decoration.set(mapped.map((d) => marks[d.severity].range(d.from, d.to)), true),
    };
  }

  // Diagnostics are pushed, not requested: the Rust reader forwards every
  // textDocument/publishDiagnostics as lsp://diagnostics { path, diagnostics }.
  listen("lsp://diagnostics", (ev) => {
    const { path, diagnostics } = ev.payload ?? {};
    if (!path) return;
    diagStore.set(path, diagnostics ?? []);
    storeVersion++;
    const v = ctx.view();
    // An empty dispatch makes the field notice the new version; background
    // files keep their entry in the store for when their tab comes forward.
    if (v && ctx.doc()?.path === path) v.dispatch({});
  });

  /// Re-evaluate against the buffer now in front (tab switch, clear). The
  /// version bump forces the field to rebuild even though the doc didn't change.
  function refresh() {
    storeVersion++;
    hidePopover();
    const v = ctx.view();
    if (v && ctx.doc()) v.dispatch({});
    else paintCounts([]);
  }

  // --- Status-line counts ---
  let countEl = null;
  function paintCounts(mapped) {
    countEl ??= document.getElementById("editor-diag");
    if (!countEl) return;
    const c = diagnosticCounts(mapped);
    countEl.replaceChildren();
    for (const [sev, cls, glyph] of [["error", "err", "✕"], ["warning", "warn", "⚠"]]) {
      if (!c[sev]) continue;
      const s = document.createElement("span");
      s.className = cls;
      s.textContent = `${glyph} ${c[sev]}`;
      countEl.appendChild(s);
    }
    countEl.hidden = !countEl.childElementCount;
    countEl.title = `${c.error} error(s), ${c.warning} warning(s)`;
  }

  // --- Gutter dots ---
  // One dot per affected line, worst severity wins. The bundle exports no
  // gutter/GutterMarker, so this is an absolutely-positioned overlay inside
  // .cm-gutters (which spans the full document height and scrolls with it);
  // positions come from coordsAtPos inside a requestMeasure, and lines outside
  // the rendered viewport simply have no dot until they scroll in.
  function scheduleDots(view) {
    view.requestMeasure({
      read: (v) => {
        const gutters = v.dom.querySelector(".cm-gutters");
        if (!gutters) return null;
        const rect = gutters.getBoundingClientRect();
        const byLine = new Map();
        for (const d of v.state.field(field).mapped) {
          const cur = byLine.get(d.line);
          if (!cur || SEV_RANK[d.severity] < SEV_RANK[cur.severity]) byLine.set(d.line, d);
        }
        const dots = [];
        for (const d of byLine.values()) {
          const coords = v.coordsAtPos(Math.min(d.from, v.state.doc.length));
          if (!coords) continue; // outside the rendered viewport
          dots.push({ top: (coords.top + coords.bottom) / 2 - rect.top, severity: d.severity });
        }
        return { gutters, dots };
      },
      write: (m) => {
        if (!m) return;
        let layer = m.gutters.querySelector(".cm-lsp-dots");
        if (!layer) {
          layer = document.createElement("div");
          layer.className = "cm-lsp-dots";
          m.gutters.appendChild(layer);
        }
        layer.replaceChildren(...m.dots.map((d) => {
          const el = document.createElement("div");
          el.className = `cm-lsp-dot ${d.severity}`;
          el.style.top = `${d.top}px`;
          return el;
        }));
      },
    });
  }

  // --- Hover popover ---
  // ~500ms of mouse idle over the text requests textDocument/hover; any
  // diagnostics under the pointer ride along on top of the (markdown) hover
  // contents, so resting on a squiggle always explains it, server or not.
  let popEl = null;
  let hoverTimer = null;
  let hoverToken = 0; // bumped to invalidate an in-flight request
  let shown = null; // { from, to } the visible popover is anchored to

  function popover() {
    if (popEl) return popEl;
    popEl = document.createElement("div");
    popEl.className = "lsp-hover";
    popEl.hidden = true;
    // Mousing into the popover keeps it (scrollable docs); leaving it hides.
    popEl.addEventListener("mouseleave", () => hidePopover());
    document.body.appendChild(popEl);
    return popEl;
  }

  function hidePopover() {
    hoverToken++;
    shown = null;
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = null;
    if (popEl) popEl.hidden = true;
  }

  async function showHover(view, coords) {
    const d = ctx.doc();
    if (!d || ctx.view() !== view) return;
    const pos = view.posAtCoords(coords);
    if (pos == null) return;
    const token = ++hoverToken;
    const diags = view.state.field(field).mapped
      .filter((x) => x.from <= pos && pos <= x.to);
    const line = view.state.doc.lineAt(pos);
    const result = await lspHover({
      ...d, line: line.number - 1, character: pos - line.from,
      text: view.state.doc.toString(),
    });
    // Stale: the mouse moved on, the buffer changed hands, or we were hidden.
    if (token !== hoverToken || ctx.view() !== view || ctx.doc()?.path !== d.path) return;
    const md = hoverContents(result);
    if (!diags.length && !md) return;

    const el = popover();
    el.replaceChildren();
    for (const diag of diags) {
      const row = document.createElement("div");
      row.className = `lsp-hover-diag ${diag.severity}`;
      row.textContent = diag.source ? `${diag.source}: ${diag.message}` : diag.message;
      el.appendChild(row);
    }
    if (md) {
      const doc = document.createElement("div");
      doc.className = "lsp-hover-doc";
      renderMarkdown(doc, md); // XSS-safe (ui/src/markdown.js)
      el.appendChild(doc);
    }
    // Anchor under the hovered position; flip above when the bottom is tight.
    const at = view.coordsAtPos(pos) ?? { left: coords.x, top: coords.y, bottom: coords.y };
    el.hidden = false;
    const left = Math.min(at.left, window.innerWidth - el.offsetWidth - 8);
    let top = at.bottom + 4;
    if (top + el.offsetHeight > window.innerHeight - 8) top = at.top - el.offsetHeight - 4;
    el.style.left = `${Math.max(4, left)}px`;
    el.style.top = `${Math.max(4, top)}px`;
    const word = view.state.wordAt(pos);
    shown = { from: word?.from ?? pos, to: word?.to ?? pos };
  }

  const hoverHandlers = EditorView.domEventHandlers({
    mousemove(ev, view) {
      // A visible popover survives while the pointer stays on its anchor word.
      if (shown) {
        const pos = view.posAtCoords({ x: ev.clientX, y: ev.clientY });
        if (pos != null && pos >= shown.from && pos <= shown.to) return false;
        hidePopover();
      }
      if (hoverTimer) clearTimeout(hoverTimer);
      const coords = { x: ev.clientX, y: ev.clientY };
      hoverTimer = setTimeout(() => showHover(view, coords), HOVER_IDLE_MS);
      return false;
    },
    mouseleave(ev) {
      // Into the popover itself is not leaving.
      if (popEl && ev.relatedTarget && popEl.contains(ev.relatedTarget)) return false;
      hidePopover();
      return false;
    },
    wheel() {
      hidePopover();
      return false;
    },
  });

  // --- Completions ---
  // Queried through the same server/doc-sync path as definitions. CM itself
  // debounces (activateOnTyping delay) and aborts the context when the doc
  // changes or a newer query starts — `context.aborted` after the await is the
  // stale-response drop. No server (or an error) returns null, and the word /
  // language sources carry on alone.
  async function completionSource(context) {
    const d = ctx.doc();
    if (!d) return null;
    const word = context.matchBefore(/[\w$]+/);
    if (!word && !context.explicit) return null;
    const line = context.state.doc.lineAt(context.pos);
    const result = await lspCompletion({
      ...d, line: line.number - 1, character: context.pos - line.from,
      text: context.state.doc.toString(),
    });
    if (context.aborted || !result) return null;
    const { options, incomplete } = mapCompletions(result);
    if (!options.length) return null;
    return {
      from: word?.from ?? context.pos,
      options,
      // An incomplete list must be re-queried per keystroke; a complete one
      // can be filtered client-side while the token grows.
      validFor: incomplete ? undefined : /^[\w$]*$/,
    };
  }

  function extensions() {
    return [
      field,
      EditorView.decorations.from(field, (v) => v.deco),
      // Registered via state-level languageData so it merges with (and is
      // listed ahead of) the language's own completion sources.
      EditorState.languageData.of(() => [{ autocomplete: completionSource }]),
      hoverHandlers,
      EditorView.updateListener.of((u) => {
        const changed = u.state.field(field) !== u.startState.field(field);
        if (changed) paintCounts(u.state.field(field).mapped);
        if (changed || u.docChanged || u.viewportChanged || u.geometryChanged) {
          scheduleDots(u.view);
        }
        if (u.docChanged) hidePopover();
      }),
    ];
  }

  return { extensions, refresh };
}
