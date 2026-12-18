// Panels: rounded wells laid out as a tree the user shapes, each with one tab
// row that mixes shells, files and agents (docs/mockups/split-panels). There
// is no "terminal panel" or "editor panel" — a panel is a place to show
// tabs, one at a time, and a tab can be moved into a panel of its own. A
// terminal tab is one shell: panels are the only way to put two things side
// by side.
//
// The arrangement is a binary tree: a container splits its room in a
// direction ("row" side by side, "col" stacked) at a ratio, and its leaves
// are panels. A new panel opens to the right of or below the focused one
// (⌘D / ⌘⇧D, the tab menu's "Move to new panel right / below", a tab
// dragged to a panel's edge), taking half its room; the divider between two
// panels drags, and a double-click evens it out. A panel that empties
// closes and its sibling takes the room; closing a panel closes its tabs.
// There is no cap on the count, only a floor on a panel's size while its
// divider is dragged (MIN_PANEL). An iPad window narrower than IPAD_WIDE
// shows the focused panel alone, full size, and the others stay as they
// were for when it widens (⌘⌥←/→, or the panel's number, steps through
// them) — nothing is folded, so a narrow iPad never rearranges what a Mac on
// the same host layout shows.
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
// Remembered per workspace (uistate `panelLayout`): the tree, each panel's
// tabs by their stable keys (a shell's pane key, a file's path) and the one
// it showed. Switching workspaces puts the incoming one's tree up with its
// panels dormant — on the tree but not on screen — and each tab, as its
// engine hands it over, wakes the panel it was in. A dormant panel nothing
// claims is dropped once the workspace has settled (or the user rearranges
// things). A remote workspace that follows its host's layout (#58,
// hostLayout.js) has the host's tree pushed in by terminals.js
// (applyHostTree), and every move and resize of a shell here goes back to
// the host through the hooks it sets (setPanelHost); files stay this
// device's own, in the panels they were put in.
//
// Desktop only. The phone keeps its one-pane-at-a-time layout (mobileUi.js).
import { separatorKey, separatorValue } from "./separatorKeys.js";
import { el } from "./dom.js";
import { TabStrip } from "./tabstrip.js";
import { showMenu } from "./menu.js";
import { getUiState, saveUiState } from "./uistate.js";
import { fileIcon } from "./icons.js";
import { terminalLook } from "./agentIcons.js";
import { labelledTitle } from "./tabLabel.js";
import { isIpad } from "./platform.js";
import { onAnchorChange } from "./anchors.js";
import { cornerClear } from "./topbar.js";

// An iPad window at least this many points wide shows every panel; a
// narrower one (portrait, Split View, Slide Over, a narrow Stage Manager
// window) shows the focused one alone (docs/mockups/ipad-parity).
export const IPAD_WIDE = 1100;

/// How many panels show at once: every one, or one in a narrow iPad window.
export function panelLimit(width = typeof window === "undefined" ? Infinity : window.innerWidth) {
  return isIpad && width < IPAD_WIDE ? 1 : Infinity;
}
const narrow = () => panelLimit() === 1;
const GAP = 8; // px between panels — the gutter's hit target too
const MIN_PANEL = 120; // px a divider drag leaves either side
const MIN_RATIO = 0.05; // the host's floor too (hut_core::layout MIN_RATIO)
const SETTLE_MS = 30_000; // how long a switched-to workspace's dormant panels wait
const ENGINE = { term: "terminal", editor: "editor" };

const ICON = {
  plus:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5l0 14" /><path d="M5 12l14 0" /></svg>',
  close:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6l-12 12" /><path d="M6 6l12 12" /></svg>',
};

// --- State ---
// A ref names one tab across both owners: "term:<tid>" / "editor:<id>".
// A node of the tree is a panel or a container `{ dir, ratio, a, b }`.
// A panel: { id, hid, refs: [ref], front: ref | null, keys: [key], frame }.
// `id` is this run's (an editor group is keyed by it); `hid` is the panel's
// durable name, the one persisted and the one a host layout knows it by;
// `keys` are its tabs' stable keys as last seen, which bring a tab back to it.
let root = null;
let panelSeq = 0;
const mintHid = () => "pnl_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const newPanel = (hid = mintHid()) => ({ id: ++panelSeq, hid, refs: [], front: null, keys: [], frame: null });
const isPanel = (n) => !!n && Array.isArray(n.refs);
let focused = null; // the panel object with the keyboard
const owners = {
  term: { items: new Map(), order: [], active: null, seen: null, wasOn: false, cb: null },
  editor: { items: new Map(), order: [], active: null, seen: null, wasOn: false, cb: null },
};
let pending = null; // { owner, into: panel } | { owner, beside: panel, dir }, at — where the next new tab goes
let enabled = false;
let wsKey; // the workspace the tree is for (its root path; "" for no project)
let switchedAt = 0;
// Tabs the engines still held when the workspace switched: the outgoing
// workspace's, until their engine hands over its new list (`fresh`). They
// mustn't be placed into the incoming workspace's panels meanwhile.
let stale = new Set();
let fresh = new Set();
let savedSig = null; // what uistate last got, so an unchanged tree isn't written again
let gridEl, panesEl;

const refOf = (owner, id) => `${owner}:${id}`;
const parse = (ref) => {
  const i = ref.indexOf(":");
  return [ref.slice(0, i), ref.slice(i + 1)];
};
const engineOn = (owner) => document.body.dataset[ENGINE[owner]] === "on";
const itemOf = (ref) => {
  const [o, id] = parse(ref);
  return owners[o]?.items.get(id) ?? null;
};
const keyOf = (ref) => {
  const [o] = parse(ref);
  const it = itemOf(ref);
  return it?.key ? `${o}:${it.key}` : null;
};
const isEditor = (ref) => ref.startsWith("editor:");
const isTerm = (ref) => ref.startsWith("term:");

// --- The tree ---

/// Every panel, in layout order (left to right, top to bottom), dormant ones
/// included.
function allPanels(n = root, out = []) {
  if (!n) return out;
  if (isPanel(n)) out.push(n);
  else {
    allPanels(n.a, out);
    allPanels(n.b, out);
  }
  return out;
}

/// The panels on the tree with tabs, in layout order — or, while an engine
/// is on but nothing has reached a panel yet (the first shell still
/// spawning, a workspace's tabs still coming back), the first panel, empty,
/// rather than a flash of the start screen.
function shownPanels() {
  const all = allPanels();
  const withTabs = all.filter((p) => p.refs.length);
  if (withTabs.length || !all.length || !(engineOn("term") || engineOn("editor"))) return withTabs;
  return [all.includes(focused) ? focused : all[0]];
}

const panelOf = (ref) => allPanels().find((p) => p.refs.includes(ref)) ?? null;

