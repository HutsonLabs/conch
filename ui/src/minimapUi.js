// The editor minimap — a strip down the right edge of a code buffer, the whole
// file in miniature (minimap.js has the arithmetic). Each line is drawn as its
// ink in its syntax colours, with what is worth finding marked over it: git
// changes as bars down the left edge (the change gutter's colours), errors
// and warnings on the right, the caret's line across. The box is the
// viewport; click or drag anywhere on the strip to scroll there.
//
// One canvas per editor view, redrawn on the next frame after anything that
// moves it — an edit, a scroll, a resize, the caret, a new diagnostic or git
// mark. Only the lines on the strip are read, so a long file costs what a
// short one does. Prose (markdown) buffers don't get one: their headings are
// the map, and the outline already draws it.

import { ViewPlugin, EditorView, forEachDiagnostic, highlightTree, syntaxTree } from "../vendor/codemirror/codemirror.js";
import { gitMarksIn } from "./gitGutterUi.js";
import { layout, lineAtY, scrollFor, inkRuns, WIDTH_PX, LINE_PX, CHAR_PX, PAD_PX } from "./minimap.js";

let made = null; // { highlighter, ext } — one plugin, so a reconfigure that changes nothing is free

/// The minimap as editor extensions. `highlighter` is the editor's
/// HighlightStyle, so the ink is the buffer's own colours.
export function minimapExtension(highlighter) {
  if (made?.highlighter !== highlighter) {
    made = {
      highlighter,
      ext: [
        EditorView.editorAttributes.of({ class: "cm-has-minimap" }),
        ViewPlugin.define((view) => new Minimap(view, highlighter)),
      ],
    };
  }
  return made.ext;
}

class Minimap {
  constructor(view, highlighter) {
    this.view = view;
    this.highlighter = highlighter;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "cm-minimap";
    this.canvas.setAttribute("aria-hidden", "true");
    view.dom.appendChild(this.canvas);
    this.raf = 0;
    this.colors = new Map(); // highlight class -> CSS colour
    this.themeKey = "";
    this.lay = null;
    this.onScroll = () => this.schedule();
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.resize = new ResizeObserver(() => this.schedule());
    this.resize.observe(view.dom);
    this.canvas.addEventListener("mousedown", (e) => this.press(e));
    this.schedule();
  }

  update(u) {
    if (u.docChanged || u.viewportChanged || u.geometryChanged || u.selectionSet || u.transactions.length) this.schedule();
  }

  schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  /// A click scrolls the clicked line to the middle of the editor; holding
  /// the button drags it.
  press(e) {
    if (e.button !== 0) return;
    e.preventDefault();
    const move = (ev) => {
      if (!this.lay) return;
      const rect = this.canvas.getBoundingClientRect();
      const v = this.view;
      const line = lineAtY(ev.clientY - rect.top, this.lay, v.state.doc.lines);
      const block = v.lineBlockAt(v.state.doc.line(line).from);
      v.scrollDOM.scrollTop = scrollFor({
        lineTop: block.top, clientHeight: v.scrollDOM.clientHeight, scrollHeight: v.scrollDOM.scrollHeight,
      });
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    move(e);
  }

  /// The colour a highlight class paints, read off a probe span inside the
  /// editor so the theme decides — on the editor's root, never in its
  /// content, whose DOM CodeMirror watches as the document. Cached until the
  /// theme changes (the editor's class list carries the theme's classes).
  colorOf(cls) {
    if (!this.colors.has(cls)) {
      const probe = document.createElement("span");
      probe.className = cls;
      probe.style.position = "absolute";
      probe.style.visibility = "hidden";
      this.view.dom.appendChild(probe);
      this.colors.set(cls, getComputedStyle(probe).color);
      probe.remove();
    }
    return this.colors.get(cls);
  }

  draw() {
    const v = this.view;
    const c = this.canvas;
    const h = c.clientHeight;
    if (!h || !v.dom.isConnected) return;
    const themeKey = v.dom.className;
    if (themeKey !== this.themeKey) {
      this.colors.clear();
      this.themeKey = themeKey;
    }
    const dpr = window.devicePixelRatio || 1;
    if (c.width !== Math.round(WIDTH_PX * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(WIDTH_PX * dpr);
      c.height = Math.round(h * dpr);
    }
    const ctx = c.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, WIDTH_PX, h);

    const { state } = v;
    const doc = state.doc;
    const sd = v.scrollDOM;
    const lay = layout({ lines: doc.lines, height: h, scrollTop: sd.scrollTop,
      scrollHeight: sd.scrollHeight, clientHeight: sd.clientHeight });
    this.lay = lay;
    const css = getComputedStyle(v.dom);
    const base = getComputedStyle(v.contentDOM).color;
    const shift = lay.offset % LINE_PX;
    const last = Math.min(doc.lines, lay.first + Math.ceil(h / LINE_PX));
    const yOf = (line) => (line - lay.first) * LINE_PX - shift;
    const tabSize = state.tabSize;

    // Syntax colour per character of the drawn lines, from the parse tree
    // as far as it goes.
    const from = doc.line(lay.first).from;
    const to = doc.line(last).to;
    const spans = []; // [from, to, colour], document order
    try {
      highlightTree(syntaxTree(state), this.highlighter, (a, b, cls) => spans.push([a, b, this.colorOf(cls)]), from, to);
    } catch {
      // no tree yet: everything is ink in the text colour
    }

    ctx.globalAlpha = 0.6;
    let si = 0;
    for (let n = lay.first; n <= last; n++) {
      const line = doc.line(n);
      const y = yOf(n);
      for (const [a, b] of inkRuns(line.text, tabSize)) {
        // Walk the run, splitting where the syntax colour changes. Columns
        // equal characters until the first tab; good enough at 0.6 px.
        let col = a;
        while (col < b) {
          const pos = line.from + col;
          while (si < spans.length && spans[si][1] <= pos) si++;
          const span = si < spans.length && spans[si][0] <= pos ? spans[si] : null;
          const end = span ? Math.min(b, span[1] - line.from) : Math.min(b, si < spans.length ? spans[si][0] - line.from : b);
          const stop = Math.max(col + 1, end);
          ctx.fillStyle = span ? span[2] : base;
          ctx.fillRect(PAD_PX + col * CHAR_PX, y, (stop - col) * CHAR_PX, LINE_PX * 0.75);
          col = stop;
        }
      }
    }
    ctx.globalAlpha = 1;

    // The caret's line.
    const caret = doc.lineAt(state.selection.main.head).number;
    if (caret >= lay.first && caret <= last) {
      ctx.fillStyle = css.getPropertyValue("--accent") || "#c6a0f6";
      ctx.globalAlpha = 0.5;
      ctx.fillRect(0, yOf(caret), WIDTH_PX, LINE_PX);
      ctx.globalAlpha = 1;
    }

    // Git changes, down the left edge.
    const tone = { added: "--green", modified: "--blue", deleted: "--red" };
    for (const m of gitMarksIn(state)) {
      const span = Math.max(1, (m.to ?? m.line) - (m.from ?? m.line) + 1);
      if (m.line + span < lay.first || m.line > last) continue;
      ctx.fillStyle = css.getPropertyValue(tone[m.kind] ?? "--blue") || "#8aadf4";
      ctx.fillRect(0, yOf(m.line), 2, Math.max(LINE_PX, span * LINE_PX));
    }

    // Errors and warnings, on the right edge.
    forEachDiagnostic(state, (d, a) => {
      const n = doc.lineAt(Math.min(a, doc.length)).number;
      if (n < lay.first || n > last) return;
      ctx.fillStyle = css.getPropertyValue(d.severity === "error" ? "--red" : d.severity === "warning" ? "--yellow" : "--blue") || "#ed8796";
      ctx.fillRect(WIDTH_PX - 4, yOf(n) - 1, 4, LINE_PX + 2);
    });

    // The viewport box.
    ctx.fillStyle = css.getPropertyValue("--text") || "#cad3f5";
    ctx.globalAlpha = 0.08;
    ctx.fillRect(0, lay.box.top, WIDTH_PX, lay.box.height);
    ctx.globalAlpha = 1;
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.resize.disconnect();
    this.canvas.remove();
  }
}
