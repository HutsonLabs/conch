// The phone layout's navigation, pure (docs/mobile.md "iPhone"): two tabs,
// a push stack in each, the "where you were" accessory, and the edge-swipe
// that pops. No DOM here — mobileUi.js renders whatever `current()` names and
// feeds gestures through `swipeDecision`.
//
// A route is a plain object: `{ view, ...params }`. The views mobileUi.js
// knows are "servers" (the Servers tab's root), "server" (one server's page,
// `key`), "project" (`id`, `pane`), "deviceKey" and "search" (the Search
// tab's root). Routes are compared by `routeKey`, so params that only
// describe state inside a view (a project's pane) don't make it a new place.
//
// State is immutable: every transition returns a new object, which is what
// lets the tests replay a session step by step.

export const TABS = ["servers", "search"];

const ROOTS = { servers: { view: "servers" }, search: { view: "search" } };

/// Where a fresh launch starts. `last` is the place the accessory offers to
/// return to (persisted by the caller, see `restoreNav`).
export function initialNav(last = null) {
  return {
    tab: "servers",
    stacks: { servers: [ROOTS.servers], search: [ROOTS.search] },
    last,
  };
}

/// The identity of a route: same key, same place.
export function routeKey(r) {
  if (!r) return "";
  switch (r.view) {
    case "server":
      return `server:${r.key}`;
    case "project":
      return `project:${r.id}`;
    default:
      return r.view;
  }
}

export const stackOf = (s) => s.stacks[s.tab];
export const current = (s) => stackOf(s).at(-1);
export const canPop = (s) => stackOf(s).length > 1 || !!current(s)?.from;

function withStack(s, tab, stack) {
  return { ...s, stacks: { ...s.stacks, [tab]: stack } };
}

/// Remember a project as the place to come back to.
function remember(s, route) {
  return route?.view === "project" ? { ...s, last: { ...route } } : s;
}

/// Push `route` on the current tab. Pushing the place already on top
/// replaces it instead (a second tap on a row must not stack it twice).
export function push(s, route) {
  const stack = stackOf(s);
  const next =
    routeKey(stack.at(-1)) === routeKey(route) ? [...stack.slice(0, -1), route] : [...stack, route];
  return remember(withStack(s, s.tab, next), route);
}

/// Update the route on top in place (a project switching panes).
export function replaceTop(s, patch) {
  const stack = stackOf(s);
  const top = { ...stack.at(-1), ...patch };
  return remember(withStack(s, s.tab, [...stack.slice(0, -1), top]), top);
}

/// Back. A route pushed from the Search tab (`from: "search"`) goes back
/// there, so Back leads where you came from (docs/mobile.md "Return paths").
export function pop(s) {
  const stack = stackOf(s);
  const top = stack.at(-1);
  if (stack.length <= 1) return s;
  const next = withStack(s, s.tab, stack.slice(0, -1));
  return top?.from && top.from !== s.tab && TABS.includes(top.from) ? { ...next, tab: top.from } : next;
}

/// Press-and-hold Back: jump to `depth` (0 = the tab's root).
export function popTo(s, depth) {
  const stack = stackOf(s);
  if (depth < 0 || depth >= stack.length - 1) return s;
  return withStack(s, s.tab, stack.slice(0, depth + 1));
}

/// Switch tabs. Tapping the tab you're on pops it to its root, as iOS does.
export function switchTab(s, tab) {
  if (!TABS.includes(tab)) return s;
  if (tab === s.tab) return withStack(s, tab, stackOf(s).slice(0, 1));
  return { ...s, tab };
}

/// Open a place from the Search tab: it lands on the Servers stack, marked
/// so that Back returns to Search.
export function openFromSearch(s, route) {
  const onServers = { ...s, tab: "servers" };
  return push(onServers, { ...route, from: "search" });
}

/// Jump straight to `route` on the Servers tab, over its root and (for a
/// project) its server — what the accessory and a cold restore do.
export function goTo(s, route, serverKey = null) {
  const stack = [ROOTS.servers];
  if (serverKey && route.view === "project") stack.push({ view: "server", key: serverKey });
  stack.push(route);
  return remember(withStack({ ...s, tab: "servers" }, "servers", stack), route);
}

/// The accessory card: the last project, unless it is what's on screen.
export function accessory(s) {
  if (!s.last) return null;
  return routeKey(current(s)) === routeKey(s.last) ? null : s.last;
}

/// Forget places that no longer exist (a removed project, a forgotten
/// server): drop them from every stack and from `last`.
export function prune(s, alive) {
  const stacks = {};
  for (const tab of TABS) {
    const stack = s.stacks[tab];
    const cut = stack.findIndex((r, i) => i > 0 && !alive(r));
    stacks[tab] = cut < 0 ? stack : stack.slice(0, cut);
  }
  return { ...s, stacks, last: s.last && alive(s.last) ? s.last : null };
}

/// What to persist across launches: the accessory's place only. The stacks
/// are rebuilt from it — a phone app reopens where it was, and the place is
/// what matters, not every screen walked through on the way.
export const saveNav = (s) => (s.last ? { last: s.last } : {});
export function restoreNav(saved) {
  const last = saved?.last;
  return initialNav(last && last.view === "project" && last.id ? last : null);
}

// --- Edge swipe ------------------------------------------------------------

/// How close to the left edge a touch must start to be a back swipe (pt).
export const EDGE = 24;

/// Whether a touch that started at `startX` may become a back swipe.
export const edgeStart = (startX) => startX <= EDGE;

/// Decide a finished edge swipe: `dx`/`dy` the travel, `dt` ms, `width` the
/// screen. Pops past a third of the screen, or on a quick flick; never when
/// the gesture was mostly vertical (that's a scroll).
export function swipeDecision({ dx, dy = 0, dt = 1, width = 390 }) {
  if (dx <= 0 || Math.abs(dy) > dx) return false;
  if (dx > width / 3) return true;
  return dx > 40 && dx / Math.max(dt, 1) > 0.5;
}

// --- Terminal drag ---------------------------------------------------------

/// How far a finger moves before a touch on the terminal is a scroll (pt).
export const DRAG_SLOP = 8;

/// One step of a scrollback drag: `acc` the travel not yet spent (pt, up is
/// positive), `cell` a row's height. Whole rows to scroll (negative: back into
/// history, the finger moving down) and the remainder carried to the next move.
export function dragLines(acc, cell) {
  if (!(cell > 0)) return { lines: 0, rest: acc };
  const lines = Math.trunc(acc / cell) || 0; // no -0
  return { lines, rest: acc - lines * cell };
}

/// A lifted finger's speed (pt/ms, up positive) from its recent moves
/// `samples` ([{ t, y }], oldest first): only the last 100ms count, so a drag
/// that stopped before lifting doesn't fling.
export function releaseVelocity(samples, now) {
  const recent = samples.filter((s) => now - s.t <= 100);
  if (recent.length < 2) return 0;
  const a = recent[0];
  const b = recent[recent.length - 1];
  const dt = b.t - a.t;
  return dt > 0 ? (a.y - b.y) / dt : 0;
}

/// Slower than this when the finger lifts, the scroll just stops (pt/ms).
export const FLING_MIN = 0.3;

/// One frame of a fling: the travel (pt) over `dt` ms at speed `v`, slowing
/// the way an iOS scroll view does, and the speed after it (0: stopped).
export function flingStep(v, dt) {
  const next = v * Math.exp(-0.003 * dt);
  return { travel: ((v + next) / 2) * dt, v: Math.abs(next) < 0.03 ? 0 : next };
}