/// `n` with `old` (a node in it) replaced by `next`.
function replaceNode(n, old, next) {
  if (n === old) return next;
  if (!n || isPanel(n)) return n;
  const a = replaceNode(n.a, old, next);
  const b = a === n.a ? replaceNode(n.b, old, next) : n.b;
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

/// `n` without the panel `p`: its sibling takes the parent's place.
function without(n, p) {
  if (!n || n === p) return null;
  if (isPanel(n)) return n;
  const a = without(n.a, p);
  const b = without(n.b, p);
  if (!a) return b;
  if (!b) return a;
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

/// `n` with only the panels `keep` says yes to.
function prune(n, keep) {
  if (!n) return null;
  if (isPanel(n)) return keep(n) ? n : null;
  const a = prune(n.a, keep);
  const b = prune(n.b, keep);
  if (!a) return b;
  if (!b) return a;
  return a === n.a && b === n.b ? n : { ...n, a, b };
}

/// Put the new panel `add` beside `target`, on the far side in `dir`.
function insertBeside(target, dir, add, ratio = 0.5) {
  root = root ? replaceNode(root, target, { dir, ratio, a: target, b: add }) : add;
}

function dropPanel(p) {
  root = without(root, p);
  p.frame?.el.remove();
  p.frame = null;
  if (focused === p) focused = null;
}

/// The container holding `p` directly, and which side `p` is on; null for
/// the root (or a panel not in `n`).
function parentOf(n, p) {
  if (!n || isPanel(n)) return null;
  if (n.a === p) return { node: n, side: "a" };
  if (n.b === p) return { node: n, side: "b" };
  return parentOf(n.a, p) ?? parentOf(n.b, p);
}

/// The panel just after a container's divider: the first of its far side.
const firstPanel = (n) => (isPanel(n) ? n : firstPanel(n.a));

/// The id of the panel `ref` is in, or null — stable for the panel's life,
/// which is what an editor group is keyed by.
export const panelIdOf = (ref) => panelOf(ref)?.id ?? null;

/// The durable name (hid) of the panel `ref` is in, or null.
export const panelHidOf = (ref) => panelOf(ref)?.hid ?? null;

export const panelsEnabled = () => enabled;
export const panelCount = () => shownPanels().length;

/// Remember which tabs `p` holds, by key, so they come back to it — and
/// nowhere else.
function remember(p) {
  const keys = p.refs.map(keyOf).filter(Boolean);
  if (!keys.length) return;
  for (const q of allPanels()) if (q !== p) q.keys = q.keys.filter((k) => !keys.includes(k));
  p.keys = keys;
}

// --- Persistence ---

/// The tree as uistate keeps it: `{p: {h, k, f}}` for a panel (its hid, its
/// tabs' keys, the key it showed), `{d, r, a, b}` for a container.
function serialize(n) {
  if (!n) return null;
  if (isPanel(n)) {
    const k = n.refs.length ? n.refs.map(keyOf).filter(Boolean) : n.keys;
    if (!k.length) return null;
    return { p: { h: n.hid, k, f: (n.front && keyOf(n.front)) ?? n.restoreFront ?? null } };
  }
  const a = serialize(n.a);
  const b = serialize(n.b);
  if (!a || !b) return a ?? b;
  return { d: n.dir, r: n.ratio, a, b };
}

/// serialize()'s output as a tree of dormant panels; null for anything
/// malformed.
function deserialize(s, seen = new Set()) {
  if (!s || typeof s !== "object") return null;
  if (s.p) {
    const { h, k, f } = s.p;
    if (typeof h !== "string" || !h || seen.has(h) || !Array.isArray(k)) return null;
    seen.add(h);
    const p = newPanel(h);
    p.keys = k.filter((x) => typeof x === "string");
    p.restoreFront = typeof f === "string" ? f : null;
    return p.keys.length ? p : null;
  }
  if (s.d !== "row" && s.d !== "col") return null;
  const a = deserialize(s.a, seen);
  const b = deserialize(s.b, seen);
  if (!a || !b) return a ?? b;
  const r = typeof s.r === "number" && Number.isFinite(s.r) ? s.r : 0.5;
  return { dir: s.d, ratio: Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, r)), a, b };
}

let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}

function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (wsKey === undefined) return;
  for (const p of allPanels()) remember(p);
  // A workspace that has settled lets go of the panels nothing came back to.
  if (Date.now() - switchedAt > SETTLE_MS) dropDormant();
  const tree = serialize(root);
  const sig = `${wsKey}\u0000${JSON.stringify(tree)}`;
  if (sig === savedSig) return;
  savedSig = sig;
  const all = { ...(getUiState().panelLayout?.byWs ?? {}) };
  if (tree) all[wsKey] = tree;
  else delete all[wsKey];
  // Keep the map from growing forever: a hundred workspaces is plenty.
  const keys = Object.keys(all);
  if (keys.length > 100) for (const k of keys.slice(0, keys.length - 100)) delete all[k];
  saveUiState({ panelLayout: { v: 2, byWs: all } });
}

/// Drop the panels no tab has come back to.
function dropDormant() {
  for (const p of allPanels()) if (!p.refs.length && p !== focused) dropPanel(p);
}

/// Put `key`'s remembered tree up, every panel dormant until a tab of its
/// own comes back to it.
function loadWorkspace(key) {
  for (const p of allPanels()) p.frame?.el.remove();
  root = deserialize(getUiState().panelLayout?.byWs?.[key]);
  focused = null;
  wsKey = key;
  switchedAt = Date.now();
}

/// A workspace switch: the outgoing tree is saved as it is, before its
/// engines take their tabs away, and the incoming one's goes up. Runs ahead
/// of the engines' own anchor listeners (initPanels is called first).
function followWorkspace(anchor) {
  const key = anchor?.path ?? "";
  if (key === wsKey) return;
  if (wsKey !== undefined) flush();
  stale = new Set(Object.entries(owners).flatMap(([o, d]) => d.order.map((id) => refOf(o, id))));
  fresh = new Set();
  loadWorkspace(key);
  sync();
}

// --- The owners' side ---

/// What terminals.js and editor.js build instead of a TabStrip on the
/// desktop. `cb`: { onSelect(id), onClose(id), focus(), hostOf?(id), newTab?,
/// onRename?(id) — double-click / F2 on its tab, menu?(id) — rows of its own
/// atop the tab's right-click menu }.
/// render() takes the same list a TabStrip does, plus `key` (stable across
/// restarts) and, for shells, `agent` (the foreground command) / `kind`,
/// and `fromHost` for a shell the host's layout placed (applyHostTree puts
/// it; it takes no ⌘D meant for a shell the user is opening).
export function ownerStrip(owner, cb) {
  owners[owner].cb = cb;
  return {
    render(list, activeId) {
      const o = owners[owner];
      o.items = new Map(list.map((t) => [String(t.id), t]));
      o.order = list.map((t) => String(t.id));
      o.active = activeId == null ? null : String(activeId);
      fresh.add(owner);
      sync();
    },
    // A rename edits the tab where it is shown: in its panel's strip.
    beginRename(id, commit, opts) {
      const p = panelOf(refOf(owner, id));
      return p?.frame ? p.frame.strip.beginRename(refOf(owner, id), commit, opts) : false;
    },
  };
}

