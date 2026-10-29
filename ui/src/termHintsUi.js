// Terminal hint mode (#26), the DOM half: ⌘⇧J (or the palette's Hint: Open /
// Copy / Paste) reads the focused shell's viewport, labels every target
// termHints.js finds, and takes the keyboard until a label is typed or Esc.
//
// The labels are plain DOM over .xterm-screen, positioned on the cell grid —
// not decorations and not the renderer's — so they look the same under the
// WebGL renderer and the DOM fallback, and they only ever cover the viewport.
// Nothing is written to the shell except by Paste, which goes through the
// same paste gate as ⌘V (terminals.js hintPane).
//
// Loaded on first use (keys.js imports it lazily), like the agent review.
import { div, el } from "./dom.js";
import { hintPane } from "./terminals.js";
import { logicalLine, resolveFile } from "./termLinks.js";
import { matchLine, labelTargets, hintKey, actionFor } from "./termHints.js";
import { openTermLink } from "./portsUi.js";
import { openInEditor } from "./editor.js";
import { copyText } from "./clipboard.js";
import { toast } from "./toast.js";

let stop = null; // non-null exactly while labels are up

/// ⌘⇧J and the palette rows: raise the labels in `mode` ("open", "copy",
/// "paste"), or let them go if they're up.
export function toggleTermHints(mode = "open") {
  if (stop) return stop();
  const pane = hintPane();
  if (!pane) return;
  const targets = viewportTargets(pane.term);
  if (!targets.length) {
    toast("Nothing to hint — no links, paths, hashes or addresses on screen", "info", 2200);
    return;
  }
  show(pane, labelTargets(targets), mode);
}

// --- reading the screen ---

/// The OSC 8 hyperlinks in one logical line, as [{ start, end, uri }] over
/// its string indices. xterm keeps them in a private link service, keyed by
/// an id on each cell's extended attributes — the public cell object is
/// xterm's own CellData, so the id is there to read. A build that moves it
/// just means no OSC 8 targets; printed URLs still label.
function oscLinks(term, map) {
  const service = term._core?._oscLinkService;
  if (!service) return [];
  const buf = term.buffer.active;
  const out = [];
  let run = null;
  for (let i = 0; i < map.length; i++) {
    let id = 0;
    try {
      const cell = buf.getLine(map[i].y)?.getCell(map[i].x);
      if (cell?.hasExtendedAttrs?.()) id = cell.extended?.urlId ?? 0;
    } catch {
      return [];
    }
    if (run && run.id === id) { run.end = i + 1; continue; }
    if (run) out.push(run);
    run = id ? { id, start: i, end: i + 1 } : null;
  }
  if (run) out.push(run);
  return out
    .map((r) => ({ start: r.start, end: r.end, uri: service.getLinkData(r.id)?.uri }))
    .filter((r) => r.uri);
}

/// Every target whose first cell is on screen, with its cell span, nearest
/// the bottom first — the newest output, where the prompt is, gets the
/// home-row labels.
function viewportTargets(term) {
  const buf = term.buffer.active;
  const top = buf.viewportY;
  const bottom = top + term.rows; // exclusive
  const out = [];
  for (let y = top; y < bottom; y++) {
    // A wrapped row was read with the row that starts its logical line.
    if (y > top && buf.getLine(y)?.isWrapped) continue;
    const { text, map } = logicalLine(term, y + 1);
    if (!text.trim()) continue;
    for (const t of matchLine(text, oscLinks(term, map))) {
      const cells = map.slice(t.start, t.end);
      if (!cells.length || cells[0].y < top || cells[0].y >= bottom) continue;
      out.push({ ...t, cells });
    }
  }
  return out.sort((a, b) => b.cells[0].y - a.cells[0].y || a.cells[0].x - b.cells[0].x);
}

// --- the overlay ---

