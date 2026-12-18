// Pins ui/src/sheetDetents.js: the iPhone redesign's sheets and pull-down
// menu (design/iphone/kit.css "sheets" and "menus"; project D, add-server A,
// session C and E). The numbers are the mockup's, on its 390×844 phone with
// a 59pt status bar and a 34pt home indicator: the medium sheet is 460pt
// tall over the 34pt home indicator (494 drawn), 8pt in from the edges; the large one stops under the status bar; the
// ⋯ menu is 254pt wide, hangs 11pt under its button (top 118), 14pt from the
// screen's right edge.
import { test, expect } from "bun:test";
import {
  SHEET, MENU, detentFrames, stops, settle, dragTop, rubberBand, dimOpacity, menuPlacement,
} from "../src/sheetDetents.js";

const PHONE = { width: 390, height: 844 };
const INSETS = { top: 59, bottom: 34, left: 0, right: 0 };
const frames = detentFrames(PHONE, INSETS);
const both = stops(frames, ["medium", "large"]);
const M = 342; // medium's top

test("the drawn sizes: 44pt targets, the 36×5 grabber, concentric corners, the 254pt menu", () => {
  expect(SHEET.target).toBe(44);
  expect(SHEET.inset).toBe(8);
  expect(SHEET.grabber).toEqual({ width: 36, height: 5 });
  expect(SHEET.radius).toEqual({ top: 38, mediumBottom: 47, largeBottom: 55 });
  expect(MENU.width).toBe(254);
  expect(MENU.radius).toBe(26);
  expect(MENU.row).toBeGreaterThanOrEqual(44);
  expect(MENU.gap).toBe(11);
});

test("medium is the mockup's 460pt over the home indicator, 8pt off the bottom; large stops just under the status bar", () => {
  expect(frames.medium).toEqual({ top: 342, height: 494, inset: 8 });
  expect(frames.large).toEqual({ top: 59, height: 785, inset: 0 });
});

test("medium scales with the viewport, and the safe area moves large", () => {
  const max = detentFrames({ width: 430, height: 932 }, { ...INSETS, top: 62 });
  expect(max.medium.height).toBe(508 + 34);
  expect(max.medium.top).toBe(932 - 8 - 508 - 34);
  expect(max.large.top).toBe(62);
  expect(detentFrames(PHONE, { top: 0, bottom: 0, left: 0, right: 0 }).large.top).toBe(0);
});

test("stops: ordered top first, and medium folds into large when there's no room for it (landscape)", () => {
  expect(both).toEqual([{ name: "large", top: 59 }, { name: "medium", top: M }]);
  expect(stops(frames, ["large"])).toEqual([{ name: "large", top: 59 }]);
  expect(stops(frames, ["medium"])).toEqual([{ name: "medium", top: M }]);
  const land = detentFrames({ width: 844, height: 390 }, { top: 0, bottom: 21, left: 59, right: 59 });
  expect(stops(land, ["medium", "large"])).toEqual([{ name: "large", top: 0 }]);
});

test("settle: a slow drag lands on the nearest detent", () => {
  expect(settle(100, 0, both, { height: 844 })).toBe("large");
  expect(settle(300, 0, both, { height: 844 })).toBe("medium");
  expect(settle(420, 0, both, { height: 844 })).toBe("medium");
  // Just past the middle of the two.
  expect(settle(195, 0, both, { height: 844 })).toBe("large");
  expect(settle(206, 0, both, { height: 844 })).toBe("medium");
});

test("settle: the velocity is projected, so a flick carries to the next detent", () => {
  expect(settle(100, 1.5, both, { height: 844 })).toBe("medium");
  expect(settle(340, -1.5, both, { height: 844 })).toBe("large");
  // An upward flick from below medium never dismisses.
  expect(settle(600, -1.5, both, { height: 844 })).toBe("medium");
});

test("swipe down to dismiss: past 35% of the lowest sheet's height, or a flick from the lowest detent", () => {
  const dist = Math.round((844 - M) * SHEET.dismissFraction);
  expect(SHEET.dismissFraction).toBe(0.35);
  expect(settle(M + dist - 2, 0, both, { height: 844 })).toBe("medium");
  expect(settle(M + dist + 2, 0, both, { height: 844 })).toBe("dismiss");
  expect(settle(356, SHEET.flick, both, { height: 844 })).toBe("dismiss");
  expect(settle(356, SHEET.flick - 0.1, both, { height: 844 })).toBe("medium");
  // A large-only sheet (add-server A, session E): a flick down from large dismisses it.
  const large = stops(frames, ["large"]);
  expect(settle(80, 1.2, large, { height: 844 })).toBe("dismiss");
  expect(settle(80, 0, large, { height: 844 })).toBe("large");
});