/// Re-read the engines' on/off flags — main.js calls this whenever it paints
/// one, since an engine switched off takes its tabs out of every panel.
export function enginesChanged() {
  if (enabled) sync();
}

// --- Telling a host layout (terminals.js) ---

let hostHooks = null;
/// terminals.js's ears for what the user does to shells here, while the
/// workspace follows a host layout: `moved(ref, to)` and `resized(hid,
/// ratio)`, `to` being `{panel, index}` (an existing panel, the index among
/// its shells) or `{beside, dir, panel}` (a new panel `panel` beside
/// `beside`). Panels are named by hid.
export function setPanelHost(hooks) {
  hostHooks = hooks;
}

// Where each new shell went, until terminals.js asks (takePlacement), in
// the same shape as `moved`'s `to`.
const placements = new Map();

/// Where `place` put the new shell `ref`: what terminals.js tells the host.
export function takePlacement(ref) {
  const p = placements.get(ref);
  placements.delete(ref);
  if (p) return p;
  const panel = panelOf(ref);
  return panel ? { panel: panel.hid, index: termIndex(panel, ref) } : null;
}

/// `ref`'s index among the shells of `p` (what the host's tab order counts).
const termIndex = (p, ref) => p.refs.filter(isTerm).indexOf(ref);

function tellMoved(ref, to) {
  if (isTerm(ref)) hostHooks?.moved?.(ref, to);
}

/// The host's tree for the workspace in front, as hostLayout.js docView
/// gives it: `{panel: {id, keys}}` (keys are pane keys) or `{split: {dir,
/// ratio, a, b}}`; null for none. The panels take its shape and its shells'
/// places; a panel it names is the same panel here (its files, its editor
/// group stay). A panel it doesn't name keeps whatever else it holds (files,
/// a shell not on the host yet) and goes beside the panel it followed.
/// `exact`: whether every container is the host's, so a divider can be
/// named to it.
export function applyHostTree(tree, { exact = true } = {}) {
  if (!enabled) return;
  hostExact = exact;
  const old = allPanels();
  const byHid = new Map(old.map((p) => [p.hid, p]));
  const termRef = new Map();
  for (const [id, it] of owners.term.items) if (it.key) termRef.set(it.key, refOf("term", id));
  const hosted = new Set();
  const walkKeys = (n) => {
    if (!n) return;
    if (n.split) {
      walkKeys(n.split.a);
      walkKeys(n.split.b);
    } else for (const k of n.panel.keys) if (termRef.has(k)) hosted.add(termRef.get(k));
  };
  walkKeys(tree);
  const used = new Set();
  const build = (n) => {
    if (n.split) {
      const a = build(n.split.a);
      const b = build(n.split.b);
      // `host`: a divider the host has, which a drag may name to it.
      return { dir: n.split.dir, ratio: n.split.ratio, a, b, host: true };
    }
    const p = byHid.get(n.panel.id) ?? newPanel(n.panel.id);
    used.add(p);
    const shells = n.panel.keys.map((k) => termRef.get(k)).filter(Boolean);
    const was = p.refs;
    const rest = was.filter((r) => !hosted.has(r));
    // Its files (and shells the host doesn't have yet) stay where they sat.
    const refs = [...shells];
    for (const r of rest) refs.splice(Math.min(was.indexOf(r), refs.length), 0, r);
    p.refs = refs;
    return p;
  };
  let next = tree ? build(tree) : null;
  // Panels the host doesn't name keep what it doesn't place, beside the
  // panel they sat beside, on the same side, in the same direction and
  // share: a file moved into a panel below a shell stays below it.
  const was = root;
  old.forEach((p, i) => {
    if (used.has(p)) return;
    p.refs = p.refs.filter((r) => !hosted.has(r));
    if (!p.refs.length) {
      p.frame?.el.remove();
      p.frame = null;
      return;
    }
    const up = parentOf(was, p);
    const sib = up && allPanels(up.side === "a" ? up.node.b : up.node.a).find((q) => used.has(q));
    const near = sib ?? [...old.slice(0, i)].reverse().find((q) => used.has(q)) ?? old.slice(i + 1).find((q) => used.has(q));
    const dir = up?.node.dir ?? "row";
    const ratio = up?.node.ratio ?? 0.5;
    used.add(p);
    if (!next) next = p;
    else if (near && sib && up.side === "a") next = replaceNode(next, near, { dir, ratio, a: p, b: near });
    else if (near) next = replaceNode(next, near, { dir, ratio, a: near, b: p });
    else next = { dir: "row", ratio: 0.5, a: next, b: p };
  });
  root = prune(next, (p) => p.refs.length > 0);
  for (const p of allPanels()) {
    if (!p.refs.includes(p.front)) p.front = p.refs[0] ?? null;
  }
  compact();
  render();
  persist();
}
let hostExact = true;

// --- Placing tabs ---

function place(ref, owner) {
  const key = keyOf(ref);
  const fromHost = !!itemOf(ref)?.fromHost;
  // A request a refused spawn (the shell cap) never consumed must not
  // capture some later, unrelated tab.
  if (pending && Date.now() - pending.at > 5000) pending = null;
  let p = null;
  if (pending && pending.owner === owner && !fromHost) {
    const req = pending;
    pending = null;
    if (req.beside && root && allPanels().includes(req.beside)) {
      p = newPanel();
      insertBeside(req.beside, req.dir, p);
      if (owner === "term") placements.set(ref, { beside: req.beside.hid, dir: req.dir, panel: p.hid });
    } else if (req.into && allPanels().includes(req.into)) {
      p = req.into;
    }
  }
  if (!p && key != null) p = allPanels().find((q) => q.keys.includes(key)) ?? null;
  if (!p) p = (focused && allPanels().includes(focused) ? focused : null) ?? shownPanels()[0] ?? allPanels()[0] ?? null;
  if (!p) {
    p = newPanel();
    root = p;
  }
  // Beside the tab in front, the way a browser opens one.
  const at = p.front ? p.refs.indexOf(p.front) + 1 : p.refs.length;
  p.refs.splice(at, 0, ref);
  // New tabs come forward in their panel — a shell has to be laid out
  // before xterm can measure it, and a file you just opened is the one you
  // want to see. A restored front wins back below.
  p.front = ref;
  if (key != null && p.restoreFront === key) p.restoredFront = ref;
  if (owner === "term" && !placements.has(ref)) placements.set(ref, { panel: p.hid, index: termIndex(p, ref) });
}

