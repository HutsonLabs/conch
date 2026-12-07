// Panels: up to four rounded wells in fixed slots, each with one tab row that
// mixes shells, files and agents (docs/mockups/split-panels). There is no
// "terminal panel" or "editor panel" any more — a panel is a place to show
// tabs, one at a time, and a tab can be moved into a new panel.
//
// Slots follow the count, never the history: 1 alone; 2 to the right of 1;
// 3 full width along the bottom; 4 to the right of 3. A panel that empties
// closes and the ones after it shift up a slot; closing a panel closes its
// tabs. Panel 1 always stays while anything is open.
//
// The two engines keep their tabs. terminals.js and editor.js still own what a
// tab is (shells, buffers) and hand their lists over through ownerStrip(),
// which stands in for the TabStrip they used to build. This module decides
// which panel each tab lives in and which tab a panel shows, then lays the
// engines' content over the panel bodies in pixels — xterm hosts and the
// CodeMirror pane are positioned, never reparented, as layout.js always did.
//
// Each panel holding files has an editor group of its own (editor.js) — its
// own CodeMirror view and header — so a file tab moves like any other, and two
// files can sit side by side. This module says which panel a tab is in; the
// editor lays its groups over the panels it is handed (placeGroups).
//
// Desktop only. The phone keeps its one-pane-at-a-time layout (mobileUi.js).
import { el } from "./dom.js";
import { TabStrip } from "./tabstrip.js";
import { showMenu } from "./menu.js";
import { getUiState, saveUiState } from "./uistate.js";
import { fileIcon } from "./icons.js";
import { terminalLook } from "./agentIcons.js";
import { labelledTitle } from "./tabLabel.js";
import { isIpad } from "./platform.js";

// Up to four panels on the desktop. The iPad has room for two side by side
// in a landscape window at least IPAD_WIDE points wide, and one below that
// (portrait, Split View, Slide Over, a narrow Stage Manager window); a window
// that narrows folds its second panel into the first (docs/mockups/ipad-parity).
export const MAX_PANELS = isIpad ? 2 : 4;
export const IPAD_WIDE = 1100;

/// How many panels fit right now.
export function panelLimit(width = typeof window === "undefined" ? Infinity : window.innerWidth) {
  return isIpad && width < IPAD_WIDE ? 1 : MAX_PANELS;
}
const GAP = 8; // px between panels — the gutter's hit target too
const MIN_SHARE = 0.18; // a gutter drag stops short of crushing a panel
const SLOT_NAMES = ["", "on the right", "along the bottom", "bottom right"];
const ENGINE = { term: "terminal", editor: "editor" };

const ICON = {
  plus:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5l0 14" /><path d="M5 12l14 0" /></svg>',
  close:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6l-12 12" /><path d="M6 6l12 12" /></svg>',
};

// --- State ---
// A ref names one tab across both owners: "term:<tid>" / "editor:<id>".
let panels = []; // [{ id, refs: [ref], front: ref | null }]
let panelSeq = 0;
const newPanel = () => ({ id: ++panelSeq, refs: [], front: null });
let focused = null; // the panel object with the keyboard
const owners = {
  term: { items: new Map(), order: [], active: null, seen: null, wasOn: false, cb: null },
  editor: { items: new Map(), order: [], active: null, seen: null, wasOn: false, cb: null },
};
// Where a tab sits, by its stable key (a shell's pane key, a file's path):
// key -> panel index. Survives restarts and workspace switches, so a tab
// comes back to the slot it was left in.
let homes = {};
let fronts = {}; // panel index -> key of the tab it showed
let ratios = { top: 0.5, bottom: 0.5, rows: 0.6 };
let pending = null; // { owner, index, at } — where the owner's next new tab goes
let enabled = false;
let frames = []; // the four frame elements, reused
let gridEl, panesEl;

const refOf = (owner, id) => `${owner}:${id}`;
const split = (ref) => {
  const i = ref.indexOf(":");
  return [ref.slice(0, i), ref.slice(i + 1)];
};
const engineOn = (owner) => document.body.dataset[ENGINE[owner]] === "on";
const panelOf = (ref) => panels.find((p) => p.refs.includes(ref)) ?? null;
const itemOf = (ref) => {
  const [o, id] = split(ref);
  return owners[o]?.items.get(id) ?? null;
};
const keyOf = (ref) => {
  const [o] = split(ref);
  const it = itemOf(ref);
  return it?.key ? `${o}:${it.key}` : null;
};
const isEditor = (ref) => ref.startsWith("editor:");

/// The id of the panel `ref` is in, or null — stable for the panel's life,
/// which is what an editor group is keyed by.
export const panelIdOf = (ref) => panelOf(ref)?.id ?? null;

export const panelsEnabled = () => enabled;
export const panelCount = () => panels.length;

// --- Persistence ---

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    panels.forEach((p, i) => {
      for (const r of p.refs) {
        const k = keyOf(r);
        if (k) homes[k] = i;
      }
      const fk = p.front && keyOf(p.front);
      if (fk) fronts[i] = fk;
    });
    // Keep the map from growing forever: a few hundred keys is years of tabs.
    const keys = Object.keys(homes);
    if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete homes[k];
    saveUiState({ panelLayout: { homes, fronts, ratios } });
  }, 250);
}

