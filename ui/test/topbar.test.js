import { test, expect } from "bun:test";
import { revealAction, layoutAttrs, EDGE } from "../src/topbar.js";

test("the window's top edge brings the bar in; it stays while the pointer is on it", () => {
  const base = { overKeep: false, barBottom: 56 };
  expect(revealAction({ ...base, y: 0, shown: false })).toBe("show");
  expect(revealAction({ ...base, y: EDGE, shown: false })).toBe("show");
  expect(revealAction({ ...base, y: EDGE + 1, shown: false })).toBe("keep");
  expect(revealAction({ ...base, y: 40, shown: true })).toBe("keep");
  expect(revealAction({ ...base, y: 200, shown: true })).toBe("hide");
  // A menu hanging below the bar holds it.
  expect(revealAction({ ...base, y: 300, shown: true, overKeep: true })).toBe("keep");
});

test("the layout settings paint as body attributes", () => {
  expect(layoutAttrs({ topbarPinned: false, tabsHideSingle: true })).toEqual({
    topbar: "auto", tbCrumbs: "on", tbBell: "on", tbTools: "on", tabsSingle: "hide", sbPeek: "on",
  });
  expect(
    layoutAttrs({ topbarPinned: true, topbarCrumbs: false, topbarBell: false, topbarTools: false, tabsHideSingle: false, sidebarPeek: false }),
  ).toEqual({ topbar: "pinned", tbCrumbs: "off", tbBell: "off", tbTools: "off", tabsSingle: "show", sbPeek: "off" });
});
