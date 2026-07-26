// Pane layout engine. The three panels (terminal / editor / claude) are grid
// items in #panes; this module computes the grid tracks from three pieces of
// persisted state — pane order, a stacking preset, and drag-adjusted sizes —
// and owns the interactions that change them: gutter drags (resize) and the
// grip pill at each pane's top-center (drag to a snap zone to reorder or
// stack). Panes are placed with grid-area, never reparented, so the xterm
// WebGL canvas and the CodeMirror view are undisturbed by layout changes.
//
// Presets: "row" (side by side), "column" (stacked), and with three panes
// open, "main-left" / "main-right" (first pane in the order runs full height
// on that side, the other two stack beside it). Presets are never picked from
// a menu — they fall out of where a grip drag is dropped: another pane's
// left/right edge inserts beside it, its top/bottom edge stacks with it, its
// center swaps, and the container's own edges make the dragged pane the
// full-height main (or the full-width top/bottom in a column).
import { getUiState, saveUiState } from "./uistate.js";

const PANELS = ["terminal", "editor", "claude"];
const GUTTER = 8; // px — the visual gap doubles as the resize hit target
const MIN_COL = 180; // px — no pane track shrinks below these during a drag
const MIN_ROW = 120;
const SIDEBAR_DEFAULT = 220;
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 480;

// --- Persisted state (uistate "layout" key) ---
let order = [...PANELS];
let preset = "row";
let weights = { terminal: 1, editor: 1, claude: 1 }; // row/column track shares
let mainRatio = 0.5; // main pane's share of the width in main-* presets
let stackRatio = 0.5; // top pane's share of the stacked column's height
let sidebarWidth = SIDEBAR_DEFAULT;

const paneEl = (name) => document.getElementById(`${name}-pane`);
const panesEl = () => document.getElementById("panes");
const panelOn = (name) => document.body.dataset[name] === "on";
const openPanels = () => order.filter(panelOn);

function save() {
  saveUiState({ layout: { order, preset, weights, mainRatio, stackRatio, sidebarWidth } });
}

function load() {
  const s = getUiState().layout;
  if (!s) return;
  // Validate the order list — it must be a permutation of PANELS.
  if (Array.isArray(s.order) && [...s.order].sort().join() === [...PANELS].sort().join())
    order = [...s.order];
  if (["row", "column", "main-left", "main-right"].includes(s.preset)) preset = s.preset;
  for (const p of PANELS) {
    const w = s.weights?.[p];
    if (typeof w === "number" && w > 0.01 && w < 100) weights[p] = w;
  }
  const ratio = (v, cur) => (typeof v === "number" && v > 0.05 && v < 0.95 ? v : cur);
  mainRatio = ratio(s.mainRatio, mainRatio);
  stackRatio = ratio(s.stackRatio, stackRatio);
  if (typeof s.sidebarWidth === "number")
    sidebarWidth = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, s.sidebarWidth));
}

/// The preset actually rendered: stacking presets need three open panes, and
/// two panes can only be a row or a column. The stored preset is kept, so
/// re-opening the third pane restores the stacked arrangement.
function effectivePreset(count) {
  if (count < 2) return "row";
  if (count === 2) return preset === "column" ? "column" : "row";
  return preset;
}

// --- Gutters ---
// A fixed pool of two dividers (the most any preset needs), reconfigured on
// every applyLayout. Each carries a `spec` describing what its drag adjusts.
const gutters = [];

function makeGutters() {
  const host = panesEl();
  for (let i = 0; i < 2; i++) {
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
  const host = panesEl();
  const open = openPanels();
  host.dataset.count = open.length; // CSS hides the move grips at count 1
  for (const g of gutters) g.style.display = "none";
  for (const p of PANELS) paneEl(p).style.gridArea = "auto";
  if (!open.length) return;

  const eff = effectivePreset(open.length);
  if (eff === "row" || eff === "column") {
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
        kind: "pair",
        a: open[i],
        b: open[i + 1],
        axis: isRow ? "x" : "y",
      });
  } else {
    // main-left / main-right: open[0] runs full height on the main side, the
    // other two stack in the remaining column.
    const [main, top, bottom] = open;
    const left = eff === "main-left";
    host.style.gridTemplateColumns = left
      ? `${mainRatio}fr ${GUTTER}px ${1 - mainRatio}fr`
      : `${1 - mainRatio}fr ${GUTTER}px ${mainRatio}fr`;
    host.style.gridTemplateRows = `${stackRatio}fr ${GUTTER}px ${1 - stackRatio}fr`;
    const mainCol = left ? 1 : 3;
    const stackCol = left ? 3 : 1;
    paneEl(main).style.gridArea = `1 / ${mainCol} / span 3 / auto`;
    paneEl(top).style.gridArea = `1 / ${stackCol}`;
    paneEl(bottom).style.gridArea = `3 / ${stackCol}`;
    placeGutter(0, "v", "1 / 2 / span 3 / auto", { kind: "main", main, other: top, invert: !left });
    placeGutter(1, "h", `2 / ${stackCol}`, { kind: "stack", a: top, b: bottom });
  }
}

// --- Gutter drags ---
// All drags work in pixels measured at pointerdown (the pair of tracks being
// split keeps its combined size), then write back fr weights / ratios so the
// arrangement stays proportional on window resize.

