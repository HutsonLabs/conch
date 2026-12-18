// Pins ui/src/mobileNav.js: the phone layout's tabs, push stacks, the "where
// you were" accessory and the edge-swipe decision (docs/mobile.md "iPhone").
import { test, expect } from "bun:test";
import {
  initialNav, current, push, pop, popTo, replaceTop, switchTab, openFromSearch, goTo, accessory,
  prune, saveNav, restoreNav, routeKey, canPop, edgeStart, swipeDecision, dragLines,
  releaseVelocity, flingStep, FLING_MIN,
} from "../src/mobileNav.js";

const SERVER = { view: "server", key: "dev@box:0" };
const PROJECT = { view: "project", id: "a1", pane: "terminal" };

test("a launch starts on the Servers root, with nothing to go back to", () => {
  const s = initialNav();
  expect(s.tab).toBe("servers");
  expect(current(s)).toEqual({ view: "servers" });
  expect(canPop(s)).toBe(false);
  expect(pop(s)).toBe(s);
  expect(accessory(s)).toBeNull();
});

test("push and pop walk the stack; pushing the place already on top replaces it", () => {
  let s = push(initialNav(), SERVER);
  s = push(s, PROJECT);
  expect(current(s)).toEqual(PROJECT);
  s = push(s, { ...PROJECT, pane: "files" });
  expect(s.stacks.servers).toHaveLength(3);
  expect(current(s).pane).toBe("files");
  s = pop(s);
  expect(current(s)).toEqual(SERVER);
  s = pop(s);
  expect(current(s)).toEqual({ view: "servers" });
});

test("a project becomes the accessory's place once you leave it, and the pane it was on", () => {
  let s = push(push(initialNav(), SERVER), PROJECT);
  expect(accessory(s)).toBeNull(); // on screen: no card
  s = replaceTop(s, { pane: "editor" });
  s = popTo(s, 0);
  expect(current(s)).toEqual({ view: "servers" });
  expect(accessory(s)).toEqual({ view: "project", id: "a1", pane: "editor" });
});

test("press-and-hold Back jumps anywhere down the stack, and nowhere past it", () => {
  const s = push(push(initialNav(), SERVER), PROJECT);
  expect(current(popTo(s, 1))).toEqual(SERVER);
  expect(popTo(s, 2)).toBe(s);
  expect(popTo(s, -1)).toBe(s);
});

test("tabs keep their own stacks; tapping the current tab pops it to its root", () => {
  let s = push(push(initialNav(), SERVER), PROJECT);
  s = switchTab(s, "search");
  expect(current(s)).toEqual({ view: "search" });
  s = switchTab(s, "servers");
  expect(current(s)).toEqual(PROJECT);
  s = switchTab(s, "servers");
  expect(current(s)).toEqual({ view: "servers" });
  expect(switchTab(s, "nope")).toBe(s);
});

test("a place opened from Search lands on the Servers stack, and Back returns to Search", () => {
  let s = switchTab(initialNav(), "search");
  s = openFromSearch(s, PROJECT);
  expect(s.tab).toBe("servers");
  expect(routeKey(current(s))).toBe("project:a1");
  expect(canPop(s)).toBe(true);
  s = pop(s);
  expect(s.tab).toBe("search");
  expect(current(s)).toEqual({ view: "search" });
});

test("goTo rebuilds the stack under a project: root, its server, then it", () => {
  const s = goTo(switchTab(initialNav(), "search"), PROJECT, "dev@box:0");
  expect(s.tab).toBe("servers");
  expect(s.stacks.servers.map(routeKey)).toEqual(["servers", "server:dev@box:0", "project:a1"]);
  expect(s.last).toEqual(PROJECT);
});

test("pruning a gone project cuts the stack there and forgets the accessory", () => {
  let s = push(push(initialNav(), SERVER), PROJECT);
  s = prune(s, (r) => r.view !== "project");
  expect(s.stacks.servers.map(routeKey)).toEqual(["servers", "server:dev@box:0"]);
  expect(s.last).toBeNull();
});

test("only the accessory's place persists, and a restore offers it again", () => {
  const s = popTo(push(push(initialNav(), SERVER), PROJECT), 0);
  const saved = JSON.parse(JSON.stringify(saveNav(s)));
  expect(saved).toEqual({ last: PROJECT });
  expect(accessory(restoreNav(saved))).toEqual(PROJECT);
  expect(restoreNav({ last: { view: "server", key: "x" } }).last).toBeNull();
  expect(restoreNav(null).last).toBeNull();
});

