// Pane layout engine. The panels (terminal / editor / fleet, plus the legacy
// chat panel while it is still switched on) are grid items in #panes; this
// module computes the grid tracks from three pieces of persisted state — pane
// order, a stacking preset, and drag-adjusted sizes — and owns the
// interactions that change them: gutter drags (resize) and the grip pill at
// each pane's top-center (drag to a snap zone to reorder or stack). Panes are
// placed with grid-area, never reparented, so the xterm WebGL canvas and the
// CodeMirror view are undisturbed by layout changes.
//
// Presets: "row" (side by side), "column" (stacked), and with exactly three
// panes open, four "main" arrangements where the first pane in the order gets
// a whole side to itself and the other two share the rest — "main-left" /
// "main-right" (main runs full height on that side, the pair stacks beside
// it) and "main-top" / "main-bottom" (main runs full width there, the pair
// sits side by side). Presets are never picked from a menu — they fall out of
// where a grip drag is dropped: another pane's left/right edge inserts beside
// it in a row, its top/bottom edge inserts above/below it in a column, its
// center swaps the two, and the container's own edges hand the dragged pane
// that whole side as the main pane.
import { getUiState, saveUiState } from "./uistate.js";

// Every pane that can exist, not the ones currently in main.js's rotation:
// this list is about DOM identity (#<name>-pane) and persisted geometry, so a
// panel switched off elsewhere keeps its slot and its weight rather than
// having them reassigned behind its back. `claude` is the legacy chat panel,
// which is off by default and goes entirely in phase 4.
const PANELS = ["terminal", "editor", "claude", "fleet"];
const PRESETS = ["row", "column", "main-left", "main-right", "main-top", "main-bottom"];
// The presets whose main pane spans the top or the bottom — the ones that
// degrade to a plain column when only two panes are open.
const VERTICAL = ["column", "main-top", "main-bottom"];
const GUTTER = 8; // px — the visual gap doubles as the resize hit target
const MIN_COL = 180; // px — no pane track shrinks below these during a drag
const MIN_ROW = 120;
const SIDEBAR_DEFAULT = 220;
const SIDEBAR_MIN = 160;
const SIDEBAR_MAX = 480;

// --- Persisted state (uistate "layout" key) ---
let order = [...PANELS];
let preset = "row";
// row/column track shares, one per pane
let weights = Object.fromEntries(PANELS.map((p) => [p, 1]));
let mainRatio = 0.5; // main pane's share of its axis in the main-* presets
let stackRatio = 0.5; // the first paired pane's share of the other axis
let sidebarWidth = SIDEBAR_DEFAULT;
// Last preset actually rendered, so applyLayout can tell a responsive flip
// (panes need re-measuring) from an ordinary re-run.
let lastEffective = null;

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

/// Does `px` hold `count` tracks of at least `min`, with gutters between them?
const fits = (px, count, min) => px >= count * min + (count - 1) * GUTTER;

/// The preset actually rendered. Two things can make the stored one
/// unrenderable, and neither rewrites it — closing a panel or growing the
/// window puts the arrangement back exactly as the user left it.
///
/// Count: the stacking presets need three open panes, and two panes can only
/// be a row or a column.
///
/// Size: three panes in a row inside a half-screen window are three 200px
/// columns — a terminal too narrow to read a stack trace in, an editor showing
/// half a line, a chat wrapping every other word. When one axis cannot hold
/// the open panes at their minimum and the other can, the layout turns to face
/// the other way. This is the one place the app changes an arrangement the
/// user chose, and it does it only when their choice has stopped working.
function effectivePreset(count, w, h) {
  if (count < 2) return "row";
  let p = preset;
  if (count === 2) p = VERTICAL.includes(p) ? "column" : "row";
  // The main-* presets place exactly three panes (a main and a pair). With a
  // fourth pane open there is no slot for it, so they degrade along the axis
  // they already lean towards.
  if (count > 3) p = VERTICAL.includes(p) ? "column" : "row";
  // Nothing laid out yet (boot, or every panel closed) — nothing to measure,
  // and a zero box would read as "fits nowhere".
  if (!w || !h) return p;

  if (p === "row") return fits(w, count, MIN_COL) || !fits(h, count, MIN_ROW) ? "row" : "column";
  if (p === "column")
    return fits(h, count, MIN_ROW) || !fits(w, count, MIN_COL) ? "column" : "row";

  // main-*: the main pane and the pair split one axis, the pair splits the
  // other — two tracks each way, so both axes have to hold a pair.
  const vertical = p === "main-top" || p === "main-bottom";
  const mainAxis = vertical ? fits(h, 2, MIN_ROW) : fits(w, 2, MIN_COL);
  const crossAxis = vertical ? fits(w, 2, MIN_COL) : fits(h, 2, MIN_ROW);
  if (mainAxis && crossAxis) return p;
  if (fits(h, count, MIN_ROW)) return "column";
  if (fits(w, count, MIN_COL)) return "row";
  return vertical ? "column" : "row"; // nothing fits; keep the stored axis
}