function load() {
  const s = getUiState().panelLayout;
  if (!s) return;
  if (s.homes && typeof s.homes === "object") homes = { ...s.homes };
  if (s.fronts && typeof s.fronts === "object") fronts = { ...s.fronts };
  const ok = (v) => typeof v === "number" && v >= MIN_SHARE && v <= 1 - MIN_SHARE;
  for (const k of ["top", "bottom", "rows"]) if (ok(s.ratios?.[k])) ratios[k] = s.ratios[k];
}

// --- The owners' side ---

/// What terminals.js and editor.js build instead of a TabStrip on the
/// desktop. `cb`: { onSelect(id), onClose(id), focus(), hostOf?(id), newTab?,
/// onRename?(id) — double-click / F2 on its tab, menu?(id) — rows of its own
/// atop the tab's right-click menu }.
/// render() takes the same list a TabStrip does, plus `key` (stable across
/// restarts) and, for shells, `agent` (the foreground command) / `kind`.
export function ownerStrip(owner, cb) {
  owners[owner].cb = cb;
  return {
    render(list, activeId) {
      const o = owners[owner];
      o.items = new Map(list.map((t) => [String(t.id), t]));
      o.order = list.map((t) => String(t.id));
      o.active = activeId == null ? null : String(activeId);
      sync();
    },
    // A rename edits the tab where it is shown: in its panel's strip.
    beginRename(id, commit, opts) {
      const ref = refOf(owner, id);
      const fr = frames[panels.indexOf(panelOf(ref))];
      return fr ? fr.strip.beginRename(ref, commit, opts) : false;
    },
  };
}

/// Re-read the engines' on/off flags — main.js calls this whenever it paints
/// one, since an engine switched off takes its tabs out of every panel.
export function enginesChanged() {
  if (enabled) sync();
}

function place(ref, owner) {
  const key = keyOf(ref);
  let index;
  // A request a refused spawn (the shell cap) never consumed must not
  // capture some later, unrelated tab.
  if (pending && Date.now() - pending.at > 5000) pending = null;
  if (pending && pending.owner === owner) {
    index = pending.index;
    pending = null;
  } else if (key != null && homes[key] != null) {
    index = homes[key];
  } else {
    index = focused ? panels.indexOf(focused) : 0;
  }
  if (index === "new") index = panels.length;
  index = Math.max(0, Math.min(index, panelLimit() - 1));
  while (panels.length <= index) panels.push(newPanel());
  const p = panels[index];
  // Beside the tab in front, the way a browser opens one.
  const at = p.front ? p.refs.indexOf(p.front) + 1 : p.refs.length;
  p.refs.splice(at, 0, ref);
  // New tabs come forward in their panel — a shell has to be laid out
  // before xterm can measure it, and a file you just opened is the one you
  // want to see. A restored front wins back below.
  p.front = ref;
  if (key != null && fronts[index] === key) p.restoredFront = ref;
}

/// Reconcile the panels with what the owners hold. Cheap: a few small arrays.
function sync() {
  if (!enabled) return;
  const want = new Set();
  for (const [o, d] of Object.entries(owners)) {
    if (!engineOn(o)) continue;
    for (const id of d.order) want.add(refOf(o, id));
  }
  for (const p of panels) {
    // The front tab closing brings its neighbour forward, as a strip does.
    const at = p.refs.indexOf(p.front);
    p.refs = p.refs.filter((r) => want.has(r));
    if (at >= 0 && !p.refs.includes(p.front)) p.front = p.refs[Math.min(at, p.refs.length - 1)] ?? null;
  }
  const placed = new Set(panels.flatMap((p) => p.refs));
  for (const [o, d] of Object.entries(owners)) {
    if (!engineOn(o)) continue;
    for (const id of d.order) {
      const r = refOf(o, id);
      if (!placed.has(r)) place(r, o);
    }
  }
  // The owner's own activation (a new tab, a click it handled itself, a
  // workspace switch) brings that tab forward in its panel.
  for (const [o, d] of Object.entries(owners)) {
    const on = engineOn(o);
    if (on && d.active != null && (d.active !== d.seen || !d.wasOn)) {
      const r = refOf(o, d.active);
      const p = panelOf(r);
      if (p) p.front = r;
    }
    d.seen = d.active;
    d.wasOn = on;
  }
  for (const p of panels) {
    if (p.restoredFront && p.refs.includes(p.restoredFront)) p.front = p.restoredFront;
    delete p.restoredFront;
  }
  compact();
  render();
}

/// Drop empty panels; the ones after an emptied panel shift up a slot.
function compact() {
  panels = panels.filter((p) => p.refs.length);
  // An engine that is on but holds nothing yet (the first shell is still
  // spawning; the editor with no file) keeps panel 1 on screen rather than
  // flashing the start screen.
  if (!panels.length && (engineOn("term") || engineOn("editor"))) panels.push(newPanel());
  for (const p of panels) if (!p.refs.includes(p.front)) p.front = p.refs[0] ?? null;
  if (!panels.includes(focused)) focused = panels[0] ?? null;
}

// --- Moving tabs ---

/// Can `ref` leave its panel for another? Not when it is all that panel
/// holds — moving it would only relocate the panel.
function movable(ref) {
  const p = panelOf(ref);
  return !!p && p.refs.length > 1;
}

export function canMoveToNewPanel(ref) {
  return panels.length < panelLimit() && movable(ref);
}

