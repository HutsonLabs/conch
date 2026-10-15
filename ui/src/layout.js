// Pane layout engine. The panels (terminal / editor) are grid items in #panes;
// this module computes the grid tracks from three pieces of persisted state —
// pane order, a stacking preset, and drag-adjusted sizes — and owns the
// interactions that change them: gutter drags (resize) and the grip pill at
// each pane's top-center (drag to a snap zone to reorder or stack). Panes are
// placed with grid-area, never reparented, so the xterm WebGL canvas and the
// CodeMirror view are undisturbed by layout changes.
//
// Presets: "row" (side by side) and "column" (stacked). Presets are never
// picked from a menu — they fall out of where a grip drag is dropped: the
// other pane's left/right edge puts the two in a row, its top/bottom edge in
// a column, its center swaps them, and the container's own edges put the
// dragged pane on that side.
import { getUiState, saveUiState } from "./uistate.js";
import { panelsEnabled } from "./panels.js";

// Every pane that can exist. This list is about DOM identity (#<name>-pane)
// and persisted geometry, so a panel switched off elsewhere keeps its slot and
// its weight rather than having them reassigned behind its back.
const PANELS = ["terminal", "editor"];
const PRESETS = ["row", "column"];
// Stacking presets from builds with a third panel: the pane that spanned the
// top or the bottom was already laid out as a column whenever only two panes
// were open, so that is what they load as; the other two load as a row.
const STACKED_LEGACY = ["main-top", "main-bottom"];
const GUTTER = 8; // px — the visual gap doubles as the resize hit target
const MIN_COL = 180; // px — no pane track shrinks below these during a drag
const MIN_ROW = 120;
// The glass sidebar's width (docs/mockups/sidebar): px, from the drag. A
// width saved by a build with the old 160–480 range loads clamped into this.
export const SIDEBAR_DEFAULT = 264;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 420;
export const clampSidebarWidth = (w) => Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w));

// --- Persisted state (uistate "layout" key) ---
let order = [...PANELS];
let preset = "row";
// row/column track shares, one per pane
let weights = Object.fromEntries(PANELS.map((p) => [p, 1]));
let sidebarWidth = SIDEBAR_DEFAULT;
// Last preset actually rendered, so applyLayout can tell a responsive flip
// (panes need re-measuring) from an ordinary re-run.
let lastEffective = null;

const paneEl = (name) => document.getElementById(`${name}-pane`);
const panesEl = () => document.getElementById("panes");
const panelOn = (name) => document.body.dataset[name] === "on";
const openPanels = () => order.filter(panelOn);

function save() {
  saveUiState({ layout: { order, preset, weights, sidebarWidth } });
}

function load() {
  const s = getUiState().layout;
  if (!s) return;
  // Migrate rather than validate: a saved order from a build with fewer
  // panels is still a real arrangement, so keep the panes it names in the
  // order it names them and append whatever it has never heard of. Rejecting
  // it outright would silently reset a layout every user of the previous
  // release has.
  if (Array.isArray(s.order)) {
    const kept = s.order.filter((p, i) => PANELS.includes(p) && s.order.indexOf(p) === i);
    order = [...kept, ...PANELS.filter((p) => !kept.includes(p))];
  }
  if (PRESETS.includes(s.preset)) preset = s.preset;
  else if (STACKED_LEGACY.includes(s.preset)) preset = "column";
  for (const p of PANELS) {
    const w = s.weights?.[p];
    if (typeof w === "number" && w > 0.01 && w < 100) weights[p] = w;
  }
  if (typeof s.sidebarWidth === "number" && Number.isFinite(s.sidebarWidth))
    sidebarWidth = clampSidebarWidth(s.sidebarWidth);
}

/// Does `px` hold `count` tracks of at least `min`, with gutters between them?
const fits = (px, count, min) => px >= count * min + (count - 1) * GUTTER;

/// The preset actually rendered. The stored one can stop fitting, and that
/// never rewrites it — growing the window puts the arrangement back exactly as
/// the user left it.
///
/// Two panes in a row inside a narrow window are two columns too thin to read
/// a stack trace or a line of code in. When one axis cannot hold the open
/// panes at their minimum and the other can, the layout turns to face the
/// other way. This is the one place the app changes an arrangement the user
/// chose, and it does it only when their choice has stopped working.
function effectivePreset(count, w, h) {
  if (count < 2) return "row";
  // Nothing laid out yet (boot, or every panel closed) — nothing to measure,
  // and a zero box would read as "fits nowhere".
  if (!w || !h) return preset;
  if (preset === "row") return fits(w, count, MIN_COL) || !fits(h, count, MIN_ROW) ? "row" : "column";
  return fits(h, count, MIN_ROW) || !fits(w, count, MIN_COL) ? "column" : "row";
}

