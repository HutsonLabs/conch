// Pins ui/src/mobileLcv.js's pure parts (design/iphone/accessibility.html
// B): the large content viewer shows only at the accessibility text sizes,
// draws a bar item's icon and label at a size you can read (196pt square,
// 34pt corners, an 84pt icon, a 30pt label, a little above the middle), and
// shows the accessory by its title with its state's shape.
import { test, expect } from "bun:test";
import { LCV, lcvApplies, lcvItem } from "../src/mobileLcv.js";

test("the viewer's numbers, from the mockup", () => {
  expect(LCV).toEqual({ size: 196, radius: 34, icon: 84, label: 30, top: 0.46 });
});

test("it applies at AX1–AX5 only", () => {
  for (const ax of ["AX1", "AX2", "AX3", "AX4", "AX5"]) expect(lcvApplies(ax)).toBe(true);
  for (const ax of [null, undefined, "", "large", "xxxLarge"]) expect(lcvApplies(ax)).toBe(false);
});

test("a tab: its own word and icon; Now's badge isn't part of the label", () => {
  expect(lcvItem({ label: "Projects", icon: "<svg/>", kind: "tab" })).toEqual({ label: "Projects", icon: "<svg/>", glyph: null });
  expect(lcvItem({ label: "", aria: "Now, 2 waiting", icon: "<svg/>", kind: "tab" })).toEqual({ label: "Now", icon: "<svg/>", glyph: null });
  expect(lcvItem({ label: "  Search ", icon: "<svg/>", kind: "search" }).label).toBe("Search");
});

test("the accessory: its title, its state's shape in place of an icon (never the chevron)", () => {
  expect(lcvItem({ label: "claude", aria: "Back to claude in term.hut, waiting on you", icon: "<svg chevron/>", kind: "accessory", state: "waiting" }))
    .toEqual({ label: "claude", icon: "", glyph: "waiting" });
  expect(lcvItem({ label: "", aria: "", kind: "accessory" })).toEqual({ label: "", icon: "", glyph: "pending" });
});