test("an edge swipe starts at the left edge and pops past a third of the screen or on a flick", () => {
  expect(edgeStart(10)).toBe(true);
  expect(edgeStart(60)).toBe(false);
  expect(swipeDecision({ dx: 140, dy: 10, dt: 600, width: 390 })).toBe(true);
  expect(swipeDecision({ dx: 80, dy: 5, dt: 100, width: 390 })).toBe(true); // flick
  expect(swipeDecision({ dx: 80, dy: 5, dt: 600, width: 390 })).toBe(false); // slow, short
  expect(swipeDecision({ dx: 200, dy: 260, dt: 300, width: 390 })).toBe(false); // a scroll
  expect(swipeDecision({ dx: -50, dy: 0, dt: 50 })).toBe(false);
});

test("a terminal drag scrolls whole rows and carries the rest", () => {
  // Finger down 50pt over 20pt rows: two rows back into history, 10pt kept.
  expect(dragLines(-50, 20)).toEqual({ lines: -2, rest: -10 });
  // Up past a row: one row toward the bottom.
  expect(dragLines(25, 20)).toEqual({ lines: 1, rest: 5 });
  // Less than a row moves nothing yet.
  expect(dragLines(-19, 20)).toEqual({ lines: 0, rest: -19 });
  // No measured row height (hidden pane): nothing, and nothing lost.
  expect(dragLines(30, 0)).toEqual({ lines: 0, rest: 30 });
});

test("a fling keeps the speed of the last moves, and slows to a stop", () => {
  // Up 300pt over the last 100ms: 3pt/ms, scrolling toward the bottom.
  const up = [{ t: 0, y: 900 }, { t: 400, y: 600 }, { t: 450, y: 450 }, { t: 500, y: 300 }];
  expect(releaseVelocity(up, 500)).toBeCloseTo(3);
  // A finger that held still before lifting doesn't fling.
  expect(releaseVelocity(up, 700)).toBe(0);
  expect(releaseVelocity([{ t: 0, y: 0 }], 0)).toBe(0);
  // Down is negative: back into history.
  expect(releaseVelocity([{ t: 0, y: 0 }, { t: 50, y: 100 }], 60)).toBeCloseTo(-2);
  let v = 3;
  let travel = 0;
  let frames = 0;
  while (v && frames < 1000) {
    const s = flingStep(v, 16);
    expect(Math.abs(s.v)).toBeLessThan(Math.abs(v));
    travel += s.travel;
    v = s.v;
    frames++;
  }
  expect(v).toBe(0);
  expect(frames).toBeLessThan(200); // a few seconds at most
  expect(travel).toBeGreaterThan(500);
  expect(FLING_MIN).toBeGreaterThan(0);
});

// --- The redesign's model (design/plans/iphone-redesign.md §3 "Navigation") --
// A v2 state: Now · Projects · Settings tabs and the Search tab, pushed
// Project / Session / Review screens that hide the tab bar (Q2), and the last
// live session as the accessory, on tab roots only (Q10).
import {
  TABS, LEGACY_TABS, ROOT_VIEWS, PUSHED_VIEWS, hidesTabBar, showsAccessory, tabOf, tabBarMinimized,
  titleCollapsed, MINIMIZE_AFTER, LARGE_TITLE_H,
} from "../src/mobileNav.js";

const v2 = (last = null) => initialNav(last, { v: 2 });
const PROJ = { view: "project", id: "a1", seg: "sessions" };
const SESSION = { view: "session", id: "t7", ref: "dev@box:0/a1/t7" };
const REVIEW = { view: "review", target: "a1", file: "ui/src/x.js" };

test("v2: the tabs are Now, Projects, Settings and Search; a launch starts on Now", () => {
  expect(TABS).toEqual(["now", "projects", "settings", "search"]);
  expect(LEGACY_TABS).toEqual(["servers", "search"]);
  const s = v2();
  expect(s.v).toBe(2);
  expect(s.tab).toBe("now");
  for (const tab of TABS) expect(s.stacks[tab]).toEqual([{ view: tab }]);
  expect(current(s)).toEqual({ view: "now" });
  expect(canPop(s)).toBe(false);
  expect(accessory(s)).toBeNull();
  // The old model is untouched until N2 switches over.
  expect(initialNav().tab).toBe("servers");
});

test("v2: root and pushed views; every pushed view hides the tab bar (Q2)", () => {
  expect(ROOT_VIEWS).toEqual([
    "now", "projects", "settings", "settingsAppearance", "settingsKeyboard", "settingsServer", "deviceKey",
    "search",
  ]);
  expect(PUSHED_VIEWS).toEqual(["project", "session", "review"]);
  for (const view of PUSHED_VIEWS) expect(hidesTabBar({ view })).toBe(true);
  for (const view of ROOT_VIEWS) expect(hidesTabBar({ view })).toBe(false);
  expect(hidesTabBar(null)).toBe(false);
});