test("ask if dirty: a dirty sheet's dismiss is a confirm, and nothing else changes", () => {
  expect(settle(800, 0, both, { height: 844, dirty: true })).toBe("confirm");
  expect(settle(390, 2, both, { height: 844, dirty: true })).toBe("confirm");
  expect(settle(100, 0, both, { height: 844, dirty: true })).toBe("large");
});

test("rubber band past large: resistance grows, it never passes the pull, and it never reaches the top", () => {
  expect(rubberBand(0, 844)).toBe(0);
  const a = rubberBand(50, 844);
  const b = rubberBand(200, 844);
  expect(a).toBeGreaterThan(0);
  expect(a).toBeLessThan(50);
  expect(b).toBeGreaterThan(a);
  expect(b / 200).toBeLessThan(a / 50);
  expect(rubberBand(100000, 844)).toBeLessThan(844);
});

test("dragTop: follows the finger down, rubber-bands up past the highest detent", () => {
  expect(dragTop(M, 100, both, 844)).toBe(M + 100);
  expect(dragTop(M, -200, both, 844)).toBe(M - 200);
  expect(dragTop(59, -60, both, 844)).toBe(59 - rubberBand(60, 844));
  expect(dragTop(59, -60, both, 844)).toBeGreaterThan(0);
  // A medium-only sheet rubber-bands above medium.
  const medium = stops(frames, ["medium"]);
  expect(dragTop(M, -100, medium, 844)).toBe(M - rubberBand(100, 844));
});

test("the dim is full at any detent and fades out as the sheet goes down", () => {
  expect(dimOpacity(59, both, 844)).toBe(1);
  expect(dimOpacity(M, both, 844)).toBe(1);
  expect(dimOpacity(593, both, 844)).toBeCloseTo(0.5, 5);
  expect(dimOpacity(844, both, 844)).toBe(0);
  expect(dimOpacity(2000, both, 844)).toBe(0);
});

const dots = { left: 330, top: 63, right: 374, bottom: 107, width: 44, height: 44 };

test("menu: session C's ⋯ menu hangs 11pt under the button, 14pt from the screen's edge", () => {
  const p = menuPlacement(dots, { width: 254, height: 340 }, PHONE, INSETS);
  expect(p).toEqual({ top: 118, left: 122, maxHeight: null, direction: "down", origin: "top right" });
});

test("menu: a leading button opens left-aligned; one away from the edge lines up with it", () => {
  const back = { left: 16, top: 63, right: 60, bottom: 107, width: 44, height: 44 };
  const p = menuPlacement(back, { width: 254, height: 200 }, PHONE, INSETS);
  expect(p.left).toBe(14);
  expect(p.origin).toBe("top left");
  const chip = { left: 60, top: 300, right: 180, bottom: 330, width: 120, height: 30 };
  expect(menuPlacement(chip, { width: 254, height: 200 }, PHONE, INSETS).left).toBe(60);
  const right = { left: 250, top: 300, right: 330, bottom: 330, width: 80, height: 30 };
  expect(menuPlacement(right, { width: 254, height: 200 }, PHONE, INSETS).left).toBe(330 - 254);
});

test("menu: it opens up when there's no room below, and stays inside the safe area", () => {
  const low = { left: 320, top: 760, right: 364, bottom: 804, width: 44, height: 44 };
  const p = menuPlacement(low, { width: 254, height: 300 }, PHONE, INSETS);
  expect(p.direction).toBe("up");
  expect(p.top).toBe(760 - 11 - 300);
  expect(p.origin).toBe("bottom right");
});

test("menu: clamped 14pt in from the edges and the side insets", () => {
  const edge = { left: 376, top: 63, right: 390, bottom: 107, width: 14, height: 44 };
  expect(menuPlacement(edge, { width: 254, height: 100 }, PHONE, INSETS).left).toBe(390 - 14 - 254);
  const land = { width: 844, height: 390 };
  const ins = { top: 0, bottom: 21, left: 59, right: 59 };
  const nearLeft = { left: 40, top: 20, right: 84, bottom: 64, width: 44, height: 44 };
  expect(menuPlacement(nearLeft, { width: 254, height: 100 }, land, ins).left).toBe(59 + 14);
});

test("menu: too tall for either side, it takes the roomier one and scrolls", () => {
  const mid = { left: 330, top: 400, right: 374, bottom: 444, width: 44, height: 44 };
  const p = menuPlacement(mid, { width: 254, height: 900 }, PHONE, INSETS);
  // Below: 844 − 34 − 8 − 455 = 347. Above: 400 − 11 − 59 − 8 = 322.
  expect(p.direction).toBe("down");
  expect(p.top).toBe(455);
  expect(p.maxHeight).toBe(347);
  const hi = { left: 330, top: 500, right: 374, bottom: 544, width: 44, height: 44 };
  const q = menuPlacement(hi, { width: 254, height: 900 }, PHONE, INSETS);
  expect(q.direction).toBe("up");
  expect(q.top).toBe(59 + 8);
  expect(q.maxHeight).toBe(500 - 11 - 59 - 8);
});
