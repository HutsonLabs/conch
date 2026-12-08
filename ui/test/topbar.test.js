import { test, expect } from "bun:test";
import { revealAction, unpinHolds, layoutAttrs, pinButton, lightsFor, LIGHTS_ROW, EDGE } from "../src/topbar.js";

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

test("unpinned under the pointer, the bar goes at once and the top edge can't bring it back until the pointer leaves", () => {
  const base = { overKeep: false, barBottom: 56, shown: false, suppressed: true };
  // Still on the bar's row — the chevron, or up at the window's very top: it stays gone.
  expect(revealAction({ ...base, y: 26 })).toBe("keep");
  expect(revealAction({ ...base, y: 0 })).toBe("keep");
  expect(revealAction({ ...base, y: EDGE })).toBe("keep");
  // The hold lasts while the pointer is in the bar's zone, and ends once it's out of it (or out of the window).
  expect(unpinHolds({ y: 26 }, 56)).toBe(true);
  expect(unpinHolds({ y: 0 }, 56)).toBe(true);
  expect(unpinHolds({ y: 57 }, 56)).toBe(false);
  expect(unpinHolds(null, 56)).toBe(false);
  // Released: the top edge works as ever.
  expect(revealAction({ ...base, suppressed: false, y: 0 })).toBe("show");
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

test("the traffic lights follow the chrome at the window's top-left", () => {
  // The top bar showing (pinned, or brought in): on its row, sidebar or not.
  expect(lightsFor({ scale: 100, barShown: true, sidebarOpen: false })).toEqual({ visible: true, yCenter: 26 });
  expect(lightsFor({ scale: 100, barShown: true, sidebarOpen: true })).toEqual({ visible: true, yCenter: 26 });
  // The bar away, the sidebar open: its header row, the same centre.
  expect(lightsFor({ scale: 100, barShown: false, sidebarOpen: true })).toEqual({ visible: true, yCenter: 26 });
  // Nothing at the top-left: gone.
  expect(lightsFor({ scale: 100, barShown: false, sidebarOpen: false }).visible).toBe(false);
});

test("the traffic lights' row grows with the UI scale, as --sb-row does", () => {
  expect(LIGHTS_ROW).toBe(26);
  expect(lightsFor({ scale: 125, barShown: true, sidebarOpen: false }).yCenter).toBe(32.5);
  expect(lightsFor({ scale: 150, barShown: false, sidebarOpen: true }).yCenter).toBe(39);
  expect(lightsFor({ scale: 80, barShown: true, sidebarOpen: true }).yCenter).toBeCloseTo(20.8);
  expect(lightsFor({ barShown: true, sidebarOpen: false }).yCenter).toBe(26);
});