/// Move a tab to panel `to` (an index, or "new" for the next slot).
export function moveTab(ref, to) {
  const from = panelOf(ref);
  if (!from) return false;
  if (to === "new") {
    if (!canMoveToNewPanel(ref)) return false;
    panels.push(newPanel());
    to = panels.length - 1;
  }
  const dest = panels[to];
  if (!dest || dest === from) return false;
  const at = from.refs.indexOf(ref);
  from.refs = from.refs.filter((r) => r !== ref);
  if (from.front === ref) from.front = from.refs[Math.min(at, from.refs.length - 1)] ?? null;
  dest.refs.push(ref);
  dest.front = ref;
  focused = dest;
  compact();
  render();
  persist();
  bringOwnerTo(ref, true);
  return true;
}

/// Close every tab in a panel; the panel goes with its last tab.
function closePanel(p) {
  // Files first and together — the editor asks about a dirty view tab once.
  for (const r of [...p.refs]) {
    const [o, id] = split(r);
    owners[o].cb?.onClose(id);
  }
}

// --- Selecting and focus ---

/// Make the owner's notion of "active" match the tab a panel shows, so the
/// keyboard, find and the editor's header act on what the user is looking at.
function bringOwnerTo(ref, focus) {
  const [o, id] = split(ref);
  const d = owners[o];
  if (!d.cb) return;
  if (d.active !== id) {
    d.seen = id; // the owner's echo of this switch shouldn't re-front anything
    d.cb.onSelect(id);
  }
  if (focus) d.cb.focus?.(id);
}

function select(p, ref, focus = true) {
  p.front = ref;
  focused = p;
  render();
  persist();
  bringOwnerTo(ref, focus);
}

/// Which panel holds the keyboard. Kept in step by focusin, so a click into a
/// shell or the editor moves it as surely as a click on a tab.
function onFocusIn(e) {
  const t = e.target;
  let p = null;
  const host = t.closest?.(".term-tab");
  if (host) p = panels.find((q) => q.front && hostOf(q.front) === host) ?? null;
  else if (t.closest?.(".ed-group")) {
    const id = +t.closest(".ed-group").dataset.panel;
    p = panels.find((q) => q.id === id) ?? null;
  } else {
    const f = t.closest?.(".panel");
    if (f) p = panels[+f.dataset.i] ?? null;
  }
  if (!p || p === focused) return;
  focused = p;
  paintFocus();
  if (p.front) bringOwnerTo(p.front, false);
}

const hostOf = (ref) => {
  const [o, id] = split(ref);
  return o === "term" ? owners.term.cb?.hostOf?.(id) ?? null : null;
};

// --- Keyboard entry points (main.js) ---

/// ⌘T: a new shell in the focused panel.
export function newShellInFocused() {
  const i = focused ? panels.indexOf(focused) : 0;
  newShellIn(i);
}

/// ⌘⇧T: a new shell in a panel of its own — the next free slot, or the
/// focused panel when every slot is taken. False when it had to fall back.
export function newShellInNewPanel() {
  if (enabled && panels.length < panelLimit()) {
    newShellIn("new");
    return true;
  }
  newShellInFocused();
  return false;
}

function newShellIn(index) {
  pending = { owner: "term", index, at: Date.now() };
  if (!engineOn("term")) window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  owners.term.cb?.newTab?.();
}

/// ⌘⇧W: close the focused panel's tab.
export function closeFocusedTab() {
  const r = focused?.front;
  if (!r) return false;
  const [o, id] = split(r);
  owners[o].cb?.onClose(id);
  return true;
}

/// ⌃⇥ / ⌃⇧⇥ within the focused panel.
export function cycleFocusedTab(dir) {
  const p = focused;
  if (!p || p.refs.length < 2) return;
  const i = p.refs.indexOf(p.front);
  select(p, p.refs[(i + dir + p.refs.length) % p.refs.length]);
}

/// ⌘1…9 within the focused panel.
export function selectFocusedTab(n) {
  const p = focused;
  if (!p || !p.refs.length) return;
  select(p, p.refs[Math.min(n, p.refs.length - 1)]);
}

/// ⌘⌥←/→: the next panel along, in slot order.
export function cyclePanelFocus(dir) {
  if (panels.length < 2) return false;
  const i = Math.max(0, panels.indexOf(focused));
  const p = panels[(i + dir + panels.length) % panels.length];
  if (p.front) select(p, p.front);
  return true;
}

/// ⌘\: the focused tab to a new panel, or along to the next one once all
/// four slots are taken.
export function moveFocusedTab() {
  const r = focused?.front;
  if (!r) return false;
  if (canMoveToNewPanel(r)) return moveTab(r, "new");
  if (panels.length > 1 && movable(r))
    return moveTab(r, (panels.indexOf(focused) + 1) % panels.length);
  return false;
}

/// ⌘1 / ⌘2 and every "show the terminal / editor" request: bring that
/// engine's current tab forward in its panel and focus it. False when the
/// engine has no tab on screen to bring.
export function showKind(name) {
  const owner = name === "editor" ? "editor" : "term";
  const d = owners[owner];
  if (d.active == null) return false;
  const r = refOf(owner, d.active);
  const p = panelOf(r);
  if (!p) return false;
  select(p, r);
  return true;
}

/// "terminal" | "editor" | null — what the focused panel shows, for the keys
/// that still mean "the pane I'm in" (⌘R, ⌘T in the editor).
export function focusedKind() {
  const r = focused?.front;
  if (!r) return null;
  return isEditor(r) ? "editor" : "terminal";
}

