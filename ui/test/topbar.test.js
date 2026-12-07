import { test, expect } from "bun:test";
import { revealAction, layoutAttrs, dblclickPins, EDGE } from "../src/topbar.js";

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
    topbar: "auto", tbCrumbs: "on", tbBell: "on", tbTools: "on", tbLsp: "off", tabsSingle: "hide", sbPeek: "on",
  });
  expect(
    layoutAttrs({ topbarPinned: true, topbarCrumbs: false, topbarBell: false, topbarTools: false, tabsHideSingle: false, sidebarPeek: false }),
  ).toEqual({ topbar: "pinned", tbCrumbs: "off", tbBell: "off", tbTools: "off", tbLsp: "off", tabsSingle: "show", sbPeek: "off" });
  expect(layoutAttrs({ topbarLsp: true }).tbLsp).toBe("on");
});

test("the language server status is off unless asked for: a missing key hides it", async () => {
  const { DEFAULTS } = await import("../src/settings.js");
  expect(DEFAULTS.topbarLsp).toBe(false);
  expect(layoutAttrs({}).tbLsp).toBe("off");
  expect(layoutAttrs({ topbarLsp: undefined }).tbLsp).toBe("off");
});

test("a double-click on the revealed, unpinned bar's empty area pins it; pinned, it's the window's again", () => {
  const base = { pinned: false, shown: true, button: 0, detail: 2, onDrag: true };
  expect(dblclickPins(base)).toBe(true);
  // Pinned: the double-click zooms or maximizes the window, as it always has.
  expect(dblclickPins({ ...base, pinned: true })).toBe(false);
  // Off screen there's nothing to double-click.
  expect(dblclickPins({ ...base, shown: false })).toBe(false);
  // A crumb, a button, a menu: theirs.
  expect(dblclickPins({ ...base, onDrag: false })).toBe(false);
  // Only the left button's second click.
  expect(dblclickPins({ ...base, detail: 1 })).toBe(false);
  expect(dblclickPins({ ...base, detail: 3 })).toBe(false);
  expect(dblclickPins({ ...base, button: 1 })).toBe(false);
});