/// Reconcile the panels with what the owners hold. Cheap: a few small arrays.
function sync() {
  if (!enabled) return;
  const want = new Set();
  for (const [o, d] of Object.entries(owners)) {
    if (!engineOn(o)) continue;
    for (const id of d.order) want.add(refOf(o, id));
  }
  for (const p of allPanels()) {
    if (!p.refs.length) continue;
    // The front tab closing brings its neighbour forward, as a strip does.
    const at = p.refs.indexOf(p.front);
    const gone = p.refs.filter((r) => !want.has(r));
    if (!gone.length) continue;
    remember(p);
    p.refs = p.refs.filter((r) => want.has(r));
    if (at >= 0 && !p.refs.includes(p.front)) p.front = p.refs[Math.min(at, p.refs.length - 1)] ?? null;
    // Emptied: closed — unless only a switched-off engine took its tabs, in
    // which case it sleeps until they come back.
    if (!p.refs.length && !gone.every((r) => !engineOn(parse(r)[0]))) dropPanel(p);
  }
  const placed = new Set(allPanels().flatMap((p) => p.refs));
  for (const r of stale) if (!want.has(r)) stale.delete(r);
  for (const r of placements.keys()) if (!want.has(r)) placements.delete(r);
  for (const [o, d] of Object.entries(owners)) {
    if (!engineOn(o)) continue;
    for (const id of d.order) {
      const r = refOf(o, id);
      if (placed.has(r) || (stale.has(r) && !fresh.has(o))) continue;
      stale.delete(r);
      place(r, o);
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
  for (const p of allPanels()) {
    if (p.restoredFront && p.refs.includes(p.restoredFront)) p.front = p.restoredFront;
    delete p.restoredFront;
  }
  compact();
  render();
  persist();
}

/// Fix up fronts and focus; an engine that is on but holds nothing yet (the
/// first shell is still spawning; the editor with no file) keeps a panel on
/// screen rather than flashing the start screen.
function compact() {
  if (!shownPanels().length && !root && (engineOn("term") || engineOn("editor"))) root = newPanel();
  for (const p of allPanels()) if (!p.refs.includes(p.front)) p.front = p.refs[0] ?? null;
  const shown = shownPanels();
  if (!shown.includes(focused)) focused = shown[0] ?? allPanels()[0] ?? null;
}

// --- Moving tabs ---

/// Can `ref` leave its panel for another? Not when it is all that panel
/// holds — moving it would only relocate the panel.
function movable(ref) {
  const p = panelOf(ref);
  return !!p && p.refs.length > 1;
}

export function canMoveToNewPanel(ref) {
  return movable(ref);
}

/// Move a tab to `to`: a panel, or `{ beside: panel, dir }` for a new panel
/// there. `at`: where in the destination's tab row (the end if none).
export function moveTab(ref, to, at = null) {
  const from = panelOf(ref);
  if (!from) return false;
  let dest;
  let hostTo;
  if (to && !isPanel(to) && to.beside) {
    // Beside its own panel needs another tab left behind to keep it.
    if (to.beside === from && !movable(ref)) return false;
    if (!allPanels().includes(to.beside)) return false;
    dest = newPanel();
    insertBeside(to.beside, to.dir, dest);
    hostTo = { beside: to.beside.hid, dir: to.dir, panel: dest.hid };
  } else {
    dest = to;
    if (!dest || !allPanels().includes(dest)) return false;
  }
  const was = from.refs.indexOf(ref);
  from.refs = from.refs.filter((r) => r !== ref);
  if (from.front === ref) from.front = from.refs[Math.min(was, from.refs.length - 1)] ?? null;
  dest.refs.splice(at == null ? dest.refs.length : Math.min(at, dest.refs.length), 0, ref);
  dest.front = ref;
  hostTo ??= { panel: dest.hid, index: termIndex(dest, ref) };
  if (!from.refs.length) dropPanel(from);
  remember(dest);
  focused = dest;
  dropDormantAfterUserChange();
  compact();
  render();
  persist();
  bringOwnerTo(ref, true);
  tellMoved(ref, hostTo);
  return true;
}

/// A user's rearrangement settles the workspace: dormant panels go now.
function dropDormantAfterUserChange() {
  switchedAt = 0;
  dropDormant();
}

/// Close every tab in a panel; the panel goes with its last tab.
function closePanel(p) {
  // Files first and together — the editor asks about a dirty view tab once.
  for (const r of [...p.refs].sort((a, b) => isEditor(b) - isEditor(a))) {
    const [o, id] = parse(r);
    owners[o].cb?.onClose(id);
  }
}

// --- Selecting and focus ---

/// Make the owner's notion of "active" match the tab a panel shows, so the
/// keyboard, find and the editor's header act on what the user is looking at.
function bringOwnerTo(ref, focus) {
  const [o, id] = parse(ref);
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
  if (host) p = shownPanels().find((q) => q.front && hostOf(q.front) === host) ?? null;
  else if (t.closest?.(".ed-group")) {
    const id = +t.closest(".ed-group").dataset.panel;
    p = allPanels().find((q) => q.id === id) ?? null;
  } else {
    const f = t.closest?.(".panel");
    if (f) p = allPanels().find((q) => q.id === +f.dataset.pid) ?? null;
  }
  if (!p || p === focused) return;
  focused = p;
  if (narrow()) render();
  else paintFocus();
  if (p.front) bringOwnerTo(p.front, false);
}

const hostOf = (ref) => {
  const [o, id] = parse(ref);
  return o === "term" ? owners.term.cb?.hostOf?.(id) ?? null : null;
};

// --- Keyboard entry points (main.js) ---

/// ⌘T: a new shell in the focused panel.
export function newShellInFocused() {
  newShellWhere({ into: focused });
}

/// ⌘D / ⌘⇧D (and the terminal's right-click "New panel right / below"): a
/// new shell in a new panel to the right of (`dir` "row") or below ("col")
/// the focused one. With nothing open it is simply the first shell.
export function newShellBeside(dir = "row") {
  newShellWhere(focused?.refs.length ? { beside: focused, dir } : { into: focused });
}

/// ⌘⇧T: a new shell in a panel of its own, to the right of the focused one.
export function newShellInNewPanel() {
  newShellBeside("row");
  return true;
}

function newShellWhere(where) {
  pending = { owner: "term", ...where, at: Date.now() };
  if (!engineOn("term")) window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
  owners.term.cb?.newTab?.();
}

/// ⌘⇧W: close the focused panel's tab.
export function closeFocusedTab() {
  const r = focused?.front;
  if (!r) return false;
  const [o, id] = parse(r);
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

/// The next panel along, in layout order — ⌘⌥←/→ where no panel lies that
/// way, and the step a narrow iPad window takes through its panels.
export function cyclePanelFocus(dir) {
  const shown = shownPanels();
  if (shown.length < 2) return false;
  const i = Math.max(0, shown.indexOf(focused));
  const p = shown[(i + dir + shown.length) % shown.length];
  if (p.front) select(p, p.front);
  return true;
}

/// ⌘⌥←→↑↓: the panel beside the focused one that way, by where they sit on
/// screen (the one overlapping it most along the other axis). False when
/// there is none, so ←/→ can fall back to stepping along.
export function focusPanelToward(direction) {
  if (narrow()) return direction === "left" || direction === "right" ? cyclePanelFocus(direction === "right" ? 1 : -1) : false;
  const from = focused?.frame?.el.getBoundingClientRect();
  if (!from) return false;
  const horiz = direction === "left" || direction === "right";
  let best = null;
  for (const p of shownPanels()) {
    if (p === focused || !p.frame) continue;
    const r = p.frame.el.getBoundingClientRect();
    const ahead = direction === "left" ? r.right <= from.left + 1 : direction === "right" ? r.left >= from.right - 1
      : direction === "up" ? r.bottom <= from.top + 1 : r.top >= from.bottom - 1;
    if (!ahead) continue;
    const overlap = horiz ? Math.min(r.bottom, from.bottom) - Math.max(r.top, from.top)
      : Math.min(r.right, from.right) - Math.max(r.left, from.left);
    if (overlap <= 0) continue;
    const dist = horiz ? Math.abs((r.left + r.right) / 2 - (from.left + from.right) / 2)
      : Math.abs((r.top + r.bottom) / 2 - (from.top + from.bottom) / 2);
    if (!best || dist < best.dist || (dist === best.dist && overlap > best.overlap)) best = { p, dist, overlap };
  }
  if (!best) return false;
  if (best.p.front) select(best.p, best.p.front);
  return true;
}

/// ⌘\: the focused tab to a new panel on the right, or, the panel's only
/// tab, along to the next panel.
export function moveFocusedTab() {
  const r = focused?.front;
  if (!r) return false;
  if (movable(r)) return moveTab(r, { beside: focused, dir: "row" });
  const shown = shownPanels();
  if (shown.length > 1) return moveTab(r, shown[(shown.indexOf(focused) + 1) % shown.length]);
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
  const [o, id] = parse(ref);
  const it = owners[o].items.get(id);
  if (!it) return { id: ref, title: "…" };
  const { title, icon, iconColor } = tabLook(o, it);
  if (o === "term") return { ...it, id: ref, title, icon, iconColor, closable: true };
  return { ...it, id: ref, icon, closable: true };
}

/// `p`'s frame, made on first use.
function frameOf(p) {
  if (p.frame) return p.frame;
  const f = el("section", "panel");
  f.dataset.pid = p.id;
  const head = el("div", "pane-header panel-header");
  const num = el("span", "panel-num", "1");
  num.setAttribute("aria-hidden", "true");
  // In a narrow iPad window the number is the way to the next panel.
  num.addEventListener("click", () => {
    if (narrow()) cyclePanelFocus(1);
  });
  const btn = (cls, svg, title, run) => {
    const b = el("button", `pane-btn ${cls}`);
    b.innerHTML = svg;
    b.title = title;
    b.setAttribute("aria-label", title.replace(/\s+\(.*\)$/, ""));
    b.addEventListener("click", run);
    return b;
  };
  const add = btn("panel-new", ICON.plus, "New terminal (⌘T)", () => newShellWhere({ into: p }));
  // Its menu (right-click): ⌘T's three — a shell, an agent, a file.
  add.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    showMenu(ev.clientX, ev.clientY, [
      { label: "New terminal  ⌘T", run: () => newShellWhere({ into: p }) },
      { label: "New agent — claude  ⌥⌘T", run: () => {
        focused = p;
        import("./agentTab.js").then((m) => m.newAgentTab());
      } },
      { label: "Open a file…  ⌘O", run: () => window.dispatchEvent(new CustomEvent("quick-open")) },
    ]);
  });
  const shut = btn("panel-close", ICON.close, "Close the panel and its tabs", () => closePanel(p));
  head.append(num, add, shut);
  const body = el("div", "panel-body");
  f.append(head, body);
  gridEl.appendChild(f);
  const strip = new TabStrip(null, {
    mount: { parent: head, before: add },
    onSelect: (ref) => select(p, ref),
    onClose: (ref) => {
      const [o, id] = parse(ref);
      owners[o].cb?.onClose(id);
    },
    onMenu: (ref, ev) => tabMenu(ref, ev),
    // Double-click / F2: the owner's, if it renames (the terminal does).
    onRename: (ref) => {
      const [o, id] = parse(ref);
      owners[o].cb?.onRename?.(id);
    },
  });
  // A click on a frame's empty header still focuses the panel.
  head.addEventListener("mousedown", (e) => {
    if (e.target.closest("button, .pane-tab")) return;
    if (p.front) select(p, p.front);
  });
  resizeObserver?.observe(body);
  p.frame = { el: f, head, body, num, add, shut, strip };
  return p.frame;
}

function tabMenu(ref, ev) {
  const p = panelOf(ref);
  if (!p) return;
  // The owner's own rows first (the terminal's rename), then the moves.
  const [o, id] = parse(ref);
  const entries = [...(owners[o].cb?.menu?.(id) ?? [])];
  if (entries.length) entries.push("-");
  entries.push(
    { label: "Move to new panel right", disabled: !movable(ref), run: () => moveTab(ref, { beside: p, dir: "row" }) },
    { label: "Move to new panel below", disabled: !movable(ref), run: () => moveTab(ref, { beside: p, dir: "col" }) },
  );
  shownPanels().forEach((q, i) => {
    if (q === p) return;
    entries.push({ label: `Move to panel ${i + 1}`, run: () => moveTab(ref, q) });
  });
  entries.push("-");
  entries.push({ label: "Close the tab", run: () => owners[o].cb?.onClose(id) });
  showMenu(ev.clientX, ev.clientY, entries);
}

/// Each shown panel's box, and a gutter for each container, in px from the
/// grid's corner: the tree with its dormant panels left out. A narrow iPad
/// window gives the focused panel the whole grid.
function layoutBoxes(box) {
  const rects = new Map();
  const gutters = [];
  const list = shownPanels();
  const shown = prune(root, (p) => list.includes(p));
  if (narrow()) {
    const one = list.includes(focused) ? focused : list[0];
    if (one) rects.set(one, box);
    return { rects, gutters };
  }
  const walk = (n, b) => {
    if (!n) return;
    if (isPanel(n)) {
      rects.set(n, b);
      return;
    }
    const row = n.dir === "row";
    const size = (row ? b.w : b.h) - GAP;
    const first = Math.max(0, Math.round(size * n.ratio));
    const a = row ? { x: b.x, y: b.y, w: first, h: b.h } : { x: b.x, y: b.y, w: b.w, h: first };
    const rest = row ? { x: b.x + first + GAP, y: b.y, w: Math.max(0, b.w - first - GAP), h: b.h }
      : { x: b.x, y: b.y + first + GAP, w: b.w, h: Math.max(0, b.h - first - GAP) };
    gutters.push({ node: n, region: b, row, at: row ? { x: b.x + first, y: b.y, w: GAP, h: b.h } : { x: b.x, y: b.y + first, w: b.w, h: GAP } });
    walk(n.a, a);
    walk(n.b, rest);
  };
  walk(shown, box);
  return { rects, gutters };
}

let gutterEls = [];

function render() {
  if (!enabled) return;
  const shown = shownPanels();
  const n = narrow() ? Math.min(1, shown.length) : shown.length;
  const was = panesEl.dataset.count;
  panesEl.dataset.count = String(n);
  // The start screen (startScreen.js) is the one thing on screen at zero.
  if (was !== String(n) && (was === "0" || n === 0))
    window.dispatchEvent(new CustomEvent("panes-empty", { detail: n === 0 }));
  const grid = gridEl.getBoundingClientRect();
  const { rects, gutters } = layoutBoxes({ x: 0, y: 0, w: grid.width, h: grid.height });
  // One tab in the whole window: index.html can drop its header row
  // (Settings ▸ Appearance ▸ Layout, "Hide tabs with one tab open").
  document.body.classList.toggle("solo-tab", n === 1 && shown.length === 1 && shown[0].refs.length === 1);
  for (const p of allPanels()) {
    const r = rects.get(p);
    if (!r) {
      if (p.frame) p.frame.el.hidden = true;
      continue;
    }
    const fr = frameOf(p);
    const i = shown.indexOf(p);
    fr.el.hidden = false;
    fr.el.dataset.i = String(i);
    fr.el.setAttribute("aria-label", `Panel ${i + 1}`);
    Object.assign(fr.el.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    fr.el.classList.toggle("focus", p === focused);
    // In a narrow window the number says which of how many is up.
    fr.num.textContent = narrow() && shown.length > 1 ? `${i + 1}/${shown.length}` : String(i + 1);
    fr.num.hidden = shown.length < 2;
    fr.num.title = narrow() && shown.length > 1 ? "Next panel (⌘⌥→)" : "";
    fr.strip.render(p.refs.map(tabView), p.front);
    fr.shut.hidden = shown.length < 2;
  }
  // The frames in layout order in the DOM too, so ⇥ and a screen reader go
  // through them as they sit on screen. Only moved when out of order: a
  // move would take the keyboard out of a tab row.
  const frames = allPanels().filter((p) => p.frame).map((p) => p.frame.el);
  const inDom = [...gridEl.children].filter((c) => c.classList.contains("panel"));
  if (frames.some((f, i) => inDom[i] !== f)) {
    for (const f of frames.reverse()) gridEl.insertBefore(f, gridEl.firstChild);
  }
  // A fixed pool of gutters, reconfigured in place: the one being dragged
  // must survive the render its own drag triggers, or it would lose its
  // pointer capture mid-drag.
  while (gutterEls.length < gutters.length) gutterEls.push(makeGutter());
  gutterEls.forEach((g, i) => {
    const s = gutters[i];
    g.hidden = !s;
    g.gutter = s ?? null;
    if (!s) return;
    g.className = `panel-gutter ${s.row ? "v" : "h"}${g.classList.contains("dragging") ? " dragging" : ""}`;
    Object.assign(g.style, { left: `${s.at.x}px`, top: `${s.at.y}px`, width: `${s.at.w}px`, height: `${s.at.h}px` });
    // A row's divider stands upright between its panels.
    g.setAttribute("aria-orientation", s.row ? "vertical" : "horizontal");
    g.setAttribute("aria-valuenow", String(separatorValue(s.node.ratio)));
  });
  placeEngines();
}

function paintFocus() {
  const shown = shownPanels();
  for (const p of allPanels()) p.frame?.el.classList.toggle("focus", p === focused && shown.includes(p));
  placeEngines();
}

/// Re-place the engines' content — terminals.js calls it when its chrome
/// comes or goes, which changes the active shell's box.
export const relayoutPanels = () => enabled && placeEngines();

// --- Lining the outer panels up with the window's chrome ---
// The panel layout is the reference: each panel a well --sb-gap in from the
// window (and the open sidebar), a shell's text 10px inside it. A lone panel
// keeps the left gap past the open sidebar (its edge on the crumb capsule's,
// index.html --main-x) but runs flush to the window on its other sides —
// its left too with the sidebar closed — so its content keeps the panels'
// spacing itself there: --sb-gap more on each flush side. And where a panel
// meets the window's own edge, its first line lines up with the window's
// controls, which share one row with the sidebar's header icons:
//   - top (the top bar hidden): the first line is centred on that row,
//     --sb-row down (the traffic lights' centre, y = 26 on macOS);
//   - left (the sidebar closed): the text starts where the controls do,
//     --chrome-x in (the traffic lights' left edge, --wc-pad; the toggle
//     well's in a browser; GNOME's left controls');
//   - right: mirrored, --chrome-x in from the window's right edge — where
//     the top bar's last button ends on macOS.
// The text never comes nearer a panel's edge than --panel-inset — on a lone
// panel's left (flush to the window), never nearer the window than --sb-gap
// plus half --panel-inset either (GNOME's 8px --chrome-x becomes 12px), where
// it sat while that panel kept the gap outside it. With both bars hidden the
// toggle group fades; the window's controls stay (windowControlsKeep, the
// default), so the corner panels' tab rows clear them — the top-left's starts
// where the closed toggle would, the top-right's ends before GNOME's right
// controls. Where one tab hides the row (Hide tabs with one tab open) it
// stays hidden — the controls don't override the setting — and the content
// starts below them, where it would under the row (topbar.js cornerClear).
// Switched off, the controls go with the bar and nothing in the corner
// needs clearing.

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
    inset: parseFloat(s.paddingBottom), clearL: parseFloat(s.marginLeft) || 0, clearR: parseFloat(s.marginRight) || 0 };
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
  const near = (a, c) => Math.abs(a - c) < 1;
  const outer = { l: near(f.left, base.left), r: near(f.right, base.right), t: near(f.top, base.top), b: near(f.bottom, base.bottom) };
  // How far the pane area's outer edges sit in from the window (or the
  // sidebar): a lone panel's are flush (bar the left past the open sidebar,
  // which is never at the window), several panels' --sb-gap in.
  const off = state.lone ? 0 : m.gap;
  // A flush side keeps the panels' well spacing.
  const ref = state.lone ? m.gap : 0;
  const toWindowL = outer.l && !state.sidebar;
  const toWindowT = outer.t && !state.bar;
  // Where the text starts, from the frame's edge, on a side at the window.
  const atX = Math.max(m.inset, m.x - off);
  const atL = state.lone ? Math.max(m.gap + m.inset / 2, m.inset, m.x) : atX;
  const row = m.row - off; // the chrome row's centre, from the frame's top
  // Window controls kept in the corner: the tab row goes beside them; with
  // the row hidden (one tab), the content goes below them.
  const corner = cornerClear({ top: toWindowT, left: toWindowL, right: outer.r, clearL: m.clearL, clearR: m.clearR,
    x: m.x, off, atL: toWindowL ? atL : null, atR: outer.r ? atX : null });
  const b = fr.body.getBoundingClientRect();
  const body = { l: b.left - f.left, t: b.top - f.top, r: f.right - b.right, b: f.bottom - b.bottom };
  const headHidden = fr.head.offsetHeight === 0;

  const term = { l: 10, t: 0, r: 10, b: 8 };
  const ed = { l: 0, t: 0, r: 0, b: 0 };
  const edPad = { l: null, r: null, t: null };
  const head = { l: null, r: null, row: null };
  if (outer.l) {
    if (toWindowL) {
      term.l = atL - body.l;
      edPad.l = atL - body.l;
      head.l = corner.l;
    }
  }
  if (outer.r) {
    // The scrollbar's strip, which no text enters, may run into the margin.
    term.r = Math.max(0, atX - stackData("scrollW") - body.r);
    ed.r = ref;
    edPad.r = atX - body.r - ref;
    head.r = corner.r;
  }
  if (outer.b) {
    term.b += ref;
    ed.b = ref;
  }
  if (toWindowT) {
    head.row = row;
    // With no tab row the body is the panel's top: its first line goes on
    // the chrome row's centre — or, with controls kept in its corner, where
    // it would start under the row (the row's 1.625rem centred on the
    // chrome row, and the body's 0.5rem below it, index.html), clear of them.
    if (headHidden && corner.below) {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const top = Math.max(0, row + rem * (0.8125 + 0.5) - body.t);
      term.t = top;
      edPad.t = top;
    } else if (headHidden) {
      const ch = stackData("cellH");
      if (ch) term.t = Math.max(-body.t, row - ch / 2 - body.t);
      const half = editorLineHalf();
      if (half) edPad.t = Math.max(0, row - half - body.t);
    }
  }
  // The terminal pane's own chrome (the find bar, the hint) spans the
  // shell's host and its 10px margins.
  const pane = { l: term.l - 10, t: term.t, r: term.r - 10, b: term.b - 8 };
  return { b, term, ed, edPad, head, pane };
}