// --- Rendering ---

/// How one owner's item wears a tab in a mixed strip: its title, icon and
/// icon color. `owner` is "term" or "editor"; `it` the item the owner handed
/// over. Shared with the phone's tab strip (mobileTabs.js), so a shell, an
/// agent and a file look the same on every device.
export function tabLook(owner, it) {
  if (owner === "term") {
    // A renamed tab (tabLabel.js) also hands over its `auto` title and its
    // `label`: the agent's name stands in for the auto title, then the rename
    // dresses whichever won.
    const auto = it.auto ?? it.title;
    const look = terminalLook(it.agent, auto);
    // An agent's own title (its task) is more specific than its name; a
    // shell's prompt title is not.
    const named = look.label && (!auto || /^Shell \d+$/.test(auto)) ? look.label : auto;
    let title = labelledTitle(named, it.label);
    // Another device's shell, watched (terminals.js watchShell).
    if (it.watch) title = `${it.watch === "ro" ? "Read-only" : "Shared"} · ${title}`;
    return { title, icon: look.icon, iconColor: look.color, agent: look.agent };
  }
  const name = it.path ? it.path.slice(it.path.lastIndexOf("/") + 1) : it.title;
  return { title: it.title, icon: fileIcon(name || "") || undefined };
}

function tabView(ref) {
  const [o, id] = split(ref);
  const it = owners[o].items.get(id);
  if (!it) return { id: ref, title: "…" };
  const { title, icon, iconColor } = tabLook(o, it);
  if (o === "term") return { ...it, id: ref, title, icon, iconColor, closable: true };
  return { ...it, id: ref, icon, closable: true };
}

function makeFrame(i) {
  const f = el("section", "panel");
  f.dataset.i = i;
  f.setAttribute("aria-label", `Panel ${i + 1}`);
  const head = el("div", "pane-header panel-header");
  const num = el("span", "panel-num", String(i + 1));
  num.setAttribute("aria-hidden", "true");
  const btn = (cls, svg, title, run) => {
    const b = el("button", `pane-btn ${cls}`);
    b.innerHTML = svg;
    b.title = title;
    b.setAttribute("aria-label", title.replace(/\s+\(.*\)$/, ""));
    b.addEventListener("click", run);
    return b;
  };
  const add = btn("panel-new", ICON.plus, "New terminal (⌘T)", () => newShellIn(+f.dataset.i));
  const shut = btn("panel-close", ICON.close, "Close the panel and its tabs", () => {
    const p = panels[+f.dataset.i];
    if (p) closePanel(p);
  });
  head.append(num, add, shut);
  const body = el("div", "panel-body");
  f.append(head, body);
  gridEl.appendChild(f);
  const strip = new TabStrip(null, {
    mount: { parent: head, before: add },
    onSelect: (ref) => {
      const p = panels[+f.dataset.i];
      if (p) select(p, ref);
    },
    onClose: (ref) => {
      const [o, id] = split(ref);
      owners[o].cb?.onClose(id);
    },
    onMenu: (ref, ev) => tabMenu(ref, ev),
    // Double-click / F2: the owner's, if it renames (the terminal does).
    onRename: (ref) => {
      const [o, id] = split(ref);
      owners[o].cb?.onRename?.(id);
    },
  });
  // A click on a frame's empty header still focuses the panel.
  head.addEventListener("mousedown", (e) => {
    if (e.target.closest("button, .pane-tab")) return;
    const p = panels[+f.dataset.i];
    if (p?.front) select(p, p.front);
  });
  return { el: f, head, body, num, add, shut, strip };
}

function tabMenu(ref, ev) {
  const p = panelOf(ref);
  if (!p) return;
  const at = panels.indexOf(p);
  const what = "Move";
  const next = panels.length;
  // The owner's own rows first (the terminal's rename), then the moves.
  const [o, id] = split(ref);
  const entries = [...(owners[o].cb?.menu?.(id) ?? [])];
  if (entries.length) entries.push("-");
  // One panel (a narrow iPad window): nowhere to move a tab to.
  const limit = panelLimit();
  if (limit > 1) entries.push({
    label: next < limit ? `${what} to a new panel ${SLOT_NAMES[next]}` : `${what} to a new panel (${limit === 4 ? "four" : "two"} is the most)`,
    disabled: !canMoveToNewPanel(ref),
    run: () => moveTab(ref, "new"),
  });
  panels.forEach((q, i) => {
    if (i === at) return;
    entries.push({
      label: `${what} to panel ${i + 1}`,
      disabled: !movable(ref),
      run: () => moveTab(ref, i),
    });
  });
  if (entries.length && entries.at(-1) !== "-") entries.push("-");
  entries.push({ label: "Close the tab", run: () => owners[o].cb?.onClose(id) });
  showMenu(ev.clientX, ev.clientY, entries);
}