function startPaneDrag(e, g) {
  if (e.button !== 0) return;
  const spec = g.spec;
  if (!spec) return;
  e.preventDefault();
  const horizontal = spec.kind === "stack" ? false : spec.axis !== "y";
  const start = horizontal ? e.clientX : e.clientY;
  const size = (el) => (horizontal ? el.getBoundingClientRect().width : el.getBoundingClientRect().height);
  const min = horizontal ? MIN_COL : MIN_ROW;

  // Sizes of the two tracks this gutter separates, frozen at drag start.
  const aName = spec.kind === "main" ? spec.main : spec.a;
  const bName = spec.kind === "main" ? spec.other : spec.b;
  const aPx = size(paneEl(aName));
  const bPx = size(paneEl(bName));
  const total = aPx + bPx;
  if (total < 2 * min) return; // too cramped to resize meaningfully

  g.setPointerCapture(e.pointerId);
  g.classList.add("dragging");
  document.body.classList.add(horizontal ? "pane-resize-x" : "pane-resize-y");

  const onMove = (ev) => {
    let delta = (horizontal ? ev.clientX : ev.clientY) - start;
    // For main-right the main pane sits right of the gutter: dragging right
    // shrinks it.
    if (spec.kind === "main" && spec.invert) delta = -delta;
    const newA = Math.min(total - min, Math.max(min, aPx + delta));
    const share = newA / total;
    if (spec.kind === "pair") {
      const wSum = weights[spec.a] + weights[spec.b];
      weights[spec.a] = share * wSum;
      weights[spec.b] = wSum - weights[spec.a];
    } else if (spec.kind === "main") {
      mainRatio = share;
    } else {
      stackRatio = share;
    }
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
  if (spec.kind === "pair") {
    const even = (weights[spec.a] + weights[spec.b]) / 2;
    weights[spec.a] = even;
    weights[spec.b] = even;
  } else if (spec.kind === "main") mainRatio = 0.5;
  else stackRatio = 0.5;
  applyLayout();
  save();
}

// --- Sidebar width ---

function initSidebarGutter() {
  const sb = document.getElementById("sidebar");
  const g = document.getElementById("sidebar-gutter");
  sb.style.width = sidebarWidth + "px";
  g.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add("dragging");
    document.body.classList.add("pane-resize-x");
    const start = e.clientX;
    const w0 = sb.getBoundingClientRect().width;
    const onMove = (ev) => {
      sidebarWidth = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w0 + ev.clientX - start));
      sb.style.width = sidebarWidth + "px";
    };
    const onUp = (ev) => {
      g.classList.remove("dragging");
      document.body.classList.remove("pane-resize-x");
      g.removeEventListener("pointermove", onMove);
      g.removeEventListener("pointerup", onUp);
      g.releasePointerCapture(ev.pointerId);
      save();
    };
    g.addEventListener("pointermove", onMove);
    g.addEventListener("pointerup", onUp);
  });
  g.addEventListener("dblclick", () => {
    sidebarWidth = SIDEBAR_DEFAULT;
    sb.style.width = sidebarWidth + "px";
    save();
  });
}

// --- Move grips + snap zones ---
// Dragging a pane's grip shows #snap-overlay over the region it would land
// in. Zones, checked in order: the container's own edges (left/right → the
// dragged pane becomes the full-height main; top/bottom → full-width in a
// column), then the pane under the pointer (left/right edge → insert beside
// it in a row; top/bottom edge → stack with it; center → swap places).

const GRIP_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">' +
  '<circle cx="5" cy="9" r="1.5" /><circle cx="12" cy="9" r="1.5" /><circle cx="19" cy="9" r="1.5" />' +
  '<circle cx="5" cy="15" r="1.5" /><circle cx="12" cy="15" r="1.5" /><circle cx="19" cy="15" r="1.5" /></svg>';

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
  const open = openPanels();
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
  // top / bottom: stack drag with the target pane.
  if (open.length === 2) {
    const o = [...rest];
    o.splice(side === "top" ? idx : idx + 1, 0, drag);
    return { order: o, preset: "column", rect: slice(rect, side) };
  }
  // Three open: the remaining pane becomes the main, on whichever side it
  // already leans toward.
  const main = open.find((p) => p !== drag && p !== target);
  const mrect = paneEl(main).getBoundingClientRect();
  const mainLeft = mrect.left + mrect.width / 2 <= rect.left + rect.width / 2;
  const pair = side === "top" ? [drag, target] : [target, drag];
  return { order: [main, ...pair], preset: mainLeft ? "main-left" : "main-right", rect: slice(rect, side) };
}

/// Map a pointer position to a drop action, or null when over nothing useful.
function computeDrop(drag, x, y) {
  const host = panesEl().getBoundingClientRect();
  if (x < host.left || x > host.right || y < host.top || y > host.bottom) return null;
  const open = openPanels();
  const rest = order.filter((p) => p !== drag);
  const three = open.length === 3;

  // Container edge strips.
  const ex = Math.min(56, host.width * 0.08);
  const ey = Math.min(56, host.height * 0.08);
  if (x < host.left + ex)
    return { order: [drag, ...rest], preset: three ? "main-left" : "row", rect: slice(host, "left") };
  if (x > host.right - ex)
    return three
      ? { order: [drag, ...rest], preset: "main-right", rect: slice(host, "right") }
      : { order: [...rest, drag], preset: "row", rect: slice(host, "right") };
  if (y < host.top + ey)
    return { order: [drag, ...rest], preset: "column", rect: slice(host, "top") };
  if (y > host.bottom - ey)
    return { order: [...rest, drag], preset: "column", rect: slice(host, "bottom") };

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
  makeGutters();
  makeGrips();
  initSidebarGutter();
  applyLayout();
}
