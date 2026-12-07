// Pins the editor minimap's arithmetic (ui/src/minimap.js) and the terminal
// ligature joiner's ranges (ui/src/termLigatures.js) — the two halves of #10
// that need no DOM.
import { test, expect } from "bun:test";
import { layout, lineAtY, scrollFor, inkRuns, LINE_PX } from "../src/minimap.js";
import { ligatureRanges, setLigatures, LIGATURES } from "../src/termLigatures.js";
import { DEFAULTS } from "../src/settings.js";

// --- minimap ---

test("the minimap ships off: a missing setting means no strip", () => {
  expect(DEFAULTS.editorMinimap).toBe(false);
});

test("a file that fits is drawn whole from the top, the box where the viewport is", () => {
  // 100 lines, 2px each = 200px on a 600px strip; 20px lines in the editor.
  const l = layout({ lines: 100, height: 600, scrollTop: 400, scrollHeight: 2000, clientHeight: 500 });
  expect(l.first).toBe(1);
  expect(l.offset).toBe(0);
  expect(l.box).toEqual({ top: 40, height: 50 });
});

test("a long file scrolls the strip in proportion: top at the top, bottom at the bottom", () => {
  const geo = { lines: 5000, height: 600, scrollHeight: 100_000, clientHeight: 500 };
  const top = layout({ ...geo, scrollTop: 0 });
  expect(top.first).toBe(1);
  expect(top.box.top).toBe(0);
  const end = layout({ ...geo, scrollTop: 99_500 });
  expect(end.offset).toBe(5000 * LINE_PX - 600);
  expect(end.box.top + end.box.height).toBe(600);
  const mid = layout({ ...geo, scrollTop: 49_750 });
  expect(mid.first).toBeGreaterThan(1);
  expect(mid.box.top).toBeGreaterThan(0);
  expect(mid.box.top + mid.box.height).toBeLessThan(600);
});

test("the box is never thinner than two lines, nor taller than the strip", () => {
  expect(layout({ lines: 1000, height: 600, scrollTop: 0, scrollHeight: 2e6, clientHeight: 500 }).box.height).toBe(4);
  expect(layout({ lines: 10, height: 600, scrollTop: 0, scrollHeight: 200, clientHeight: 500 }).box.height).toBeLessThanOrEqual(600);
});

test("a y on the strip is a document line, clamped", () => {
  const l = { offset: 100 };
  expect(lineAtY(0, l, 5000)).toBe(51);
  expect(lineAtY(3, l, 5000)).toBe(52);
  expect(lineAtY(-500, l, 5000)).toBe(1);
  expect(lineAtY(1e6, l, 5000)).toBe(5000);
});

test("a picked line scrolls to the middle of the editor, within the scroll range", () => {
  expect(scrollFor({ lineTop: 1000, clientHeight: 400, scrollHeight: 5000 })).toBe(800);
  expect(scrollFor({ lineTop: 50, clientHeight: 400, scrollHeight: 5000 })).toBe(0);
  expect(scrollFor({ lineTop: 4990, clientHeight: 400, scrollHeight: 5000 })).toBe(4600);
});

test("ink is the runs of non-space columns, tabs expanded, cut at the strip's width", () => {
  expect(inkRuns("  let x = 1;")).toEqual([[2, 5], [6, 7], [8, 9], [10, 12]]);
  expect(inkRuns("\tif", 4)).toEqual([[4, 6]]);
  expect(inkRuns("a\tb", 4)).toEqual([[0, 1], [4, 5]]);
  expect(inkRuns("")).toEqual([]);
  expect(inkRuns("x".repeat(500), 4, 100)).toEqual([[0, 100]]);
});

// --- terminal ligatures ---

test("operator runs that are a ligature join; anything else stays cells", () => {
  expect(ligatureRanges("a => b")).toEqual([[2, 4]]);
  expect(ligatureRanges("x != y && z")).toEqual([[2, 4], [7, 9]]);
  expect(ligatureRanges("std::io::Result")).toEqual([[3, 5], [7, 9]]);
  expect(ligatureRanges("<!-- c -->")).toEqual([[0, 4], [7, 10]]);
  // A rule of equals signs is not a ligature and a leftover.
  expect(ligatureRanges("=========")).toEqual([]);
  // Nor is a lone operator, or plain text.
  expect(ligatureRanges("a = b")).toEqual([]);
  expect(ligatureRanges("hello")).toEqual([]);
  expect(ligatureRanges("")).toEqual([]);
});

test("every listed sequence joins on its own", () => {
  for (const s of LIGATURES) expect([s, ligatureRanges(` ${s} `)]).toEqual([s, [[1, 1 + s.length]]]);
});

test("setLigatures registers one joiner, takes it back off, and refreshes each time", () => {
  const calls = [];
  const term = {
    rows: 24,
    registerCharacterJoiner: (fn) => (calls.push(["reg", fn === ligatureRanges]), 7),
    deregisterCharacterJoiner: (id) => calls.push(["dereg", id]),
    refresh: (a, b) => calls.push(["refresh", a, b]),
  };
  const pane = {};
  setLigatures(term, pane, true);
  setLigatures(term, pane, true); // already on
  expect(pane.ligJoiner).toBe(7);
  setLigatures(term, pane, false);
  setLigatures(term, pane, false); // already off
  expect(pane.ligJoiner).toBe(null);
  expect(calls).toEqual([["reg", true], ["refresh", 0, 23], ["dereg", 7], ["refresh", 0, 23]]);
});
