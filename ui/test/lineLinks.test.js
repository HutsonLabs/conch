// Links to a terminal line (ui/src/lineLinks.js, #25):
// termhut://pane/<id>?line=<n>, built and read back, and where such a line
// is in a pane's buffer once scrollback has trimmed some of it away.
import { test, expect } from "bun:test";
import { buildLineLink, parseLineLink, lineAt, resolveLine, trimTracker } from "../src/lineLinks.js";

const PANE = "sh_lx2k9a7q3f";

test("a link names the pane and the 1-based line, and reads back", () => {
  const url = buildLineLink(PANE, 42);
  expect(url).toBe(`termhut://pane/${PANE}?line=42`);
  expect(parseLineLink(url)).toEqual({ pane: PANE, line: 42 });
  expect(parseLineLink(buildLineLink(PANE, 1))).toEqual({ pane: PANE, line: 1 });
  // Spelled a little differently, it is the same link.
  expect(parseLineLink(` termhut://pane/${PANE}/?line=7&x=1 `)).toEqual({ pane: PANE, line: 7 });
});

test("only a pane key and a positive whole line make a link", () => {
  expect(buildLineLink("t1", 3)).toBeNull();
  expect(buildLineLink(PANE, 0)).toBeNull();
  expect(buildLineLink(PANE, 2.5)).toBeNull();
  expect(buildLineLink(PANE, -1)).toBeNull();
  for (const bad of [
    "",
    "not a url",
    `termhut://pane/${PANE}`,
    `termhut://pane/${PANE}?line=`,
    `termhut://pane/${PANE}?line=0`,
    `termhut://pane/${PANE}?line=-3`,
    `termhut://pane/${PANE}?line=1e3`,
    `termhut://pane/${PANE}?line=99999999999999999999`,
    "termhut://pane/?line=3",
    "termhut://pane/sh_BAD!?line=3",
    `termhut://pane/${PANE}/extra?line=3`,
    `termhut://clone/${PANE}?line=3`,
    `https://pane/${PANE}?line=3`,
    null,
    undefined,
  ]) {
    expect(parseLineLink(bad)).toBeNull();
  }
});

test("a buffer row's absolute line counts what scrollback trimmed", () => {
  expect(lineAt(0, 0)).toBe(1);
  expect(lineAt(9, 0)).toBe(10);
  expect(lineAt(0, 500)).toBe(501);
});

test("a line still in the buffer scrolls to the middle of the viewport", () => {
  // 100 rows of buffer, 20 on screen, nothing trimmed.
  expect(resolveLine(50, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 49, top: 39, clipped: null });
  // Near the top or bottom the viewport stops at the buffer's edge.
  expect(resolveLine(1, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: null });
  expect(resolveLine(100, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 99, top: 80, clipped: null });
  // A buffer shorter than the screen never scrolls.
  expect(resolveLine(3, { trimmed: 0, length: 5, rows: 20 })).toEqual({ row: 2, top: 0, clipped: null });
  // Trimmed lines shift where an absolute line sits.
  expect(resolveLine(1050, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 49, top: 39, clipped: null });
});

test("a line trimmed away goes to the top, one not written yet to the bottom", () => {
  expect(resolveLine(10, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: "trimmed" });
  expect(resolveLine(1000, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: "trimmed" });
  expect(resolveLine(5000, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 99, top: 80, clipped: "past" });
});

test("the trim tracker reads trimming off an anchor line as it moves up", () => {
  const t = trimTracker();
  expect(t.trimmed).toBe(0);
  expect(t.observe(null)).toBe(true); // nothing anchored yet: anchor one
  t.anchor(30); // absolute line 30 (0-based)
  expect(t.observe(30)).toBe(false);
  expect(t.trimmed).toBe(0);
  // The buffer filled and 12 lines went off the top: the anchor moved up.
  t.observe(18);
  expect(t.trimmed).toBe(12);
  // Re-anchored at the cursor's row, the count carries on.
  t.anchor(40); // row 40 now is absolute 52
  t.observe(35);
  expect(t.trimmed).toBe(17);
  // The anchor itself trimmed (a burst bigger than the scrollback): at least
  // everything up to it is gone, and a fresh anchor is wanted.
  expect(t.observe(-1)).toBe(true);
  expect(t.trimmed).toBe(53);
  // Never counts backwards.
  t.anchor(0);
  t.observe(0);
  expect(t.trimmed).toBe(53);
  // A fresh shell's buffer starts over.
  t.reset();
  expect(t.trimmed).toBe(0);
  expect(t.observe(null)).toBe(true);
});

test("the tracker asks for a new anchor once the old one nears the top", () => {
  const t = trimTracker();
  t.anchor(100);
  expect(t.observe(100, 24)).toBe(false);
  expect(t.observe(30, 24)).toBe(false);
  expect(t.observe(23, 24)).toBe(true);
});
