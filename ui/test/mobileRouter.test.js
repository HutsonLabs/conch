// Pins ui/src/mobileRouter.js: the phone's view registry, the chrome each
// route gets (Q2, Q10), the chrome's state on scroll (now B) and a session's
// ref (design/plans/iphone-redesign.md §3, "A router with registered views").
import { test, expect, beforeEach } from "bun:test";
import {
  VIEWS, registerView, viewFor, registeredViews, clearViews, chromeFor, scrollChrome, sessionRef, sessionOf,
  sessionRoute,
} from "../src/mobileRouter.js";
import { routeKey } from "../src/mobileNav.js";

const render = () => {};

beforeEach(() => clearViews());

test("every view of the redesign is known: the tab roots, Settings' pages, Search, and the pushed screens", () => {
  expect(VIEWS).toEqual([
    "now", "projects", "settings", "settingsAppearance", "settingsKeyboard", "settingsServer", "deviceKey", "search",
    "project", "session", "review",
  ]);
});

test("a route resolves to the view registered under its name; the last registration wins", () => {
  expect(viewFor({ view: "now" })).toBeNull();
  const stub = registerView("now", { render });
  expect(viewFor({ view: "now" })).toBe(stub);
  expect(stub.name).toBe("now");
  const real = registerView("now", { render: () => "real", chrome: { largeTitle: false } });
  expect(viewFor({ view: "now", extra: 1 }).render()).toBe("real");
  expect(real.chrome).toEqual({ largeTitle: false });
  expect(registeredViews()).toEqual(["now"]);
  expect(viewFor(null)).toBeNull();
  expect(viewFor({})).toBeNull();
});

test("a view needs a name and a render; chrome names only the tab bar, the accessory and the large title", () => {
  expect(() => registerView("", { render })).toThrow();
  expect(() => registerView("now", {})).toThrow(/render/);
  expect(() => registerView("now", { render, chrome: { toolbar: true } })).toThrow(/toolbar/);
});

test("tab roots get the tab bar, the accessory and a large title; pushed screens get none of them (Q2, Q10)", () => {
  for (const view of ["now", "projects", "settings", "settingsKeyboard", "deviceKey"])
    expect(chromeFor({ view }, null)).toEqual({ tabBar: true, accessory: true, largeTitle: true });
  for (const view of ["project", "session", "review"])
    expect(chromeFor({ view }, null)).toEqual({ tabBar: false, accessory: false, largeTitle: false });
  // Search: the bar is its field; no accessory (search A).
  expect(chromeFor({ view: "search" }, null)).toEqual({ tabBar: true, accessory: false, largeTitle: true });
  expect(chromeFor(null, null)).toEqual({ tabBar: false, accessory: false, largeTitle: false });
});

test("a view can turn its chrome off, never on", () => {
  const off = registerView("now", { render, chrome: { accessory: false, largeTitle: false } });
  expect(chromeFor({ view: "now" })).toEqual({ tabBar: true, accessory: false, largeTitle: false });
  expect(chromeFor({ view: "now" }, off)).toEqual({ tabBar: true, accessory: false, largeTitle: false });
  registerView("session", { render, chrome: { tabBar: true, accessory: true, largeTitle: true } });
  expect(chromeFor({ view: "session", id: "x", ref: "r" })).toEqual({ tabBar: false, accessory: false, largeTitle: false });
  registerView("search", { render, chrome: { accessory: true } });
  expect(chromeFor({ view: "search" }).accessory).toBe(false);
  // No tab bar, no accessory.
  registerView("projects", { render, chrome: { tabBar: false } });
  expect(chromeFor({ view: "projects" })).toEqual({ tabBar: false, accessory: false, largeTitle: true });
});

test("scrolling down past 44pt minimizes the tab bar, up brings it back; the title goes inline past its height (now B)", () => {
  let s = scrollChrome(null, 0);
  expect(s).toEqual({ y: 0, min: false, inline: false });
  s = scrollChrome(s, 30);
  expect(s).toEqual({ y: 30, min: false, inline: false });
  s = scrollChrome(s, 60);
  expect(s).toEqual({ y: 60, min: true, inline: true }); // past 44 and past the 55pt title
  s = scrollChrome(s, 60); // no movement keeps it
  expect(s.min).toBe(true);
  s = scrollChrome(s, 352);
  expect(s.min).toBe(true);
  s = scrollChrome(s, 300); // up
  expect(s).toEqual({ y: 300, min: false, inline: true });
  s = scrollChrome(s, 0);
  expect(s).toEqual({ y: 0, min: false, inline: false });
  // The title's own height, and a route without one.
  expect(scrollChrome(null, 40, { titleH: 40 }).inline).toBe(true);
  expect(scrollChrome(null, 400, { largeTitle: false }).inline).toBe(false);
});

test("a session's ref names its server, project and tab, and makes its route", () => {
  const ref = sessionRef("hutson@studio:0", "termhut", "term:3");
  expect(ref).toBe("hutson@studio:0/termhut/term:3");
  expect(sessionOf(ref)).toEqual({ conn: "hutson@studio:0", project: "termhut", tab: "term:3" });
  // A server key with a slash of its own still splits right.
  expect(sessionOf("a/b@c:0/p1/term:1")).toEqual({ conn: "a/b@c:0", project: "p1", tab: "term:1" });
  for (const bad of [null, "", "x", "a/b", "/p/t", "a//t", "a/p/"]) expect(sessionOf(bad)).toBeNull();
  const r = sessionRoute(ref);
  expect(r).toEqual({ view: "session", id: "termhut/term:3", ref });
  expect(routeKey(r)).toBe("session:termhut/term:3");
  expect(sessionRoute("nope")).toBeNull();
});