// --- Gutters ---
// A fixed pool of dividers — one fewer than there are panes, which is what a
// row or a column of all of them needs — reconfigured on every applyLayout. Each carries a `spec` describing what its
// drag adjusts.
const gutters = [];

function makeGutters() {
  const host = panesEl();
  for (let i = 0; i < PANELS.length - 1; i++) {
    const g = document.createElement("div");
    g.className = "pane-gutter";
    g.title = "Drag to resize · double-click to reset";
    g.addEventListener("pointerdown", (e) => startPaneDrag(e, g));
    g.addEventListener("dblclick", () => resetGutter(g));
    host.appendChild(g);
    gutters.push(g);
  }
}

function placeGutter(i, orient, gridArea, spec) {
  const g = gutters[i];
  // applyLayout re-runs on every drag frame — keep the drag highlight alive.
  const dragging = g.classList.contains("dragging") ? " dragging" : "";
  g.className = `pane-gutter ${orient}${dragging}`;
  g.style.display = "block";
  g.style.gridArea = gridArea;
  g.spec = spec;
}

/// The open panes in the order they're laid out on screen (left-to-right, or
/// top-to-bottom in a column). What ⌘⌥←/→ cycles through — the persisted panel
/// order, not the fixed PANELS list.
export function paneOrder() {
  return openPanels();
}

/// Lay the open panes out. Called on boot, on panel toggles, and continuously
/// during gutter drags (it only rewrites grid styles — cheap).
export function applyLayout() {
  // On the desktop the panels (panels.js) lay out the pane area; this module
  // keeps the sidebar and the phone.
  if (panelsEnabled()) return;
  const host = panesEl();
  const open = openPanels();
  const was = host.dataset.count;
  host.dataset.count = open.length; // CSS hides the move grips at count 1
  for (const g of gutters) g.style.display = "none";
  for (const p of PANELS) paneEl(p).style.gridArea = "auto";
  // Tell the start screen (startScreen.js) when the pane area empties or
  // fills — it is the one thing on screen at count 0.
  if (was !== host.dataset.count && (was === "0" || !open.length))
    window.dispatchEvent(new CustomEvent("panes-empty", { detail: !open.length }));
  if (!open.length) {
    // One cell for the start screen; the old tracks would squeeze it into
    // whatever column the last layout left first.
    host.style.gridTemplateColumns = "1fr";
    host.style.gridTemplateRows = "1fr";
    lastEffective = null;
    return;
  }

  const eff = effectivePreset(open.length, host.clientWidth, host.clientHeight);
  // A responsive flip changes every pane's box, and the xterm grid and the
  // CodeMirror viewport are both measured, not fluid. Re-fit them once the
  // new tracks have been painted. Guarded by the compare: the dispatched
  // resize re-enters here, and the second pass finds nothing changed.
  if (eff !== lastEffective) {
    lastEffective = eff;
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  const isRow = eff === "row";
  // Normalize the open panes' weights to average 1: fr factors summing
  // below 1 only fill that fraction of the free space (CSS grid spec), so
  // e.g. a lone pane whose weight was dragged to 0.6 would sit at 60% width.
  const sum = open.reduce((s, p) => s + weights[p], 0);
  const tracks = open.map((p) => `${(weights[p] / sum) * open.length}fr`).join(` ${GUTTER}px `);
  host.style.gridTemplateColumns = isRow ? tracks : "1fr";
  host.style.gridTemplateRows = isRow ? "1fr" : tracks;
  open.forEach((p, i) => {
    paneEl(p).style.gridArea = isRow ? `1 / ${2 * i + 1}` : `${2 * i + 1} / 1`;
  });
  for (let i = 0; i < open.length - 1; i++)
    placeGutter(i, isRow ? "v" : "h", isRow ? `1 / ${2 * i + 2}` : `${2 * i + 2} / 1`, {
      a: open[i],
      b: open[i + 1],
      axis: isRow ? "x" : "y",
    });
}

// --- Gutter drags ---
// All drags work in pixels measured at pointerdown (the pair of tracks being
// split keeps its combined size), then write back fr weights so the
// arrangement stays proportional on window resize.

function startPaneDrag(e, g) {
  if (e.button !== 0) return;
  const spec = g.spec;
  if (!spec) return;
  e.preventDefault();
  const horizontal = spec.axis === "x";
  const start = horizontal ? e.clientX : e.clientY;
  const size = (el) => (horizontal ? el.getBoundingClientRect().width : el.getBoundingClientRect().height);
  const min = horizontal ? MIN_COL : MIN_ROW;

  // Sizes of the two tracks this gutter separates, frozen at drag start.
  const aPx = size(paneEl(spec.a));
  const bPx = size(paneEl(spec.b));
  const total = aPx + bPx;
  if (total < 2 * min) return; // too cramped to resize meaningfully

  g.setPointerCapture(e.pointerId);
  g.classList.add("dragging");
  document.body.classList.add(horizontal ? "pane-resize-x" : "pane-resize-y");

  const onMove = (ev) => {
    const delta = (horizontal ? ev.clientX : ev.clientY) - start;
    const newA = Math.min(total - min, Math.max(min, aPx + delta));
    const wSum = weights[spec.a] + weights[spec.b];
    weights[spec.a] = (newA / total) * wSum;
    weights[spec.b] = wSum - weights[spec.a];
    applyLayout();
  };
  const onUp = (ev) => {
    g.classList.remove("dragging");
    document.body.classList.remove("pane-resize-x", "pane-resize-y");
    g.removeEventListener("pointermove", onMove);
    g.removeEventListener("pointerup", onUp);
    g.releasePointerCapture(ev.pointerId);
    save();
  };
  g.addEventListener("pointermove", onMove);
  g.addEventListener("pointerup", onUp);
}

function resetGutter(g) {
  const spec = g.spec;
  if (!spec) return;
  const even = (weights[spec.a] + weights[spec.b]) / 2;
  weights[spec.a] = even;
  weights[spec.b] = even;
  applyLayout();
  save();
}

// --- Sidebar width ---

/// --sbw on <html> is the one width the sidebar, the toggle's open home and
/// the main column's left edge all hang off (index.html), so a drag moves
/// them together; html.sb-dragging turns their slide off while it does.
function setSidebarWidth(w) {
  sidebarWidth = clampSidebarWidth(w);
  document.documentElement.style.setProperty("--sbw", sidebarWidth + "px");
}

function initSidebarGutter() {
  const g = document.getElementById("sidebar-gutter");
  setSidebarWidth(sidebarWidth);
  g.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add("dragging");
    document.body.classList.add("pane-resize-x");
    document.documentElement.classList.add("sb-dragging");
    // The sidebar is flush with the window's left edge: its width is where
    // the pointer is.
    const onMove = (ev) => setSidebarWidth(ev.clientX);
    const onUp = (ev) => {
      g.classList.remove("dragging");
      document.body.classList.remove("pane-resize-x");
      document.documentElement.classList.remove("sb-dragging");
      g.removeEventListener("pointermove", onMove);
      g.removeEventListener("pointerup", onUp);
      g.releasePointerCapture(ev.pointerId);
      save();
    };
    g.addEventListener("pointermove", onMove);
    g.addEventListener("pointerup", onUp);
  });
  g.addEventListener("dblclick", () => {
    setSidebarWidth(SIDEBAR_DEFAULT);
    save();
  });
}