/// Panel rects, as CSS (percent + px), for `n` panels — and the gutters
/// between them. Slots: 1 | 2 on top, 3 (| 4) below.
function slotRects(n) {
  const g = GAP / 2;
  const rows = n > 2 ? ratios.rows * 100 : 100;
  const row = (top, height, count, share) =>
    count === 1
      ? [{ left: "0px", width: "100%", top, height }]
      : [
          { left: "0px", width: `calc(${share * 100}% - ${g}px)`, top, height },
          { left: `calc(${share * 100}% + ${g}px)`, width: `calc(${100 - share * 100}% - ${g}px)`, top, height },
        ];
  const topH = n > 2 ? `calc(${rows}% - ${g}px)` : "100%";
  const rects = row("0px", topH, Math.min(n, 2), ratios.top);
  if (n > 2) rects.push(...row(`calc(${rows}% + ${g}px)`, `calc(${100 - rows}% - ${g}px)`, n - 2, ratios.bottom));
  const gutters = [];
  if (n >= 2) gutters.push({ axis: "x", key: "top", left: `calc(${ratios.top * 100}% - ${g}px)`, top: "0px", width: `${GAP}px`, height: topH });
  if (n >= 3) gutters.push({ axis: "y", key: "rows", left: "0px", top: `calc(${rows}% - ${g}px)`, width: "100%", height: `${GAP}px` });
  if (n >= 4)
    gutters.push({ axis: "x", key: "bottom", left: `calc(${ratios.bottom * 100}% - ${g}px)`, top: `calc(${rows}% + ${g}px)`, width: `${GAP}px`, height: `calc(${100 - rows}% - ${g}px)` });
  return { rects, gutters };
}

let gutterEls = [];

function render() {
  if (!enabled) return;
  const n = panels.length;
  const was = panesEl.dataset.count;
  panesEl.dataset.count = String(n);
  // The start screen (startScreen.js) is the one thing on screen at zero.
  if (was !== String(n) && (was === "0" || n === 0))
    window.dispatchEvent(new CustomEvent("panes-empty", { detail: n === 0 }));
  const { rects, gutters } = slotRects(n);
  // One tab in the whole window: index.html can drop its header row
  // (Settings ▸ Appearance ▸ Layout, "Hide tabs with one tab open").
  document.body.classList.toggle("solo-tab", n === 1 && panels[0].refs.length === 1);
  frames.forEach((fr, i) => {
    const p = panels[i];
    fr.el.hidden = !p;
    if (!p) return;
    Object.assign(fr.el.style, rects[i]);
    fr.el.classList.toggle("focus", p === focused);
    fr.num.hidden = n < 2;
    fr.strip.render(p.refs.map(tabView), p.front);
    fr.shut.hidden = n < 2;
  });
  gutterEls.forEach((g, i) => {
    const s = gutters[i];
    g.hidden = !s;
    if (!s) return;
    g.className = `panel-gutter ${s.axis === "x" ? "v" : "h"}${g.classList.contains("dragging") ? " dragging" : ""}`;
    g.dataset.key = s.key;
    Object.assign(g.style, { left: s.left, top: s.top, width: s.width, height: s.height });
  });
  placeEngines();
}

function paintFocus() {
  frames.forEach((fr, i) => fr.el.classList.toggle("focus", panels[i] === focused && !!panels[i]));
  placeEngines();
}

/// Re-place the engines' content — terminals.js calls it when its banner
/// comes or goes, which changes the active shell's box.
export const relayoutPanels = () => enabled && placeEngines();

// --- Lining the outer panels up with the window's chrome ---
// The split layout is the reference: each panel a well --sb-gap in from the
// window (and the open sidebar), a shell's text 10px inside it. A lone panel
// keeps the left gap (its edge on the crumb capsule's, index.html --main-x)
// but runs flush to the window on its other sides, so its content keeps the
// split's spacing itself there: --sb-gap more on each flush side. And where
// a panel meets
// the window's own edge, its first line lines up with the window's
// controls, which share one row with the sidebar's header icons:
//   - top (the top bar hidden): the first line is centred on that row,
//     --sb-row down (the traffic lights' centre, y = 26 on macOS);
//   - left (the sidebar closed): the text starts where the controls do,
//     --chrome-x in (the traffic lights' left edge, --wc-pad; the toggle
//     well's in a browser; GNOME's left controls');
//   - right: mirrored, --chrome-x in from the window's right edge — where
//     the top bar's last button ends on macOS.
// The text never comes nearer a panel's edge than --panel-inset — except a
// lone panel's left, which keeps the place it had when the panel ran flush
// to the window (--chrome-x, at least --panel-inset in from the window), so
// the text may sit nearer the panel's edge (4px in a browser), though never
// nearer than half --panel-inset. With both
// bars hidden there's nothing in the corner to collide with: the traffic
// lights go out with the bar (topbar.js) and the toggle group fades.

/// The chrome's metrics, in px, as index.html resolves them (a hidden probe
/// carries the variables, so UI scale and the platform classes apply).
let probe = null;
function chromeMetrics() {
  if (!probe) {
    probe = el("div");
    probe.id = "chrome-probe";
    probe.setAttribute("aria-hidden", "true");
    document.body.appendChild(probe);
  }
  const s = getComputedStyle(probe);
  return { x: parseFloat(s.paddingLeft), row: parseFloat(s.paddingTop), gap: parseFloat(s.paddingRight),
    inset: parseFloat(s.paddingBottom) };
}

