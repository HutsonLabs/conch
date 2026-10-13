// LSP-powered editor UI: diagnostics (through @codemirror/lint: squiggles,
// gutter markers, tooltip, Problems panel, plus the status-line counts),
// symbol hover, signature help and a completion source — wired into
// CodeMirror in ui/src/editor.js via createLspUi().extensions(). The
// completion source is the exception: it is returned, not registered, and
// completion.js chains it ahead of the word/snippet fallback so a server
// that answers is never mixed with every word in the file.
//
// Diagnostics are lint's to draw: the server's publishDiagnostics is mapped
// (lspMap.js) and handed to setDiagnostics, and lint keeps the ranges right
// through later edits, shows the message on hover, and walks them with
// F8/⇧F8/⌘⇧M (lspLint.js, the pure half of this). What remains here is the
// DOM: the header counts, the fixed-position popover for hover *contents*
// (symbol docs — the bundle's hoverTooltip is lint's, for squiggles), and
// the signature-help popover.
import { listen } from "./tauri.js";
import { lspHover, lspCompletion, lspSignatureHelp } from "./lsp.js";
import { renderMarkdown } from "./markdown.js";
import { getSetting } from "./settings.js";
import {
  diagnosticCounts, docOffset, hoverContents, mapCompletions, signatureInfo,
} from "./lspMap.js";
import {
  lintExtensions, publishDiagnostics, currentDiagnostics, diagnosticsAt,
  diagnosticsChanged,
} from "./lspLint.js";
import { EditorView } from "../vendor/codemirror/codemirror.js";
import { edEl } from "./editorDom.js";

const HOVER_IDLE_MS = 500;
// Signature help chases the caret, so it's debounced hard enough that holding
// a key down doesn't queue a request per character, and loose enough that it
// keeps up with normal typing.
const SIG_IDLE_MS = 120;

