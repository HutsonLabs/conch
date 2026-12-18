// The phone layout's navigation, pure (docs/mobile.md "iPhone"): tabs, a
// push stack in each, the "where you were" accessory, and the edge-swipe
// that pops. No DOM here — mobileUi.js renders whatever `current()` names and
// feeds gestures through `swipeDecision`.
//
// Two models live here while the iPhone redesign lands
// (design/plans/iphone-redesign.md §3 "Navigation"; no flag, Q32):
//
// - v1, what mobileUi.js runs today: `LEGACY_TABS` (Servers, Search) and the
//   views "servers", "server" (`key`), "project" (`id`, `pane`), "deviceKey",
//   "search". The accessory is the last project. `initialNav(last)` and
//   `restoreNav(saved)` build it.
// - v2, the redesign: `TABS` (Now, Projects, Settings and the Search tab).
//   Root views show the tab bar; pushed views ("project" `id`, `seg`, `path`;
//   "session" `id`, `ref`; "review" `target`, `file`) hide it (Q2). The
//   accessory is the last live session, on tab roots only (Q10).
//   `initialNav(last, { v: 2 })` and `restoreNav(saved, { v: 2 })` build it;
//   the state carries `v: 2` and every transition below follows it.
//
// N2 switches mobileUi.js to v2 and deletes v1 (LEGACY_TABS, the `v` option,
// the v1 branches).
//
// A route is a plain object: `{ view, ...params }`. Routes are compared by
// `routeKey`, so params that only describe state inside a view (a project's
// pane or segment, a file path) don't make it a new place.
//
// State is immutable: every transition returns a new object, which is what
// lets the tests replay a session step by step.

/// The redesign's tabs, in the bar's order; Search is the separate circle.
export const TABS = ["now", "projects", "settings", "search"];

/// v1's tabs (mobileUi.js today). Goes with v1 in N2.
export const LEGACY_TABS = ["servers", "search"];

/// v2 views that keep the tab bar: the tab roots and Settings' own pages.
export const ROOT_VIEWS = [
  "now", "projects", "settings", "settingsAppearance", "settingsKeyboard", "settingsServer", "deviceKey",
  "search",
];

/// v2 views pushed over a tab: they hide the tab bar and the accessory (Q2).
export const PUSHED_VIEWS = ["project", "session", "review"];

const SEGS = ["sessions", "files", "changes"];

const isV2 = (s) => s?.v === 2;
const tabsOf = (s) => (isV2(s) ? TABS : LEGACY_TABS);
const rootsOf = (tabs) => Object.fromEntries(tabs.map((t) => [t, [{ view: t }]]));

/// Where a fresh launch starts. `last` is the place the accessory offers to
/// return to (persisted by the caller, see `restoreNav`). `{ v: 2 }`: the
/// redesign's model, starting on Now.
export function initialNav(last = null, { v = 1 } = {}) {
  if (v === 2) return { v: 2, tab: "now", stacks: rootsOf(TABS), last };
  return { tab: "servers", stacks: rootsOf(LEGACY_TABS), last };
}

/// The identity of a route: same key, same place.
export function routeKey(r) {
  if (!r) return "";
  switch (r.view) {
    case "server":
    case "settingsServer":
      return `${r.view}:${r.key}`;
    case "project":
    case "session":
      return `${r.view}:${r.id}`;
    case "review":
      return `review:${r.target}${r.file ? `:${r.file}` : ""}`;
    default:
      return r.view;
  }
}

/// v2: whether `route` is pushed over its tab, and so hides the tab bar (Q2).
export const hidesTabBar = (route) => PUSHED_VIEWS.includes(route?.view);

/// v2: whether the accessory may show over `route`: only where the tab bar
/// does (Q10), and not on Search, whose field is the one thing in the bar.
export const showsAccessory = (route) => !!route && !hidesTabBar(route) && route.view !== "search";