/// The first line of the editor's header row: half its content box.
let edLineHalf = 0;
const edObserved = new WeakSet();
let edRo = null;
function editorLineHalf() {
  edRo ??= new ResizeObserver(() => {
    const was = edLineHalf;
    measureEditorLine();
    if (edLineHalf !== was) placeEngines();
  });
  for (const h of document.querySelectorAll("#panes #editor-header")) {
    if (edObserved.has(h)) continue;
    edObserved.add(h);
    edRo.observe(h);
  }
  measureEditorLine();
  return edLineHalf;
}
function measureEditorLine() {
  for (const h of document.querySelectorAll("#panes #editor-header")) {
    if (!h.clientHeight) continue;
    const s = getComputedStyle(h);
    edLineHalf = (h.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / 2;
    return;
  }
}

/// A shell's cell height, and the width its scrollbar keeps clear of text,
/// which terminals.js publishes on #terminal-stack whenever it fits.
const stackData = (k) => parseFloat(document.getElementById("terminal-stack")?.dataset[k]) || 0;

/// Where a panel's content goes, as insets from its body's edges: the
/// shell's host (`term`), the editor's (`ed`, plus its header's padding,
/// `edPad`), and the frame's own tab row (`head`, CSS variables).
function edgeLayout(fr, base, m, state) {
  const f = fr.el.getBoundingClientRect();
  const b = fr.body.getBoundingClientRect();
  const near = (a, c) => Math.abs(a - c) < 1;
  const outer = { l: near(f.left, base.left), r: near(f.right, base.right), t: near(f.top, base.top), b: near(f.bottom, base.bottom) };
  // How far the pane area's outer edges sit in from the window (or the
  // sidebar): --sb-gap on the left; on the other sides a lone panel's are
  // flush, a split's --sb-gap in.
  const off = state.lone ? 0 : m.gap;
  // A flush side keeps the split's well spacing.
  const ref = state.lone ? m.gap : 0;
  const body = { l: b.left - f.left, t: b.top - f.top, r: f.right - b.right, b: f.bottom - b.bottom };
  const toWindowL = outer.l && !state.sidebar;
  const toWindowT = outer.t && !state.bar;
  // Where the text starts, from the frame's edge, on a side at the window.
  const atX = Math.max(m.inset, m.x - off);
  const atL = state.lone ? Math.max(m.inset / 2, Math.max(m.inset, m.x) - m.gap) : Math.max(m.inset, m.x - m.gap);
  const row = m.row - off; // the chrome row's centre, from the frame's top
  const headHidden = fr.head.offsetHeight === 0;

  const term = { l: 10, t: 0, r: 10, b: 8 };
  const ed = { l: 0, t: 0, r: 0, b: 0 };
  const edPad = { l: null, r: null, t: null };
  const head = { l: null, r: null, row: null };
  if (outer.l) {
    if (toWindowL) {
      term.l = atL - body.l;
      edPad.l = atL - body.l;
      head.l = atL;
    }
  }
  if (outer.r) {
    // The scrollbar's strip, which no text enters, may run into the margin.
    term.r = Math.max(0, atX - stackData("scrollW") - body.r);
    ed.r = ref;
    edPad.r = atX - body.r - ref;
    head.r = atX;
  }
  if (outer.b) {
    term.b += ref;
    ed.b = ref;
  }
  if (toWindowT) {
    head.row = row;
    // With no tab row the body is the panel's top: its first line goes on
    // the chrome row's centre.
    if (headHidden) {
      const ch = stackData("cellH");
      if (ch) term.t = Math.max(-body.t, row - ch / 2 - body.t);
      const half = editorLineHalf();
      if (half) edPad.t = Math.max(0, row - half - body.t);
    }
  }
  // The terminal pane's own chrome (the banner, the find bar, the hint)
  // spans the shell's host and its 10px margins.
  const pane = { l: term.l - 10, t: term.t, r: term.r - 10, b: term.b - 8 };
  return { b, term, ed, edPad, head, pane };
}

/// Lay the engines' content over the panel bodies: each shown shell's host,
/// and the editor pane over the panel whose front tab is a file.
function placeEngines() {
  const base = panesEl.getBoundingClientRect();
  const desktop = !document.documentElement.classList.contains("mobile");
  const body = document.body;
  const m = desktop ? chromeMetrics() : null;
  const state = {
    lone: panels.length === 1,
    sidebar: body.dataset.files === "on",
    bar: body.dataset.topbar !== "auto" || body.hasAttribute("data-tb-show"),
  };
  const layouts = new Map();
  for (const p of panels) {
    const fr = frames[panels.indexOf(p)];
    const L = desktop ? edgeLayout(fr, base, m, state) : { b: fr.body.getBoundingClientRect(), term: { l: 10, t: 0, r: 10, b: 8 },
      ed: { l: 0, t: 0, r: 0, b: 0 }, edPad: {}, head: {}, pane: { l: 0, t: 0, r: 0, b: 0 } };
    layouts.set(p, L);
    const v = (n) => (n == null ? "" : `${n}px`);
    fr.el.style.setProperty("--ph-l", v(L.head.l));
    fr.el.style.setProperty("--ph-r", v(L.head.r));
    fr.el.style.setProperty("--ph-row", v(L.head.row));
    fr.el.toggleAttribute("data-edge-t", L.head.row != null);
  }
  for (const fr of frames) if (fr.el.hidden) fr.el.removeAttribute("data-edge-t");
  // Shells sit inset from the well's edges, as they did in their own pane;
  // the editor runs edge to edge (its gutters are its margin). Both keep
  // the outer panels' alignment (edgeLayout).
  const rectOf = (p, kind) => {
    const L = layouts.get(p);
    const b = L.b;
    const i = L[kind];
    return {
      left: `${b.left - base.left + i.l}px`,
      top: `${b.top - base.top + i.t}px`,
      width: `${Math.max(0, b.width - i.l - i.r)}px`,
      height: `${Math.max(0, b.height - i.t - i.b)}px`,
    };
  };
  const shown = new Set();
  const dim = panels.length > 1;
  // The terminal's pane-level chrome — the broadcast banner, the ⌘F bar,
  // the integration hint — rides over whichever panel shows the active
  // shell (index.html reads these variables). The banner takes its height
  // from that shell rather than covering its top row.
  const tp = document.getElementById("terminal-pane");
  const t = owners.term;
  const activeRef = t.active != null && engineOn("term") ? refOf("term", t.active) : null;
  const ap = activeRef ? panels.find((p) => p.front === activeRef) ?? null : null;
  let bannerH = 0;
  if (ap) {
    const r = rectOf(ap, "pane");
    tp.style.setProperty("--term-l", r.left);
    tp.style.setProperty("--term-t", r.top);
    tp.style.setProperty("--term-w", r.width);
    tp.style.setProperty("--term-h", r.height);
    const banner = tp.querySelector(":scope > .cast-banner");
    if (banner && !banner.hidden) bannerH = banner.offsetHeight + 6;
  }
  tp.dataset.front = ap ? "on" : "off";
  for (const p of panels) {
    const host = p.front ? hostOf(p.front) : null;
    if (!host) continue;
    shown.add(host);
    const r = rectOf(p, "term");
    if (p === ap && bannerH) {
      r.top = `${parseFloat(r.top) + bannerH}px`;
      r.height = `${Math.max(0, parseFloat(r.height) - bannerH)}px`;
    }
    Object.assign(host.style, r);
    host.classList.add("shown");
    host.classList.toggle("dim", dim && p !== focused);
  }
  for (const host of document.querySelectorAll("#terminal-stack > .term-tab.shown"))
    if (!shown.has(host)) host.classList.remove("shown", "dim");
  // Every panel holding files gets an editor group over its body; the
  // editor shows the ones whose front tab is a file.
  owners.editor.cb?.place?.(panels.filter((p) => p.refs.some(isEditor)).map((p) => ({
    panelId: p.id,
    rect: rectOf(p, "ed"),
    pad: layouts.get(p).edPad,
    front: p.front && isEditor(p.front) ? split(p.front)[1] : null,
    dim: dim && p !== focused,
  })));
}

// --- Dragging tabs ---
// Pointer-driven rather than HTML5 drag and drop: dnd.js owns the latter for
// tree rows and Finder files, and a tab must never land in a shell as text.
// Targets, checked in order: a tab row (insert there — a reorder in the
// same panel), the next slot (a new panel, where it will appear), another
// panel's body (move into it).

let dropEl = null;
let drag = null; // { ref, x, y, active, target }

function onTabPointerDown(e) {
  if (e.button !== 0) return;
  const row = e.target.closest?.(".panel .pane-tab");
  if (!row || e.target.closest("button, input")) return;
  drag = { ref: row.dataset.tab, x: e.clientX, y: e.clientY, active: false, target: null, row };
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd, { once: true });
}

