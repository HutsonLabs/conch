// Command blocks — the visible layer over one pane's OSC 133 spans
// (blocks.js has the arithmetic, terminals.js the actions). Two surfaces:
//
//   Decorations. Each finished command gets a chip on its command row — exit
//   mark, code, duration — registered with xterm's registerDecoration on the
//   span's own B marker, so xterm moves it with the row and drops it with
//   the row. Clicking it selects the block and opens its actions.
//
//   An overlay inside .xterm-screen for what a decoration can't draw: xterm
//   hides a decoration as soon as its marker row leaves the viewport, however
//   tall it is, and a block's frame, its fold and the sticky header are all
//   about rows *below* a command that has scrolled away. So those are placed
//   here, per frame, from the same markers: a hairline over each block's
//   first row, the selected block's frame, a cover over each folded block's
//   output (a view filter — the buffer is never touched), and the sticky
//   header naming the command whose output fills the top of the screen.
//
// Nothing draws in the alternate screen (vim, a full-screen TUI): blocks are
// the shell's, and the program on screen owns every cell.

import { div, el } from "./dom.js";
import { blockGeoms, visibleBlocks, stickyBlock, stepBlock, chipParts, foldLabel } from "./blocks.js";

/// Wire the block layer into `term` (opened) for `spans` (cmdSpans.js).
///   cellSize()        the renderer's cell size in CSS px, or null
///   enabled()         Settings ▸ Terminal ▸ Command blocks
///   onAction(what, id, ev)   "menu" (chip click) and "reveal" (sticky click)
export function createBlockView({ term, spans, cellSize, enabled, onAction }) {
  const screen = term.element?.querySelector(".xterm-screen");
  const layer = div("blk-layer");
  const sticky = div("blk-sticky");
  const stickyCmd = el("span", "blk-sticky-cmd");
  const stickyChip = el("span", "blk-chip");
  const stickyNote = el("span", "blk-sticky-note");
  sticky.append(stickyCmd, stickyChip, stickyNote);
  sticky.title = "Back to the command";
  sticky.hidden = true;
  const marks = div("blk-marks"); // separators, the frame, the folds
  layer.append(marks, sticky);
  layer.hidden = true; // until the first frame has something to place
  screen?.appendChild(layer);

  let sel = null; // the selected block's span id
  const folded = new Set();
  const chips = new Map(); // span id -> decoration
  let stickyId = null;
  let sig = ""; // what the overlay last drew, so an unchanged frame is free
  let raf = 0;

  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(draw);
  };
  const subs = [
    term.onScroll(schedule),
    term.onRender(schedule),
    term.onResize(schedule),
    term.buffer.onBufferChange(schedule),
  ];

  // Keep the sticky header's clicks (and the wheel, which bubbles on to
  // xterm) from starting a selection drag underneath.
  sticky.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  sticky.addEventListener("click", (e) => {
    if (stickyId != null) onAction("reveal", stickyId, e);
  });
  // A selection is a pointer into the scrollback, not a mode: ⎋ drops it
  // (and is kept from the shell, which never saw the selection), and typing
  // anything drops it on the way through. ⌘ chords don't — they're the
  // block keys themselves. Capture on xterm's root, ahead of its textarea.
  term.element?.addEventListener("keydown", (e) => {
    if (sel == null || e.metaKey || /^(Shift|Control|Alt|Meta)$/.test(e.key)) return;
    if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
    }
    select(null, { scroll: false });
  }, true);
  // A plain click elsewhere in the terminal drops it too; the chip and the
  // sticky header stop their own mousedown before it gets here.
  term.element?.addEventListener("mousedown", (e) => {
    if (sel != null && e.button === 0 && !e.metaKey) select(null, { scroll: false });
  });
  marks.addEventListener("mousedown", (e) => {
    const f = e.target.closest?.(".blk-fold");
    if (!f) return;
    e.preventDefault();
    e.stopPropagation();
    toggleFold(+f.dataset.id);
  });

  function geoms() {
    const buf = term.buffer.active;
    return blockGeoms(spans.blocks(), buf.baseY + buf.cursorY);
  }

  function draw() {
    raf = 0;
    const buf = term.buffer.active;
    const cell = cellSize();
    // Switched off in Settings: the chips already placed hide too (CSS).
    term.element?.classList.toggle("blk-off", !enabled());
    if (!enabled() || buf.type === "alternate" || !cell?.height) {
      layer.hidden = true;
      sig = "";
      return;
    }
    layer.hidden = false;
    const h = cell.height;
    const top = buf.viewportY;
    const rows = term.rows;
    const all = geoms();
    if (sel != null && !all.some((g) => g.id === sel)) sel = null;
    for (const id of folded) if (!all.some((g) => g.id === id)) folded.delete(id);
    const vis = visibleBlocks(all, top, rows);
    const st = stickyBlock(all, top);
    const last = top + rows - 1;

    // One signature for the whole frame: an output burst re-renders xterm
    // every frame, and most of those frames move nothing of ours.
    const next = [h, top, rows, sel, st?.block.id, st?.scrolled,
      ...vis.map((g) => `${g.id}:${g.top}-${g.bottom}${folded.has(g.id) ? "f" : ""}${g.done ? "d" : ""}`)].join(",");
    if (next === sig) return;
    sig = next;

    const parts = [];
    for (const g of vis) {
      // The hairline over a block's first row — not on the screen's own
      // first row, where it would only underline the edge.
      if (g.top > top) parts.push(box("blk-sep", g.top - top, 0, h));
      if (g.id === sel) {
        const a = Math.max(g.top, top);
        const b = Math.min(g.bottom, last);
        parts.push(box("blk-sel", a - top, b - a + 1, h));
      }
      if (folded.has(g.id) && g.out) {
        const a = Math.max(g.out[0], top);
        const b = Math.min(g.out[1], last);
        if (b >= a) {
          const f = box("blk-fold", a - top, b - a + 1, h);
          f.dataset.id = g.id;
          f.title = "Expand (⌘.)";
          f.appendChild(el("span", "blk-fold-label", `▸ ${foldLabel(g.out[1] - g.out[0] + 1)}`));
          parts.push(f);
        }
      }
    }
    marks.replaceChildren(...parts);

    stickyId = st?.block.id ?? null;
    sticky.hidden = !st;
    sticky.style.height = `${h}px`;
    sticky.style.lineHeight = `${h}px`;
    if (st) {
      const g = st.block;
      stickyCmd.textContent = `❯ ${g.command || "(command)"}`;
      paintChip(stickyChip, g);
      stickyNote.textContent = st.scrolled ? `scrolled ${st.scrolled} line${st.scrolled === 1 ? "" : "s"}` : "";
      sticky.classList.toggle("selected", g.id === sel);
    }
  }

  function box(cls, row, n, h) {
    const b = div(cls);
    b.style.top = `${row * h}px`;
    if (n) b.style.height = `${n * h}px`;
    return b;
  }

  /// Bring a block's first row on screen if it isn't, leaving the viewport
  /// alone when any of the block is already in it.
  function reveal(id, force = false) {
    const g = geoms().find((x) => x.id === id);
    if (!g) return;
    const top = term.buffer.active.viewportY;
    if (force || g.top < top || g.top > top + term.rows - 1) term.scrollToLine(g.top);
  }

  function select(id, { scroll = true } = {}) {
    sel = id ?? null;
    if (sel != null && scroll) reveal(sel);
    schedule();
  }

  function toggleFold(id) {
    if (folded.has(id)) folded.delete(id);
    else folded.add(id);
    schedule();
    return folded.has(id);
  }

  return {
    /// D arrived for `span`: put its chip on its command row. False when
    /// blocks are off (the caller falls back to the plain exit dot).
    markDone(span) {
      if (!enabled()) return false;
      const marker = [span.cmdMark, span.promptMark].find((m) => m && !m.isDisposed);
      if (!marker) return true;
      const parts = chipParts(span);
      const label = `${parts.mark} ${parts.text}`;
      let deco = null;
      try {
        deco = term.registerDecoration({ marker, anchor: "right", x: 0, width: label.length + 2, layer: "top" });
      } catch {
        return true; // decorations unavailable — the rest of the layer still works
      }
      if (!deco) return true;
      const id = span.id;
      deco.onRender((elm) => {
        if (elm.firstChild) return;
        const chip = el("span", `blk-chip ${parts.tone}`, label);
        chip.title = span.command ? `${span.command} — block actions` : "Block actions";
        elm.classList.add("blk-chip-host");
        elm.appendChild(chip);
        elm.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        elm.addEventListener("click", (e) => {
          e.stopPropagation(); // menu.js closes on any click that reaches window
          select(id, { scroll: false });
          onAction("menu", id, e);
        });
      });
      chips.set(id, deco);
      // Spans age out of cmdSpans' bounded list; their chips go with them.
      const live = new Set(spans.blocks().map((s) => s.id));
      for (const [k, d] of chips) if (!live.has(k)) { d.dispose(); chips.delete(k); }
      schedule();
      return true;
    },

    /// The live geometry of every block, oldest first (blocks.js blockGeom).
    geoms,
    geom: (id) => geoms().find((g) => g.id === id) ?? null,

    selected: () => sel,
    select,
    reveal: (id) => reveal(id, true),

    /// ⇧⌘↑ / ⇧⌘↓: move the selection a block up or down. Returns the new id.
    step(dir) {
      const buf = term.buffer.active;
      if (buf.type === "alternate") return sel;
      select(stepBlock(geoms(), sel, dir, buf.viewportY, term.rows));
      if (sel == null) term.scrollToBottom();
      return sel;
    },

    toggleFold,
    isFolded: (id) => folded.has(id),

    /// The block under a viewport y (CSS px from the screen's top), for the
    /// context menu. Null between blocks, or in the alternate screen.
    blockAtY(clientY) {
      const cell = cellSize();
      const buf = term.buffer.active;
      if (!screen || !cell?.height || buf.type === "alternate") return null;
      const line = buf.viewportY + Math.floor((clientY - screen.getBoundingClientRect().top) / cell.height);
      return geoms().find((g) => g.top <= line && line <= g.bottom)?.id ?? null;
    },

    redraw: () => {
      sig = "";
      schedule();
    },

    /// A fresh shell: its blocks went with the old buffer.
    reset() {
      sel = null;
      folded.clear();
      for (const d of chips.values()) d.dispose();
      chips.clear();
      sig = "";
      schedule();
    },

    dispose() {
      cancelAnimationFrame(raf);
      for (const s of subs) s?.dispose?.();
      for (const d of chips.values()) d.dispose();
      chips.clear();
      layer.remove();
    },
  };
}

/// The sticky header's copy of a block's chip.
function paintChip(span, g) {
  const p = chipParts(g);
  span.className = `blk-chip ${p.tone}`;
  span.textContent = `${p.mark} ${p.text}`;
}