// --- Gutters ---
// A fixed pool of dividers — one fewer than there are panes, which is the most
// any preset needs (a row of all of them; the main-* presets need two) —
// reconfigured on every applyLayout. Each carries a `spec` describing what its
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
  const host = panesEl();
  const open = openPanels();
  host.dataset.count = open.length; // CSS hides the move grips at count 1
  for (const g of gutters) g.style.display = "none";
  for (const p of PANELS) paneEl(p).style.gridArea = "auto";
  if (!open.length) return;

  const eff = effectivePreset(open.length, host.clientWidth, host.clientHeight);
  // A responsive flip changes every pane's box, and the xterm grid and the
  // CodeMirror viewport are both measured, not fluid. Re-fit them once the
  // new tracks have been painted. Guarded by the compare: the dispatched
  // resize re-enters here, and the second pass finds nothing changed.
  if (eff !== lastEffective) {
    lastEffective = eff;
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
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
    // main-*: open[0] takes one whole side (`mainRatio` of that axis), the
    // other two share the rest, split by `stackRatio`. Three tracks either way
    // — main / gutter / pair on the main axis, pane / gutter / pane on the
    // other — so the two orientations differ only in which is rows and which
    // is columns.
    const [main, a, b] = open;
    const vertical = eff === "main-top" || eff === "main-bottom";
    const near = eff === "main-left" || eff === "main-top"; // main on the near side
    const mainAxis = near
      ? `${mainRatio}fr ${GUTTER}px ${1 - mainRatio}fr`
      : `${1 - mainRatio}fr ${GUTTER}px ${mainRatio}fr`;
    const split = `${stackRatio}fr ${GUTTER}px ${1 - stackRatio}fr`;
    host.style.gridTemplateColumns = vertical ? split : mainAxis;
    host.style.gridTemplateRows = vertical ? mainAxis : split;
    const mainLine = near ? 1 : 3; // main's track on the main axis
    const pairLine = near ? 3 : 1; // the pair's track on it
    const mainSpec = { kind: "main", axis: vertical ? "y" : "x", main, other: a, invert: !near };
    const pairSpec = { kind: "stack", axis: vertical ? "x" : "y", a, b };
    if (vertical) {
      paneEl(main).style.gridArea = `${mainLine} / 1 / auto / span 3`;
      paneEl(a).style.gridArea = `${pairLine} / 1`;
      paneEl(b).style.gridArea = `${pairLine} / 3`;
      placeGutter(0, "h", "2 / 1 / auto / span 3", mainSpec);
      placeGutter(1, "v", `${pairLine} / 2`, pairSpec);
    } else {
      paneEl(main).style.gridArea = `1 / ${mainLine} / span 3 / auto`;
      paneEl(a).style.gridArea = `1 / ${pairLine}`;
      paneEl(b).style.gridArea = `3 / ${pairLine}`;
      placeGutter(0, "v", "1 / 2 / span 3 / auto", mainSpec);
      placeGutter(1, "h", `2 / ${pairLine}`, pairSpec);
    }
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
  const horizontal = spec.axis === "x"; // every spec names the axis it drags along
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
  const three = open.length === 3;

  // Container edge strips. With three panes open the dragged pane takes that
  // whole side as the main pane and the other two share the rest; with two,
  // there is no "rest" to share, so it's a plain row or column with the
  // dragged pane on the dropped-on end. Either way the main pane leads the
  // order, which is what the main-* presets place first.
  const ex = Math.min(56, host.width * 0.08);
  const ey = Math.min(56, host.height * 0.08);
  /// `main` is the preset for three open panes; `plain` the two-pane fallback,
  /// where there is no third pane to share the rest with. The main pane always
  /// leads the order — that is the slot the main-* presets place first — so
  /// only the plain fallback puts the dragged pane last.
  const edge = (side, main, plain) => ({
    order: three || side === "left" || side === "top" ? [drag, ...rest] : [...rest, drag],
    preset: three ? main : plain,
    rect: slice(host, side),
  });
  if (x < host.left + ex) return edge("left", "main-left", "row");
  if (x > host.right - ex) return edge("right", "main-right", "row");
  if (y < host.top + ey) return edge("top", "main-top", "column");
  if (y > host.bottom - ey) return edge("bottom", "main-bottom", "column");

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
  const open = openPanels();
  if (!open.length) return;
  const host = panesEl();
  if (effectivePreset(open.length, host.clientWidth, host.clientHeight) === lastEffective) return;
  applyLayout();
}