function nextSlotZone(box) {
  const n = panels.length;
  if (!drag || n >= panelLimit() || !canMoveToNewPanel(drag.ref)) return null;
  const label = `New panel ${n + 1} ${SLOT_NAMES[n]}`;
  if (n === 2) {
    const h = box.height * 0.4;
    return { hot: { left: box.left, top: box.bottom - box.height * 0.3, right: box.right, bottom: box.bottom },
      show: { left: box.left, top: box.bottom - h, width: box.width, height: h }, label };
  }
  const r = frames[n === 1 ? 0 : 2].el.getBoundingClientRect();
  return { hot: { left: r.left + r.width * 0.62, top: r.top, right: r.right, bottom: r.bottom },
    show: { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height }, label };
}

function dropTarget(x, y) {
  const under = document.elementFromPoint(x, y);
  const strip = under?.closest?.(".panel .pane-tabs");
  if (strip) {
    const i = +strip.closest(".panel").dataset.i;
    const rows = [...strip.querySelectorAll(".pane-tab")];
    let at = rows.findIndex((r) => {
      const b = r.getBoundingClientRect();
      return x < b.left + b.width / 2;
    });
    if (at < 0) at = rows.length;
    const b = strip.getBoundingClientRect();
    const edge = at < rows.length ? rows[at].getBoundingClientRect().left - 2 : (rows.at(-1)?.getBoundingClientRect().right ?? b.left) + 1;
    return { kind: "strip", index: i, at, show: { left: edge - 1, top: b.top + 2, width: 3, height: b.height - 4 }, bar: true };
  }
  const box = gridEl.getBoundingClientRect();
  const slot = nextSlotZone(box);
  if (slot && x >= slot.hot.left && x <= slot.hot.right && y >= slot.hot.top && y <= slot.hot.bottom)
    return { kind: "new", show: slot.show, label: slot.label };
  const from = panelOf(drag.ref);
  for (const [i, p] of panels.entries()) {
    if (p === from) continue;
    const r = frames[i].el.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    if (!movable(drag.ref)) return null;
    return { kind: "move", index: i, show: { left: r.left, top: r.top, width: r.width, height: r.height },
      label: `Move to panel ${i + 1}` };
  }
  return null;
}

