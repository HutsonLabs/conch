import { test, expect } from "bun:test";
import { revealAction, layoutAttrs, pinButton, EDGE } from "../src/topbar.js";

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

test("the pin button: pinned, an up chevron that unpins; unpinned, a down one that pins; with the chord as bound", () => {
  expect(pinButton(true, "⌥⌘B")).toEqual({ dir: "up", label: "Unpin the top bar (⌥⌘B)" });
  expect(pinButton(false, "⌥⌘B")).toEqual({ dir: "down", label: "Pin the top bar (⌥⌘B)" });
  // Rebound, or unbound.
  expect(pinButton(true, "⌃⌘T").label).toBe("Unpin the top bar (⌃⌘T)");
  expect(pinButton(false, "").label).toBe("Pin the top bar");
  expect(pinButton(true).label).toBe("Unpin the top bar");
});