function show(pane, targets, mode) {
  const { term } = pane;
  const screen = term.element?.querySelector(".xterm-screen");
  if (!screen) return;
  const top = term.buffer.active.viewportY;
  const cw = screen.clientWidth / term.cols;
  const ch = screen.clientHeight / term.rows;

  const layer = div("term-hints");
  layer.dataset.mode = mode;
  Object.assign(layer.style, {
    left: `${screen.offsetLeft}px`, top: `${screen.offsetTop}px`,
    width: `${screen.clientWidth}px`, height: `${screen.clientHeight}px`,
  });
  const badges = [];
  for (const t of targets) {
    // One highlight per row the target covers, then the badge on its first cell.
    const rows = new Map();
    for (const c of t.cells) {
      if (c.y < top || c.y >= top + term.rows) continue;
      const r = rows.get(c.y);
      if (r) { r.from = Math.min(r.from, c.x); r.to = Math.max(r.to, c.x); }
      else rows.set(c.y, { from: c.x, to: c.x });
    }
    for (const [y, r] of rows) {
      const m = div("term-hint-mark");
      Object.assign(m.style, {
        left: `${r.from * cw}px`, top: `${(y - top) * ch}px`,
        width: `${(r.to - r.from + 1) * cw}px`, height: `${ch}px`,
      });
      layer.appendChild(m);
    }
    const b = div("term-hint-label");
    b.append(el("span", "typed"), el("span", "rest", t.label));
    Object.assign(b.style, { left: `${t.cells[0].x * cw}px`, top: `${(t.cells[0].y - top) * ch}px` });
    layer.appendChild(b);
    badges.push({ b, label: t.label });
  }
  term.element.appendChild(layer);

  const labels = [...new Set(targets.map((t) => t.label))];
  let typed = "";
  const paint = () => {
    for (const { b, label } of badges) {
      const on = label.startsWith(typed);
      b.hidden = !on;
      if (on) {
        b.firstChild.textContent = typed;
        b.lastChild.textContent = label.slice(typed.length);
      }
    }
  };

  const onKey = (e) => {
    // ⌘⇧J is keys.js's (which runs first and toggles us off); leave it be.
    if (e.metaKey && e.shiftKey && e.code === "KeyJ") return;
    const res = hintKey(typed, e, labels);
    if (res.state === "cancel") {
      // Esc is ours to eat; any other chord goes on to whoever owns it.
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); }
      finish();
      return;
    }
    e.preventDefault();
    e.stopPropagation(); // nothing typed here reaches the shell
    typed = res.typed;
    if (res.state === "pending") return paint();
    finish();
    const target = targets.find((t) => t.label === res.label);
    act(pane, target, actionFor(target, mode, res.shift));
  };
  // Positions are cells of the screen as it was: a scroll or a resize leaves
  // them pointing at nothing, and a click or the caret leaving the terminal
  // means the user is doing something else.
  const onPointer = () => finish();
  const onFocus = (e) => { if (!term.element.contains(e.target)) finish(); };
  const subs = [term.onScroll(() => finish()), term.onResize(() => finish())];

  window.addEventListener("keydown", onKey, true);
  window.addEventListener("mousedown", onPointer, true);
  document.addEventListener("focusin", onFocus, true);
  function finish() {
    if (!stop) return;
    stop = null;
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("mousedown", onPointer, true);
    document.removeEventListener("focusin", onFocus, true);
    for (const s of subs) s.dispose();
    layer.remove();
  }
  stop = finish;
  paint();
}

// --- acting on a pick ---

async function act(pane, t, action) {
  if (action === "copy") {
    if (await copyText(t.text)) toast(`Copied ${t.text}`, "ok", 2200);
    pane.term.focus();
    return;
  }
  if (action === "paste") {
    pane.term.focus();
    pane.paste(t.text);
    return;
  }
  if (t.kind === "url") {
    openTermLink(t.text, pane.conn);
    pane.term.focus();
    return;
  }
  // A path: only one that names a file on this shell's host opens — the
  // same check the ⌘-click link makes before it underlines.
  const abs = await resolveFile(t.path, pane.termId);
  if (!abs) {
    toast(`No such file: ${t.path}`, "info", 2200);
    pane.term.focus();
    return;
  }
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  openInEditor(abs, undefined, t.line != null ? { line: t.line, col: t.col ?? 1 } : undefined);
}