function onDragMove(e) {
  if (!drag) return;
  if (!drag.active) {
    if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 6) return;
    drag.active = true;
    document.body.classList.add("tab-dragging");
    drag.row.classList.add("dragging");
  }
  drag.target = dropTarget(e.clientX, e.clientY);
  const t = drag.target;
  dropEl.hidden = !t;
  if (!t) return;
  dropEl.classList.toggle("bar", !!t.bar);
  dropEl.firstChild.textContent = t.label ?? "";
  Object.assign(dropEl.style, {
    left: `${t.show.left}px`, top: `${t.show.top}px`, width: `${t.show.width}px`, height: `${t.show.height}px`,
  });
}

function onDragEnd() {
  window.removeEventListener("pointermove", onDragMove);
  const d = drag;
  drag = null;
  dropEl.hidden = true;
  document.body.classList.remove("tab-dragging");
  d?.row.classList.remove("dragging");
  if (!d?.active || !d.target) return;
  const t = d.target;
  if (t.kind === "new") return void moveTab(d.ref, "new");
  if (t.kind === "move") return void moveTab(d.ref, t.index);
  // A tab row: reorder in place, or move there at that position.
  const dest = panels[t.index];
  const from = panelOf(d.ref);
  if (!dest || !from) return;
  if (dest === from) {
    const cur = dest.refs.indexOf(d.ref);
    let at = t.at;
    if (cur < at) at--;
    dest.refs.splice(cur, 1);
    dest.refs.splice(at, 0, d.ref);
    render();
    persist();
    return;
  }
  if (!moveTab(d.ref, t.index)) return;
  // moveTab appends; put it where it was dropped.
  const p = panels.find((q) => q.refs.includes(d.ref));
  const cur = p.refs.indexOf(d.ref);
  p.refs.splice(cur, 1);
  p.refs.splice(Math.min(t.at, p.refs.length), 0, d.ref);
  render();
  persist();
}

// --- Gutters ---

function startGutterDrag(e, g) {
  if (e.button !== 0) return;
  e.preventDefault();
  const key = g.dataset.key;
  const box = gridEl.getBoundingClientRect();
  // The bottom row's own box for its divider; the whole grid otherwise.
  const horizontal = key !== "rows";
  g.setPointerCapture(e.pointerId);
  g.classList.add("dragging");
  document.body.classList.add(horizontal ? "pane-resize-x" : "pane-resize-y");
  const move = (ev) => {
    const f = horizontal ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height;
    ratios[key] = Math.min(1 - MIN_SHARE, Math.max(MIN_SHARE, f));
    render();
  };
  const up = (ev) => {
    g.classList.remove("dragging");
    document.body.classList.remove("pane-resize-x", "pane-resize-y");
    g.removeEventListener("pointermove", move);
    g.removeEventListener("pointerup", up);
    g.releasePointerCapture(ev.pointerId);
    persist();
  };
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", up);
}

// --- Init ---

/// Build the frames. Before the engines build their strips: ownerStrip()
/// needs nothing from here, but sync() needs the frames.
export function initPanels() {
  enabled = true;
  document.body.classList.add("panels");
  panesEl = document.getElementById("panes");
  gridEl = el("div", "panel-grid");
  panesEl.prepend(gridEl);
  load();
  frames = Array.from({ length: MAX_PANELS }, (_, i) => makeFrame(i));
  for (const f of frames) f.el.hidden = true;
  gutterEls = Array.from({ length: 3 }, () => {
    const g = el("div", "panel-gutter");
    g.hidden = true;
    g.title = "Drag to resize · double-click to even out";
    g.addEventListener("pointerdown", (e) => startGutterDrag(e, g));
    g.addEventListener("dblclick", () => {
      ratios[g.dataset.key] = 0.5;
      render();
      persist();
    });
    gridEl.appendChild(g);
    return g;
  });
  document.addEventListener("focusin", onFocusIn);
  gridEl.addEventListener("pointerdown", onTabPointerDown);
  // A click on a tab puts the keyboard in the tab's content (select →
  // focus), so the row must not take focus for itself on the way down.
  // The keyboard's way into a strip (⇥ to it, the arrows) is untouched.
  gridEl.addEventListener("mousedown", (e) => {
    if (e.target.closest?.(".panel .pane-tab") && !e.target.closest("input")) e.preventDefault();
  });
  dropEl = el("div", "panel-drop");
  dropEl.appendChild(el("span", "panel-drop-label"));
  dropEl.hidden = true;
  document.body.appendChild(dropEl);
  // Panel bodies change size with the window, the sidebar and the gutters;
  // the engines' content follows in pixels.
  const ro = new ResizeObserver(() => placeEngines());
  for (const f of frames) ro.observe(f.body);
  ro.observe(panesEl);
  if (isIpad) window.addEventListener("resize", foldToLimit);
}

/// A window that narrowed below its panel count: the extra panels' tabs join
/// the last panel that still fits, in order, its front tab staying in front.
function foldToLimit() {
  const limit = panelLimit();
  if (panels.length <= limit) return;
  const keep = panels[limit - 1];
  for (const p of panels.slice(limit)) {
    keep.refs.push(...p.refs);
    if (p === focused) focused = keep;
  }
  panels = panels.slice(0, limit);
  compact();
  render();
  persist();
}

/// For tests and the e2e harness: the arrangement as plain data.
export function panelsSnapshot() {
  return panels.map((p) => ({ id: p.id, refs: [...p.refs], front: p.front, focused: p === focused }));
}