// --- Move grips + snap zones ---
// Dragging a pane's grip shows #snap-overlay over the region it would land
// in. Zones, checked in order: the container's own edges (left/right → a row
// with the dragged pane on that end; top/bottom → a column likewise), then the
// pane under the pointer (left/right edge → insert beside it in a row;
// top/bottom edge → stack with it; center → swap places).

// Tabler "grip-horizontal".
const GRIP_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
  '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" ' +
  'd="M4 9a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 6a1 1 0 1 0 2 0a1 1 0 1 0-2 0m7-6a1 1 0 1 0 2 0a1 1 0 1 0-2 0' +
  'm0 6a1 1 0 1 0 2 0a1 1 0 1 0-2 0m7-6a1 1 0 1 0 2 0a1 1 0 1 0-2 0m0 6a1 1 0 1 0 2 0a1 1 0 1 0-2 0" /></svg>';

let snapOverlay = null;

function makeGrips() {
  snapOverlay = document.createElement("div");
  snapOverlay.id = "snap-overlay";
  document.body.appendChild(snapOverlay);
  for (const p of PANELS) {
    const grip = document.createElement("div");
    grip.className = "pane-grip";
    grip.title = "Drag to move panel";
    grip.innerHTML = GRIP_SVG;
    grip.addEventListener("pointerdown", (e) => startPaneMove(e, grip, p));
    paneEl(p).appendChild(grip);
  }
}

