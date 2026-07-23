// Pane layout engine. The three panels (terminal / editor / claude) are grid
// items in #panes; this module computes the grid tracks from three pieces of
// persisted state — pane order, a stacking preset, and drag-adjusted sizes —
// and owns the interactions that change them: gutter drags (resize), dragging
// the titlebar view-toggle pills (reorder), and the layout picker menu
// (preset). Panes are placed with grid-area, never reparented, so the xterm
// WebGL canvas and the CodeMirror view are undisturbed by layout changes.
//
// Presets: "row" (side by side), "column" (stacked), and with three panes
// open, "main-left" / "main-right" (first pane in the order runs full height
// on that side, the other two stack beside it).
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

/// Lay the open panes out. Called on boot, on panel toggles, and continuously
/// during gutter drags (it only rewrites grid styles — cheap).
export function applyLayout() {
  const host = panesEl();
  const open = openPanels();
  for (const g of gutters) g.style.display = "none";
  for (const p of PANELS) paneEl(p).style.gridArea = "auto";
  if (!open.length) return;

  const eff = effectivePreset(open.length);
  if (eff === "row" || eff === "column") {
    const isRow = eff === "row";
    const tracks = open.map((p) => `${weights[p]}fr`).join(` ${GUTTER}px `);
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

// --- Reorder: drag the titlebar view-toggle pills ---
// Pointer-based (not HTML5 drag-and-drop, which the Tauri webview's file-drop
// handling can swallow). A drag past a small threshold live-reorders the
// buttons; the pane order follows the button order. The click that would
// otherwise toggle the panel after a drag is swallowed.

function initReorder() {
  const wrap = document.getElementById("view-toggle");
  const buttons = () => [...wrap.querySelectorAll("button[data-view]")];
  // Restore the saved order onto the buttons themselves.
  for (const p of order) {
    const b = wrap.querySelector(`button[data-view="${p}"]`);
    if (b) wrap.appendChild(b);
  }
  for (const btn of buttons()) {
    let startX = 0;
    let dragging = false;
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      startX = e.clientX;
      dragging = false;
      btn.setPointerCapture(e.pointerId);
    });
    btn.addEventListener("pointermove", (e) => {
      if (!btn.hasPointerCapture(e.pointerId)) return;
      if (!dragging && Math.abs(e.clientX - startX) < 6) return;
      dragging = true;
      btn.classList.add("drag-src");
      for (const sib of buttons()) {
        if (sib === btn) continue;
        const r = sib.getBoundingClientRect();
        if (e.clientX > r.left && e.clientX < r.right) {
          wrap.insertBefore(btn, e.clientX < r.left + r.width / 2 ? sib : sib.nextSibling);
          break;
        }
      }
    });
    btn.addEventListener("pointerup", () => {
      if (!dragging) return;
      dragging = false;
      btn.classList.remove("drag-src");
      // Swallow the click this drag's pointerup is about to fire.
      btn.addEventListener(
        "click",
        (ce) => {
          ce.stopImmediatePropagation();
          ce.preventDefault();
        },
        { capture: true, once: true },
      );
      order = buttons().map((b) => b.dataset.view);
      applyLayout();
      save();
    });
  }
}

// --- Layout picker menu ---

const ICONS = {
  row:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="8" height="16" rx="2" /><rect x="13" y="4" width="8" height="16" rx="2" /></svg>',
  column:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="3" width="18" height="8" rx="2" /><rect x="3" y="13" width="18" height="8" rx="2" /></svg>',
  "main-left":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="3" y="4" width="9" height="16" rx="2" /><rect x="14" y="4" width="7" height="7" rx="2" /><rect x="14" y="13" width="7" height="7" rx="2" /></svg>',
  "main-right":
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="12" y="4" width="9" height="16" rx="2" /><rect x="3" y="4" width="7" height="7" rx="2" /><rect x="3" y="13" width="7" height="7" rx="2" /></svg>',
};

const PRESET_DEFS = [
  { id: "row", label: "Side by side", min: 2 },
  { id: "column", label: "Stacked", min: 2 },
  { id: "main-left", label: "Main left + stack", min: 3 },
  { id: "main-right", label: "Main right + stack", min: 3 },
];

function initLayoutMenu() {
  const btn = document.getElementById("layout-btn");
  const menu = document.getElementById("layout-menu");

  const render = () => {
    const count = openPanels().length;
    const eff = effectivePreset(count);
    menu.textContent = "";
    if (count < 2) {
      const empty = document.createElement("div");
      empty.className = "title-menu-empty";
      empty.textContent = "open another panel to arrange the layout";
      menu.appendChild(empty);
      return;
    }
    for (const def of PRESET_DEFS) {
      if (count < def.min) continue;
      const item = document.createElement("button");
      item.type = "button";
      item.innerHTML = ICONS[def.id];
      item.appendChild(document.createTextNode(def.label));
      if (def.id === eff) item.classList.add("current");
      item.addEventListener("click", () => {
        preset = def.id;
        menu.classList.remove("open");
        applyLayout();
        save();
        window.dispatchEvent(new Event("resize"));
      });
      menu.appendChild(item);
    }
  };

  // No stopPropagation here: letting the click bubble lets titlebar.js's
  // window listener close ITS menus when this one opens.
  btn.addEventListener("click", () => {
    const wasOpen = menu.classList.contains("open");
    menu.classList.remove("open");
    if (wasOpen) return;
    render();
    menu.classList.add("open");
    const r = btn.getBoundingClientRect();
    const mr = menu.getBoundingClientRect();
    const left = Math.max(6, Math.min(r.right - mr.width, window.innerWidth - mr.width - 6));
    menu.style.left = left + "px";
    menu.style.top = r.bottom + 6 + "px";
  });
  // Capture phase, so titlebar buttons that stopPropagation on their own
  // clicks (bell / path / branch) still close this menu.
  window.addEventListener(
    "click",
    (e) => {
      if (!e.target.closest("#layout-menu, #layout-btn")) menu.classList.remove("open");
    },
    true,
  );
}

/// Wire everything and apply the persisted layout. Call after the persisted
/// panel on/off flags are painted (main.js restoreLayout) so openPanels() sees
/// the real set.
export function initLayout() {
  load();
  makeGutters();
  initSidebarGutter();
  initReorder();
  initLayoutMenu();
  applyLayout();
}