/// The panels on screen right now.
const onScreen = () => shownPanels().filter((p) => p.frame && !p.frame.el.hidden);

/// Lay the engines' content over the panel bodies: each shown shell's host,
/// and the editor pane over the panel whose front tab is a file.
function placeEngines() {
  const base = panesEl.getBoundingClientRect();
  const desktop = !document.documentElement.classList.contains("mobile");
  const body = document.body;
  const m = desktop ? chromeMetrics() : null;
  const visible = onScreen();
  const state = {
    lone: visible.length === 1,
    sidebar: body.dataset.files === "on",
    bar: body.dataset.topbar !== "auto" || body.hasAttribute("data-tb-show"),
  };
  const layouts = new Map();
  for (const p of visible) {
    const fr = p.frame;
    const L = desktop ? edgeLayout(fr, base, m, state) : { b: fr.body.getBoundingClientRect(), term: { l: 10, t: 0, r: 10, b: 8 },
      ed: { l: 0, t: 0, r: 0, b: 0 }, edPad: {}, head: {}, pane: { l: 0, t: 0, r: 0, b: 0 } };
    layouts.set(p, L);
    const v = (n) => (n == null ? "" : `${n}px`);
    fr.el.style.setProperty("--ph-l", v(L.head.l));
    fr.el.style.setProperty("--ph-r", v(L.head.r));
    fr.el.style.setProperty("--ph-row", v(L.head.row));
    fr.el.toggleAttribute("data-edge-t", L.head.row != null);
  }
  for (const p of allPanels())
    if (p.frame && !visible.includes(p)) {
      p.frame.el.removeAttribute("data-edge-t");
    }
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
  const dim = visible.length > 1;
  // The terminal's pane-level chrome — the ⌘F bar, the integration hint —
  // rides over whichever panel shows the active shell (index.html reads
  // these variables).
  const tp = document.getElementById("terminal-pane");
  const t = owners.term;
  const activeRef = t.active != null && engineOn("term") ? refOf("term", t.active) : null;
  const ap = activeRef ? visible.find((p) => p.front === activeRef) ?? null : null;
  if (ap) {
    const r = rectOf(ap, "pane");
    tp.style.setProperty("--term-l", r.left);
    tp.style.setProperty("--term-t", r.top);
    tp.style.setProperty("--term-w", r.width);
    tp.style.setProperty("--term-h", r.height);
  }
  tp.dataset.front = ap ? "on" : "off";
  for (const p of visible) {
    const host = p.front ? hostOf(p.front) : null;
    if (!host) continue;
    shown.add(host);
    Object.assign(host.style, rectOf(p, "term"));
    host.classList.add("shown");
    host.classList.toggle("dim", dim && p !== focused);
  }
  for (const host of document.querySelectorAll("#terminal-stack > .term-tab.shown"))
    if (!shown.has(host)) host.classList.remove("shown", "dim");
  // Every panel holding files gets an editor group over its body; the
  // editor shows the ones whose front tab is a file.
  owners.editor.cb?.place?.(visible.filter((p) => p.refs.some(isEditor)).map((p) => ({
    panelId: p.id,
    rect: rectOf(p, "ed"),
    pad: layouts.get(p).edPad,
    front: p.front && isEditor(p.front) ? parse(p.front)[1] : null,
    dim: dim && p !== focused,
  })));
}