/// v2: the tab a place belongs to — what Search opens it on.
export function tabOf(route) {
  const view = route?.view;
  if (TABS.includes(view)) return view;
  if (PUSHED_VIEWS.includes(view)) return "projects";
  if (ROOT_VIEWS.includes(view)) return "settings";
  return null;
}

export const stackOf = (s) => s.stacks[s.tab];
export const current = (s) => stackOf(s).at(-1);
export const canPop = (s) => stackOf(s).length > 1 || !!current(s)?.from;

function withStack(s, tab, stack) {
  return { ...s, stacks: { ...s.stacks, [tab]: stack } };
}

/// The accessory's form of a session: its identity, nothing about the way there.
const sessionPlace = (r) => ({ view: "session", id: r.id, ref: r.ref });

/// Remember the place to come back to: v1 a project, v2 a session.
function remember(s, route) {
  if (isV2(s)) return route?.view === "session" ? { ...s, last: sessionPlace(route) } : s;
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

/// Update the route on top in place (a project switching panes or segments).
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
  return top?.from && top.from !== s.tab && tabsOf(s).includes(top.from) ? { ...next, tab: top.from } : next;
}

/// Press-and-hold Back: jump to `depth` (0 = the tab's root).
export function popTo(s, depth) {
  const stack = stackOf(s);
  if (depth < 0 || depth >= stack.length - 1) return s;
  return withStack(s, s.tab, stack.slice(0, depth + 1));
}

/// Switch tabs. Tapping the tab you're on pops it to its root, as iOS does.
export function switchTab(s, tab) {
  if (!tabsOf(s).includes(tab)) return s;
  if (tab === s.tab) return withStack(s, tab, stackOf(s).slice(0, 1));
  return { ...s, tab };
}

/// Open a place from the Search tab, marked so that Back returns to Search.
/// v1: it lands on the Servers stack. v2: on the tab it belongs to (a
/// project, session or review on Projects; a settings page on Settings).
export function openFromSearch(s, route) {
  const tab = isV2(s) ? tabOf(route) ?? "projects" : "servers";
  return push({ ...s, tab }, { ...route, from: "search" });
}

/// Jump straight to `route` over its tab's root — what the accessory and a
/// cold restore do. v1: on Servers, over the project's server (`under`, a
/// server key). v2: on the route's tab, over `under` (a route, e.g. the
/// session's project) when given.
export function goTo(s, route, under = null) {
  if (isV2(s)) {
    const tab = tabOf(route) ?? "projects";
    const stack = [{ view: tab }];
    if (under && routeKey(under) !== tab) stack.push(under);
    if (routeKey(route) !== tab) stack.push(route);
    return remember(withStack({ ...s, tab }, tab, stack), route);
  }
  const stack = [{ view: "servers" }];
  if (under && route.view === "project") stack.push({ view: "server", key: under });
  stack.push(route);
  return remember(withStack({ ...s, tab: "servers" }, "servers", stack), route);
}

/// The accessory card. v1: the last project, unless it is what's on screen.
/// v2: the last live session, where the accessory shows (tab roots, Q10).
export function accessory(s) {
  if (!s.last) return null;
  if (isV2(s)) return showsAccessory(current(s)) ? s.last : null;
  return routeKey(current(s)) === routeKey(s.last) ? null : s.last;
}

/// Forget places that no longer exist (a removed project, an ended session,
/// a forgotten server): drop them from every stack and from `last`.
export function prune(s, alive) {
  const stacks = {};
  for (const tab of tabsOf(s)) {
    const stack = s.stacks[tab];
    const cut = stack.findIndex((r, i) => i > 0 && !alive(r));
    stacks[tab] = cut < 0 ? stack : stack.slice(0, cut);
  }
  return { ...s, stacks, last: s.last && alive(s.last) ? s.last : null };
}

