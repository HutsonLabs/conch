// The phone's router, pure (design/plans/iphone-redesign.md §3, "A router
// with registered views"): a registry of views by route name, the chrome
// each route gets (tab bar, accessory, large title), the chrome's state on
// scroll (now B), and the form of a session's ref. No DOM here: mobileUi.js
// renders whatever `viewFor(current(nav))` names into its screen.
//
// A view is registered once, at import, by its own module
// (ui/src/mobileView<Name>.js; mobileUi.js imports each of them):
//
//   registerView("now", {
//     render(screen, route, ctx) { … },     // fill `screen`; may return a
//                                           // function, called when it leaves
//     chrome: { tabBar, accessory, largeTitle }, // optional, each a boolean
//     title(route) { … },                   // optional: Back's label, the
//                                           // inline title
//     actions(route, ctx) { … },            // optional: the top bar's
//                                           // trailing buttons (elements)
//   });
//
// `ctx` is mobileUi.js's: `{ nav, setNav, push, pop, openSession(ref),
// openReview(target), compose(prefill), sheet(opts), menu(anchor, entries) }`.
//
// Chrome can only be turned off by a view, never on: a pushed view never
// has the tab bar (Q2), and the accessory shows only where the tab bar does
// and never on Search (Q10, search A).
import { ROOT_VIEWS, PUSHED_VIEWS, hidesTabBar, showsAccessory, tabBarMinimized, titleCollapsed, LARGE_TITLE_H } from "./mobileNav.js";

/// Every view the redesign has (§3 "Navigation"), each registered by N2 as a
/// stub that a screen's slice replaces.
export const VIEWS = [...ROOT_VIEWS, ...PUSHED_VIEWS];

const registry = new Map();

/// Register (or replace) the view `name`. The last registration wins, so a
/// screen's module replaces a stub of the same name.
export function registerView(name, spec) {
  if (typeof name !== "string" || !name) throw new TypeError("registerView: a view needs a name");
  if (typeof spec?.render !== "function") throw new TypeError(`registerView(${name}): render(screen, route, ctx) is required`);
  const chrome = spec.chrome ?? {};
  for (const k of Object.keys(chrome))
    if (!["tabBar", "accessory", "largeTitle"].includes(k)) throw new TypeError(`registerView(${name}): unknown chrome ${k}`);
  registry.set(name, { ...spec, name, chrome: { ...chrome } });
  return registry.get(name);
}

/// The view registered for `route`, or null.
export const viewFor = (route) => (route?.view ? registry.get(route.view) ?? null : null);

/// The names registered so far, in registration order.
export const registeredViews = () => [...registry.keys()];

/// Forget every registration (tests only).
export const clearViews = () => registry.clear();

/// The chrome over `route`: the tab bar on tab roots only (Q2), the
/// accessory only with the tab bar and not on Search (Q10), the large title
/// on tab roots. A view may turn any of them off.
export function chromeFor(route, spec = viewFor(route)) {
  const want = spec?.chrome ?? {};
  const tabBar = !!route && !hidesTabBar(route) && want.tabBar !== false;
  return {
    tabBar,
    accessory: tabBar && showsAccessory(route) && want.accessory !== false,
    largeTitle: !!route && !hidesTabBar(route) && want.largeTitle !== false,
  };
}

/// The chrome's state after a scroll to `y` (pt) from `prev` (`{ y, min }`):
/// the tab bar minimized (tabBarMinimized, by the scroll's direction) and
/// the large title inline (titleCollapsed, once `titleH` has gone under the
/// bar). A route without a large title never goes inline.
export function scrollChrome(prev, y, { titleH = LARGE_TITLE_H, largeTitle = true } = {}) {
  const from = prev?.y ?? 0;
  return {
    y,
    min: tabBarMinimized(y, y - from, prev?.min ?? false),
    inline: largeTitle && titleCollapsed(y, titleH),
  };
}

// --- sessions ---------------------------------------------------------------

/// A session's ref: the server it runs on (connKey), its project (anchor id)
/// and its tab, as one string — what `ctx.openSession(ref)` takes and the
/// accessory keeps. The tab is one of:
///
///   term:<tab id>      a terminal tab open on this phone (mobileTabs.js refOf)
///   holder:<name>      a pane on the server by its holder's name
///                      (`hut_<install>_sh_…`, or `hut_sh_…` for the server's
///                      own desktop's): this phone's or another device's —
///                      its tab if one is open, else attached as terminals.js
///                      watchShell attaches another device's shell
///   agent:<id>         an agent no pane shows (a background Claude session's
///                      id, a detached agent's): opened as a new shell in the
///                      project on that server, running `mobile.agentsCommand`
///
/// Cards carry theirs (agentSessions.js cardRef). A route keeps the ref it
/// was opened with until the tab it lands on is known.
export const sessionRef = (conn, project, tab) => `${conn}/${project}/${tab}`;

/// The tab part of a ref for a pane by its holder, and for a paneless agent.
export const holderTab = (name) => `holder:${name}`;
export const agentTab = (id) => `agent:${id}`;

/// What a ref's tab names: `{ kind: "term" | "holder" | "agent", id }`, or
/// null for anything else.
export function tabTarget(tab) {
  const m = /^(term|holder|agent):(.+)$/.exec(String(tab ?? ""));
  return m ? { kind: m[1], id: m[2] } : null;
}

/// The parts of a session's ref, or null. Split from the right: a server key
/// may hold a "/" of its own, a project id and a tab ref don't.
export function sessionOf(ref) {
  if (typeof ref !== "string") return null;
  const t = ref.lastIndexOf("/");
  const p = t > 0 ? ref.lastIndexOf("/", t - 1) : -1;
  if (p <= 0 || t === ref.length - 1 || t - p < 2) return null;
  return { conn: ref.slice(0, p), project: ref.slice(p + 1, t), tab: ref.slice(t + 1) };
}

/// The session route for a ref: `id` is the project and the tab, unique
/// across servers (routeKey compares it).
export function sessionRoute(ref) {
  const s = sessionOf(ref);
  return s ? { view: "session", id: `${s.project}/${s.tab}`, ref } : null;
}