test("v2: the accessory shows only where the tab bar does, and not on Search (Q10, search A)", () => {
  for (const view of PUSHED_VIEWS) expect(showsAccessory({ view })).toBe(false);
  expect(showsAccessory({ view: "search" })).toBe(false);
  for (const view of ["now", "projects", "settings", "settingsKeyboard", "deviceKey"])
    expect(showsAccessory({ view })).toBe(true);
});

test("v2: routeKey ignores a project's segment and file path", () => {
  expect(routeKey({ ...PROJ, seg: "files", path: "ui/src" })).toBe(routeKey(PROJ));
  expect(routeKey(PROJ)).toBe("project:a1");
  expect(routeKey(SESSION)).toBe("session:t7");
  expect(routeKey(REVIEW)).not.toBe(routeKey({ ...REVIEW, file: "other.js" }));
  expect(routeKey({ view: "settingsServer", key: "dev@box:0" })).toBe("settingsServer:dev@box:0");
  // Switching segment replaces the top rather than stacking a second project.
  let s = push(switchTab(v2(), "projects"), PROJ);
  s = push(s, { ...PROJ, seg: "files", path: "ui" });
  expect(s.stacks.projects).toHaveLength(2);
  expect(current(s)).toEqual({ view: "project", id: "a1", seg: "files", path: "ui" });
});

test("v2: the accessory is the last live session, offered on tab roots only", () => {
  let s = switchTab(v2(), "projects");
  s = push(push(s, PROJ), SESSION);
  expect(hidesTabBar(current(s))).toBe(true);
  expect(accessory(s)).toBeNull(); // in the session: no tab bar, no accessory
  s = pop(s);
  expect(accessory(s)).toBeNull(); // inside the project: still pushed (Q10)
  s = pop(s);
  expect(accessory(s)).toEqual({ view: "session", id: "t7", ref: "dev@box:0/a1/t7" });
  expect(accessory(switchTab(s, "now"))).toEqual(SESSION);
  expect(accessory(switchTab(s, "search"))).toBeNull();
  // A project alone is not the accessory's place any more.
  expect(accessory(popTo(push(switchTab(v2(), "projects"), PROJ), 0))).toBeNull();
  // An ended session is pruned from it.
  expect(accessory(prune(s, (r) => r.view !== "session"))).toBeNull();
});

test("v2: the accessory keeps only the session's id and ref", () => {
  let s = openFromSearch(switchTab(v2(), "search"), { ...SESSION, extra: 1 });
  s = switchTab(s, "now");
  expect(accessory(s)).toEqual(SESSION);
});

test("v2: a result opened from Search goes onto the tab it belongs to, and Back returns to Search", () => {
  expect(tabOf(PROJ)).toBe("projects");
  expect(tabOf(SESSION)).toBe("projects");
  expect(tabOf(REVIEW)).toBe("projects");
  expect(tabOf({ view: "deviceKey" })).toBe("settings");
  expect(tabOf({ view: "settingsKeyboard" })).toBe("settings");
  expect(tabOf({ view: "now" })).toBe("now");
  let s = switchTab(v2(), "search");
  s = openFromSearch(s, SESSION);
  expect(s.tab).toBe("projects");
  expect(s.stacks.projects.map(routeKey)).toEqual(["projects", "session:t7"]);
  expect(canPop(s)).toBe(true);
  s = pop(s);
  expect(s.tab).toBe("search");
  expect(current(s)).toEqual({ view: "search" });
  s = openFromSearch(s, { view: "deviceKey" });
  expect(s.tab).toBe("settings");
  expect(routeKey(current(s))).toBe("deviceKey");
});

test("v2: tabs keep their own stacks; tapping the current tab pops it to its root", () => {
  let s = push(switchTab(v2(), "projects"), PROJ);
  s = switchTab(s, "settings");
  s = push(s, { view: "settingsKeyboard" });
  s = switchTab(s, "projects");
  expect(current(s)).toEqual(PROJ);
  s = switchTab(s, "projects");
  expect(current(s)).toEqual({ view: "projects" });
  expect(routeKey(current(switchTab(s, "settings")))).toBe("settingsKeyboard");
  expect(switchTab(s, "servers")).toBe(s); // an old tab is no tab here
});

test("v2: goTo rebuilds a stack on the route's tab: its root, what it sits under, then it", () => {
  const s = goTo(v2(), SESSION, PROJ);
  expect(s.tab).toBe("projects");
  expect(s.stacks.projects.map(routeKey)).toEqual(["projects", "project:a1", "session:t7"]);
  expect(s.last).toEqual(SESSION);
});