/// `ctx` is the editor's live context: doc() → { root, path, ext } for the
/// buffer in front (null when none), view() → the EditorView (null before the
/// first open). Returns { extensions, refresh, rawDiagnosticsIn, … }.
export function createLspUi(ctx) {
  // Latest publishDiagnostics per path, exactly as the server sent them. The
  // buffer in front gets each publish dispatched into its lint state as it
  // arrives; a background file keeps its entry here until its tab comes
  // forward and refresh() applies it.
  const diagStore = new Map();

  // Diagnostics are pushed, not requested: the Rust reader forwards every
  // textDocument/publishDiagnostics as lsp://diagnostics { path, diagnostics }.
  listen("lsp://diagnostics", (ev) => {
    const { path, diagnostics } = ev.payload ?? {};
    if (!path) return;
    diagStore.set(path, diagnostics ?? []);
    // Every view showing the file — editor.js has one per panel showing files.
    if (ctx.eachView) {
      ctx.eachView((v, p) => { if (p === path) v.dispatch(publishDiagnostics(v.state, diagnostics ?? [])); });
      return;
    }
    const v = ctx.view();
    if (v && ctx.doc()?.path === path) v.dispatch(publishDiagnostics(v.state, diagnostics ?? []));
  });

  /// Re-key to the buffer now in front (tab switch, clear): its last publish
  /// goes into its lint state — an empty one when nothing has arrived, which
  /// also clears the counts — and the popover, anchored to the old buffer,
  /// goes away.
  function refresh() {
    hidePopover();
    const v = ctx.view();
    const path = ctx.doc()?.path;
    if (v && path) v.dispatch(publishDiagnostics(v.state, diagStore.get(path) ?? []));
    else paintCounts([]);
  }

  // --- Status-line counts ---
  function paintCounts(diags) {
    // The current editor group's (editorDom.js) — never cached: every panel
    // showing files has its own.
    const countEl = edEl("editor-diag");
    if (!countEl) return;
    const c = diagnosticCounts(diags);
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

  // --- Hover popover ---
  // ~500ms of mouse idle over the text requests textDocument/hover and shows
  // the (markdown) contents. A squiggle under the pointer is lint's: its own
  // tooltip explains the diagnostic, and this popover stays out of the way
  // rather than stacking symbol docs on top of it.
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
    if (diagnosticsAt(view.state, pos).length) return; // lint's tooltip has this spot
    const token = ++hoverToken;
    const line = view.state.doc.lineAt(pos);
    const result = await lspHover({
      ...d, line: line.number - 1, character: pos - line.from,
      text: view.state.doc.toString(),
    });
    // Stale: the mouse moved on, the buffer changed hands, or we were hidden.
    if (token !== hoverToken || ctx.view() !== view || ctx.doc()?.path !== d.path) return;
    const md = hoverContents(result);
    if (!md) return;

    const el = popover();
    el.replaceChildren();
    const doc = document.createElement("div");
    doc.className = "lsp-hover-doc";
    renderMarkdown(doc, md); // XSS-safe (ui/src/markdown.js)
    el.appendChild(doc);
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

  // --- Signature help ---
  // The one LSP surface that appears without being asked for, so it is
  // deliberately narrow about when: typing `(` or `,` opens it, and once open
  // it follows the caret (re-querying so the highlighted parameter tracks the
  // argument you're on) until the server says there's no signature here — the
  // close paren, or the caret leaving the call — or Escape.
  //
  // It is never opened by a plain cursor move: resting inside an existing
  // call shouldn't grow a popover, and CM's own completion tooltip is usually
  // the thing you want visible while typing an identifier.
  let sigEl = null;
  let sigTimer = null;
  let sigToken = 0;
  let sigOpen = false;

  function signaturePopover() {
    if (sigEl) return sigEl;
    sigEl = document.createElement("div");
    sigEl.className = "lsp-signature";
    sigEl.hidden = true;
    document.body.appendChild(sigEl);
    return sigEl;
  }

  function hideSignature() {
    sigToken++;
    sigOpen = false;
    if (sigTimer) clearTimeout(sigTimer);
    sigTimer = null;
    if (sigEl) sigEl.hidden = true;
  }

  /// True when a signature popover was visible and is now dismissed — the
  /// Escape binding's "did I handle this key" answer.
  function dismissSignature() {
    if (!sigOpen) return false;
    hideSignature();
    return true;
  }

  function paintSignature(view, info) {
    const el = signaturePopover();
    el.replaceChildren();
    if (info.count > 1) {
      const badge = document.createElement("span");
      badge.className = "lsp-sig-count";
      badge.textContent = `${info.index + 1}/${info.count}`;
      el.appendChild(badge);
    }
    const label = document.createElement("span");
    label.className = "lsp-sig-label";
    if (info.activeRange) {
      const [from, to] = info.activeRange;
      label.appendChild(document.createTextNode(info.label.slice(0, from)));
      const active = document.createElement("span");
      active.className = "lsp-sig-param";
      active.textContent = info.label.slice(from, to);
      label.appendChild(active);
      label.appendChild(document.createTextNode(info.label.slice(to)));
    } else {
      label.textContent = info.label;
    }
    el.appendChild(label);
    if (info.doc) {
      const doc = document.createElement("div");
      doc.className = "lsp-sig-doc";
      doc.textContent = info.doc;
      el.appendChild(doc);
    }

    // Above the caret by default: below is where the completion tooltip goes,
    // and two stacked popovers over the line you're typing is unreadable.
    const at = view.coordsAtPos(view.state.selection.main.head);
    if (!at) return hideSignature();
    el.hidden = false;
    sigOpen = true;
    const left = Math.min(at.left, window.innerWidth - el.offsetWidth - 8);
    let top = at.top - el.offsetHeight - 6;
    if (top < 4) top = at.bottom + 6;
    el.style.left = `${Math.max(4, left)}px`;
    el.style.top = `${top}px`;
  }

  async function querySignature(view) {
    const d = ctx.doc();
    if (!d || ctx.view() !== view) return hideSignature();
    const token = ++sigToken;
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    const result = await lspSignatureHelp({
      ...d, line: line.number - 1, character: pos - line.from,
      text: view.state.doc.toString(),
    });
    // Stale: the caret moved on, the buffer changed hands, or we were hidden.
    if (token !== sigToken || ctx.view() !== view || ctx.doc()?.path !== d.path) return;
    const info = signatureInfo(result);
    if (!info) return hideSignature();
    paintSignature(view, info);
  }

  function scheduleSignature(view) {
    if (sigTimer) clearTimeout(sigTimer);
    sigTimer = setTimeout(() => {
      sigTimer = null;
      querySignature(view);
    }, SIG_IDLE_MS);
  }

  /// Decide, from one update, whether signature help should run. `opened` is
  /// true when the edit itself is a call-opening character.
  function signatureUpdate(u) {
    if (!getSetting("lspSignatureHelp")) {
      if (sigOpen) hideSignature();
      return;
    }
    if (u.docChanged) {
      let opens = false;
      u.changes.iterChanges((_fa, _ta, _fb, _tb, inserted) => {
        const s = inserted.toString();
        if (s.includes("(") || s.includes(",")) opens = true;
      });
      if (opens || sigOpen) return scheduleSignature(u.view);
      return;
    }
    // A caret move only refreshes an already-open popover; if the caret left
    // the call the next reply comes back empty and closes it.
    if (u.selectionSet && sigOpen) scheduleSignature(u.view);
  }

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
      ...lintExtensions(),
      // completionSource is not registered here: completion.js chains it
      // ahead of the word/snippet fallback and registers the chain.
      hoverHandlers,
      EditorView.updateListener.of((u) => {
        if (diagnosticsChanged(u.transactions)) paintCounts(currentDiagnostics(u.state));
        if (u.docChanged) hidePopover();
        signatureUpdate(u);
      }),
    ];
  }

  /// Diagnostics overlapping an LSP range, exactly as the server published
  /// them — the code-action request needs them verbatim as its context, since
  /// that's what a server keys its quick fixes off. Read from the lint state
  /// of the buffer in front (each mapped diagnostic carries its raw original),
  /// so the answer follows edits the server hasn't been told about yet.
  function rawDiagnosticsIn(path, range) {
    const v = ctx.view();
    if (!v || !range || ctx.doc()?.path !== path) return [];
    const doc = v.state.doc;
    return diagnosticsAt(v.state, docOffset(doc, range.start), docOffset(doc, range.end ?? range.start))
      .map((d) => d.raw)
      .filter(Boolean);
  }

  return {
    extensions, refresh, rawDiagnosticsIn, dismissSignature, hideSignature, completionSource,
  };
}