// --- Dragging tabs ---
// Pointer-driven rather than HTML5 drag and drop: dnd.js owns the latter for
// tree rows and Finder files, and a tab must never land in a shell as text.
// Targets, checked in order: a tab row (insert there — a reorder in the
// same panel), a panel's right or bottom edge (a new panel there, where it
// will appear), another panel's body (move into it).

let dropEl = null;
let drag = null; // { ref, x, y, active, target }
const EDGE = 0.28; // how much of a panel's width / height is its edge zone

function onTabPointerDown(e) {
  if (e.button !== 0) return;
  const row = e.target.closest?.(".panel .pane-tab");
  if (!row || e.target.closest("button, input")) return;
  drag = { ref: row.dataset.tab, x: e.clientX, y: e.clientY, active: false, target: null, row };
  window.addEventListener("pointermove", onDragMove);
  window.addEventListener("pointerup", onDragEnd, { once: true });
}

function dropTarget(x, y) {
  const under = document.elementFromPoint(x, y);
  const strip = under?.closest?.(".panel .pane-tabs");
  if (strip) {
    const p = allPanels().find((q) => q.id === +strip.closest(".panel").dataset.pid);
    if (!p) return null;
    const rows = [...strip.querySelectorAll(".pane-tab")];
    let at = rows.findIndex((r) => {
      const b = r.getBoundingClientRect();
      return x < b.left + b.width / 2;
    });
    if (at < 0) at = rows.length;
    const b = strip.getBoundingClientRect();
    const edge = at < rows.length ? rows[at].getBoundingClientRect().left - 2 : (rows.at(-1)?.getBoundingClientRect().right ?? b.left) + 1;
    return { kind: "strip", panel: p, at, show: { left: edge - 1, top: b.top + 2, width: 3, height: b.height - 4 }, bar: true };
  }
  const from = panelOf(drag.ref);
  const shown = onScreen();
  for (const [i, p] of shown.entries()) {
    const r = p.frame.el.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    // The right or bottom edge: a new panel there (its own panel's too, when
    // a tab stays behind to keep it).
    const canSplit = p !== from || movable(drag.ref);
    if (canSplit && x > r.right - r.width * EDGE) {
      return { kind: "beside", panel: p, dir: "row", label: `New panel right of panel ${i + 1}`,
        show: { left: r.left + r.width / 2, top: r.top, width: r.width / 2, height: r.height } };
    }
    if (canSplit && y > r.bottom - r.height * EDGE) {
      return { kind: "beside", panel: p, dir: "col", label: `New panel below panel ${i + 1}`,
        show: { left: r.left, top: r.top + r.height / 2, width: r.width, height: r.height / 2 } };
    }
    if (p === from) return null;
    return { kind: "move", panel: p, show: { left: r.left, top: r.top, width: r.width, height: r.height },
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
  if (t.kind === "beside") return void moveTab(d.ref, { beside: t.panel, dir: t.dir });
  if (t.kind === "move") return void moveTab(d.ref, t.panel);
  // A tab row: reorder in place, or move there at that position.
  const from = panelOf(d.ref);
  if (!from) return;
  if (t.panel === from) {
    const cur = from.refs.indexOf(d.ref);
    let at = t.at;
    if (cur < at) at--;
    if (at === cur) return;
    from.refs.splice(cur, 1);
    from.refs.splice(at, 0, d.ref);
    render();
    persist();
    tellMoved(d.ref, { panel: from.hid, index: termIndex(from, d.ref) });
    return;
  }
  moveTab(d.ref, t.panel, t.at);
}

// --- Gutters ---

function makeGutter() {
  const g = el("div", "panel-gutter");
  g.hidden = true;
  g.title = "Drag to resize · double-click to even out";
  // The keyboard's way to the same (separatorKeys.js): ⇥ to it, then the
  // arrows, Home / End, or ↵ to even out.
  g.tabIndex = 0;
  g.setAttribute("role", "separator");
  g.setAttribute("aria-label", "Resize panels");
  g.setAttribute("aria-valuemin", "0");
  g.setAttribute("aria-valuemax", "100");
  g.addEventListener("keydown", (e) => gutterKey(e, g));
  g.addEventListener("pointerdown", (e) => startGutterDrag(e, g));
  g.addEventListener("dblclick", () => {
    if (!g.gutter) return;
    g.gutter.node.ratio = 0.5;
    render();
    persist();
    tellResized(g.gutter.node);
  });
  gridEl.appendChild(g);
  return g;
}

/// A divider's new share, to the host: named by the panel just after it —
/// one of the host's own dividers only (a panel of this device's files
/// sits beside the host's tree on a divider of its own).
function tellResized(node) {
  const after = firstPanel(node.b);
  if (hostExact && node.host && after) hostHooks?.resized?.(after.hid, node.ratio);
}

/// The smallest share a divider leaves either side of `region`: MIN_PANEL
/// of its room, never past the middle.
function gutterFloor(region, row) {
  const size = (row ? region.w : region.h) - GAP;
  return size > 0 ? Math.min(0.5, Math.max(MIN_RATIO, MIN_PANEL / size)) : 0.5;
}

/// A focused divider's keys (separatorKeys.js): move it, re-lay the panels,
/// keep the new share like a drag's end does.
function gutterKey(e, g) {
  if (!g.gutter || e.metaKey || e.ctrlKey || e.altKey) return;
  const { node, region, row } = g.gutter;
  const next = separatorKey(e.key, node.ratio, { lo: gutterFloor(region, row), shift: e.shiftKey });
  if (next == null) return;
  e.preventDefault();
  e.stopPropagation();
  if (next === node.ratio) return;
  node.ratio = next;
  render();
  persist();
  tellResized(node);
}

/// Drag a divider: the pointer's place in the container's room *is* the
/// ratio, clamped so neither side drops below MIN_PANEL.
function startGutterDrag(e, g) {
  if (e.button !== 0 || !g.gutter) return;
  e.preventDefault();
  const { node, region, row } = g.gutter; // frozen at pointerdown; ancestors don't move mid-drag
  const size = (row ? region.w : region.h) - GAP;
  if (size <= 0) return;
  const lo = gutterFloor(region, row);
  const box = gridEl.getBoundingClientRect();
  g.setPointerCapture(e.pointerId);
  g.classList.add("dragging");
  document.body.classList.add(row ? "pane-resize-x" : "pane-resize-y");
  const move = (ev) => {
    const pos = row ? ev.clientX - box.left - region.x : ev.clientY - box.top - region.y;
    node.ratio = Math.min(1 - lo, Math.max(lo, (pos - GAP / 2) / size));
    render();
  };
  const up = (ev) => {
    g.classList.remove("dragging");
    document.body.classList.remove("pane-resize-x", "pane-resize-y");
    g.removeEventListener("pointermove", move);
    g.removeEventListener("pointerup", up);
    g.releasePointerCapture(ev.pointerId);
    persist();
    tellResized(node);
  };
  g.addEventListener("pointermove", move);
  g.addEventListener("pointerup", up);
}

// --- Init ---

let resizeObserver = null;

/// Build the grid. Before the engines build their strips: ownerStrip()
/// needs nothing from here, but sync() needs the grid. Its anchor listener
/// goes on first, so a switch saves the outgoing tree before the engines
/// take its tabs away.
export function initPanels() {
  enabled = true;
  document.body.classList.add("panels");
  panesEl = document.getElementById("panes");
  gridEl = el("div", "panel-grid");
  panesEl.prepend(gridEl);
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
  // The grid changes size with the window and the sidebar, the panel bodies
  // with the gutters; the frames and the engines' content follow in pixels.
  let raf = 0;
  const relayout = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      render();
    });
  };
  resizeObserver = new ResizeObserver(() => placeEngines());
  new ResizeObserver(relayout).observe(gridEl);
  // Window controls kept in the corner or not (windowControlsKeep, topbar.js
  // paints body[data-wc-keep]) moves no box, so no observer above sees it:
  // the corner panels' tab rows clear the controls, or stop, at once.
  new MutationObserver(() => enabled && placeEngines()).observe(document.body, { attributes: true, attributeFilter: ["data-wc-keep"] });
  // A narrow iPad window shows one panel, a wide one all of them.
  if (isIpad) window.addEventListener("resize", relayout);
  onAnchorChange(followWorkspace);
  window.addEventListener("pagehide", flush);
}

/// For tests and the e2e harness: the arrangement as plain data — the shown
/// panels in layout order, and the tree.
export function panelsSnapshot() {
  const shape = (n) => (!n ? null : isPanel(n) ? { panel: n.id } : { dir: n.dir, ratio: n.ratio, a: shape(n.a), b: shape(n.b) });
  return {
    panels: shownPanels().map((p) => ({ id: p.id, hid: p.hid, refs: [...p.refs], front: p.front, focused: p === focused })),
    tree: shape(prune(root, (p) => p.refs.length > 0)),
  };
}