test("v2: saving keeps the tab, the place on it and the last session", () => {
  let s = push(switchTab(v2(), "projects"), PROJ);
  s = pop(push(s, SESSION));
  const saved = JSON.parse(JSON.stringify(saveNav(s)));
  expect(saved).toEqual({ v: 2, tab: "projects", route: PROJ, last: SESSION });
  const back = restoreNav(saved, { v: 2 });
  expect(back.tab).toBe("projects");
  expect(back.stacks.projects).toEqual([{ view: "projects" }, PROJ]);
  expect(back.last).toEqual(SESSION);
  expect(saveNav(v2())).toEqual({ v: 2, tab: "now", route: null, last: null });
});

test("v2: restoreNav migrates the old saved shape to the new tabs", () => {
  // Before: only the accessory's project was saved.
  const old = restoreNav({ last: { view: "project", id: "a1", pane: "editor" } }, { v: 2 });
  expect(old.v).toBe(2);
  expect(old.tab).toBe("projects");
  expect(old.stacks.projects).toEqual([{ view: "projects" }, { view: "project", id: "a1", seg: "sessions" }]);
  expect(old.last).toBeNull(); // a project isn't a session
  // The files pane becomes the Files segment.
  expect(current(restoreNav({ last: { view: "project", id: "a1", pane: "files" } }, { v: 2 })).seg).toBe("files");
  // The old tabs: Servers becomes Projects, Search stays Search.
  expect(restoreNav({ tab: "servers" }, { v: 2 }).tab).toBe("projects");
  expect(restoreNav({ tab: "search" }, { v: 2 }).tab).toBe("search");
  expect(current(restoreNav({ tab: "search", last: { view: "project", id: "a1" } }, { v: 2 })))
    .toEqual({ view: "search" });
});

test("v2: a saved route that is no longer valid falls back to Now", () => {
  const now = (saved) => {
    const s = restoreNav(saved, { v: 2 });
    return [s.tab, current(s)];
  };
  expect(now(null)).toEqual(["now", { view: "now" }]);
  expect(now("junk")).toEqual(["now", { view: "now" }]);
  expect(now({ last: { view: "server", key: "x" } })).toEqual(["now", { view: "now" }]);
  expect(now({ v: 2, tab: "nope" })).toEqual(["now", { view: "now" }]);
  expect(now({ v: 2, tab: "projects", route: { view: "project" } })).toEqual(["now", { view: "now" }]);
  expect(now({ v: 2, tab: "projects", route: { view: "warp" } })).toEqual(["now", { view: "now" }]);
  expect(now({ v: 2, tab: "settings", route: { view: "session", id: "t7", ref: "r" } }))
    .toEqual(["now", { view: "now" }]); // on the wrong tab
  expect(now({ v: 2, tab: "projects", route: { view: "session", id: "t7" } })).toEqual(["now", { view: "now" }]);
  // A broken last session is dropped, the place kept.
  const s = restoreNav({ v: 2, tab: "settings", route: { view: "deviceKey" }, last: { view: "session" } }, { v: 2 });
  expect(s.tab).toBe("settings");
  expect(current(s)).toEqual({ view: "deviceKey" });
  expect(s.last).toBeNull();
  // A v1 caller still gets the v1 model from a v2 save (until N2 lands).
  expect(restoreNav({ v: 2, tab: "projects", route: PROJ, last: SESSION }).tab).toBe("servers");
});

test("the tab bar minimizes scrolling down past the threshold and comes back scrolling up (now B)", () => {
  expect(MINIMIZE_AFTER).toBe(44);
  expect(tabBarMinimized(0, "down")).toBe(false);
  expect(tabBarMinimized(MINIMIZE_AFTER, "down")).toBe(false);
  expect(tabBarMinimized(MINIMIZE_AFTER + 1, "down")).toBe(true);
  expect(tabBarMinimized(352, "down")).toBe(true);
  expect(tabBarMinimized(352, "up")).toBe(false);
  expect(tabBarMinimized(-20, "down")).toBe(false); // the top bounce
  // No movement keeps whatever it was.
  expect(tabBarMinimized(352, null, true)).toBe(true);
  expect(tabBarMinimized(352, null, false)).toBe(false);
  expect(tabBarMinimized(0, null, true)).toBe(false); // back at the top: always full
});

test("the large title collapses inline once scrolled past it (now B)", () => {
  expect(LARGE_TITLE_H).toBe(55); // kit.css .large-title: 4 + 41 + 10
  expect(titleCollapsed(0)).toBe(false);
  expect(titleCollapsed(54)).toBe(false);
  expect(titleCollapsed(55)).toBe(true);
  expect(titleCollapsed(352)).toBe(true);
  expect(titleCollapsed(30, 30)).toBe(true);
  expect(titleCollapsed(29, 30)).toBe(false);
});
