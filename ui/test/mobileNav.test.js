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