/// What to persist across launches. v1: the accessory's place only; the
/// stacks are rebuilt from it. v2: the tab, the place on top of it (null at
/// its root) and the last session — a phone app reopens where it was.
export function saveNav(s) {
  if (!isV2(s)) return s.last ? { last: s.last } : {};
  const stack = stackOf(s);
  let route = null;
  if (stack.length > 1) {
    const { from: _from, ...top } = stack.at(-1);
    route = top;
  }
  return { v: 2, tab: s.tab, route, last: s.last };
}

/// Whether `route` is a place v2 can open on `tab`, with what it needs.
function validOn(route, tab) {
  if (!route || typeof route !== "object" || tabOf(route) !== tab) return false;
  switch (route.view) {
    case "project":
      return !!route.id && (route.seg == null || SEGS.includes(route.seg));
    case "session":
      return !!route.id && !!route.ref;
    case "review":
      return !!route.target;
    case "settingsServer":
      return !!route.key;
    default:
      return true;
  }
}

const validSession = (r) => r?.view === "session" && !!r.id && !!r.ref;

/// Bring a saved place back (mobileStore NAV). `{ v: 2 }`: the redesign's
/// model, migrating a save from before — `{ last: { view: "project", … } }`,
/// whose project opens on Projects (its pane as a segment), and the old tabs
/// (Servers becomes Projects). A saved place that is no longer valid starts
/// on Now.
export function restoreNav(saved, { v = 1 } = {}) {
  if (v !== 2) {
    const last = saved?.last;
    return initialNav(last && last.view === "project" && last.id ? last : null);
  }
  const fresh = initialNav(null, { v: 2 });
  if (!saved || typeof saved !== "object") return fresh;
  let { tab, route = null, last = null } = saved;
  if (saved.v !== 2) {
    // v1 kept the accessory's project (and, earlier, Servers / Search tabs).
    const old = saved.last;
    route = old?.view === "project" && old.id
      ? { view: "project", id: old.id, seg: old.pane === "files" ? "files" : "sessions" }
      : null;
    tab = tab === "search" ? "search" : route || tab === "servers" ? "projects" : null;
    last = null;
    if (tab === "search" && route) {
      // Searching when it was saved: Search on top, the project under Projects.
      const s = { ...fresh, tab: "search" };
      return withStack(s, "projects", [{ view: "projects" }, route]);
    }
  }
  if (!TABS.includes(tab)) return fresh;
  if (route && routeKey(route) !== tab && !validOn(route, tab)) return fresh;
  const s = { ...fresh, tab, last: validSession(last) ? sessionPlace(last) : null };
  return route && routeKey(route) !== tab ? withStack(s, tab, [{ view: tab }, route]) : s;
}

// --- Chrome on scroll (now B) ---------------------------------------------

/// How far down a list scrolls before the tab bar minimizes (pt): one
/// toolbar row, so a nudge at the top doesn't hide the tabs.
export const MINIMIZE_AFTER = 44;

/// The large title's height (pt): kit.css .large-title, 4 + 41 + 10.
export const LARGE_TITLE_H = 55;

/// Whether the tab bar is minimized to the current tab's circle (the
/// accessory inline): scrolling down past MINIMIZE_AFTER minimizes it,
/// scrolling up brings the full bar back, and so does the top. `dir`:
/// "down" | "up" (or the scroll delta's sign); no movement keeps `was`.
export function tabBarMinimized(scrollY, dir, was = false) {
  if (!(scrollY > 0)) return false;
  const d = typeof dir === "number" ? Math.sign(dir) : dir === "down" ? 1 : dir === "up" ? -1 : 0;
  if (d > 0) return scrollY > MINIMIZE_AFTER;
  if (d < 0) return false;
  return !!was;
}

/// Whether the large title has collapsed inline into the bar: once the list
/// has scrolled the whole title (`titleH`, pt) under it.
export const titleCollapsed = (scrollY, titleH = LARGE_TITLE_H) => scrollY >= titleH;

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