/// A slice of a rect for the overlay preview.
function slice(r, side) {
  if (side === "left") return { left: r.left, top: r.top, width: r.width / 2, height: r.height };
  if (side === "right")
    return { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height };
  if (side === "top") return { left: r.left, top: r.top, width: r.width, height: r.height / 2 };
  if (side === "bottom")
    return { left: r.left, top: r.top + r.height / 2, width: r.width, height: r.height / 2 };
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

/// What dropping `drag` on `target`'s `side` does. `rest` is the persisted
/// order minus the dragged pane (closed panes keep their slots).
function dropOn(drag, target, side, rect) {
  const rest = order.filter((p) => p !== drag);
  const idx = rest.indexOf(target);
  if (side === "center") {
    const o = [...order];
    const i = o.indexOf(drag);
    const j = o.indexOf(target);
    o[i] = target;
    o[j] = drag;
    return { order: o, preset: null, rect: slice(rect, side) };
  }
  if (side === "left" || side === "right") {
    const o = [...rest];
    o.splice(side === "left" ? idx : idx + 1, 0, drag);
    return { order: o, preset: "row", rect: slice(rect, side) };
  }
  // top / bottom: insert above / below the target, everything in one column.
  const o = [...rest];
  o.splice(side === "top" ? idx : idx + 1, 0, drag);
  return { order: o, preset: "column", rect: slice(rect, side) };
}

/// Map a pointer position to a drop action, or null when over nothing useful.
function computeDrop(drag, x, y) {
  const host = panesEl().getBoundingClientRect();
  if (x < host.left || x > host.right || y < host.top || y > host.bottom) return null;
  const open = openPanels();
  const rest = order.filter((p) => p !== drag);

  // Container edge strips: a row or a column with the dragged pane on the
  // dropped-on end.
  const ex = Math.min(56, host.width * 0.08);
  const ey = Math.min(56, host.height * 0.08);
  const edge = (side, preset) => ({
    order: side === "left" || side === "top" ? [drag, ...rest] : [...rest, drag],
    preset,
    rect: slice(host, side),
  });
  if (x < host.left + ex) return edge("left", "row");
  if (x > host.right - ex) return edge("right", "row");
  if (y < host.top + ey) return edge("top", "column");
  if (y > host.bottom - ey) return edge("bottom", "column");

  // Zones over the other open panes.
  for (const t of open) {
    if (t === drag) continue;
    const r = paneEl(t).getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const u = (x - r.left) / r.width;
    const v = (y - r.top) / r.height;
    const du = Math.min(u, 1 - u);
    const dv = Math.min(v, 1 - v);
    let side = "center";
    if (du < 0.28 || dv < 0.28)
      side = du < dv ? (u < 0.5 ? "left" : "right") : (v < 0.5 ? "top" : "bottom");
    return dropOn(drag, t, side, r);
  }
  return null;
}

function startPaneMove(e, grip, name) {
  if (e.button !== 0 || openPanels().length < 2) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  const startX = e.clientX;
  const startY = e.clientY;
  let active = false;
  let drop = null;

  const onMove = (ev) => {
    if (!active) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      active = true;
      document.body.classList.add("pane-moving");
      paneEl(name).classList.add("pane-moving-src");
    }
    drop = computeDrop(name, ev.clientX, ev.clientY);
    if (drop) {
      const r = drop.rect;
      snapOverlay.style.display = "block";
      snapOverlay.style.left = r.left + "px";
      snapOverlay.style.top = r.top + "px";
      snapOverlay.style.width = r.width + "px";
      snapOverlay.style.height = r.height + "px";
    } else {
      snapOverlay.style.display = "none";
    }
  };
  const onUp = (ev) => {
    grip.removeEventListener("pointermove", onMove);
    grip.removeEventListener("pointerup", onUp);
    grip.releasePointerCapture(ev.pointerId);
    snapOverlay.style.display = "none";
    document.body.classList.remove("pane-moving");
    paneEl(name).classList.remove("pane-moving-src");
    if (!active || !drop) return;
    order = drop.order;
    if (drop.preset) preset = drop.preset;
    applyLayout();
    save();
    window.dispatchEvent(new Event("resize"));
  };
  grip.addEventListener("pointermove", onMove);
  grip.addEventListener("pointerup", onUp);
}

/// Wire everything and apply the persisted layout. Call after the persisted
/// panel on/off flags are painted (main.js restoreLayout) so openPanels() sees
/// the real set.
export function initLayout() {
  load();
  initSidebarGutter();
  if (panelsEnabled()) return;
  makeGutters();
  makeGrips();
  window.addEventListener("resize", onWindowResize);
  applyLayout();
}

/// A live window drag fires resize continuously, and applyLayout rewrites every
/// track on the grid and every pane's grid-area each time it runs — right after
/// a toggle or a gutter drag, wasted here. The fr tracks already reflow for
/// free; the only thing a resize can actually change is the preset, and only at
/// two thresholds. Recompute that (two box reads) and touch the DOM only when
/// it flips.
function onWindowResize() {
  if (panelsEnabled()) return;
  const open = openPanels();
  if (!open.length) return;
  const host = panesEl();
  if (effectivePreset(open.length, host.clientWidth, host.clientHeight) === lastEffective) return;
  applyLayout();
}
