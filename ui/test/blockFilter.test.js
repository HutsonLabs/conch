// Pins the block output filter's matching (ui/src/blockFilter.js): rows to
// logical lines, the find bar's toggles plus invert, the cap on what's drawn,
// the count label and hit splitting.
import { test, expect } from "bun:test";
import { logicalLines, textLines, filterLines, countLabel, splitHits, MAX_SHOWN } from "../src/blockFilter.js";

const rows = (...t) => t.map((x) => (typeof x === "string" ? { text: x, wrapped: false } : x));

test("wrapped rows join the line they continue, which keeps its first row", () => {
  const lines = logicalLines(rows("one", "a long li", { text: "ne wrapped", wrapped: true }, "three"), 40);
  expect(lines).toEqual([
    { text: "one", row: 40 },
    { text: "a long line wrapped", row: 41 },
    { text: "three", row: 43 },
  ]);
});

test("trailing blank rows are not lines", () => {
  expect(logicalLines(rows("x", "", "  "), 0)).toEqual([{ text: "x", row: 0 }]);
});

test("exact text has lines but no rows", () => {
  expect(textLines("a\nb")).toEqual([{ text: "a", row: null }, { text: "b", row: null }]);
});

const OUT = logicalLines(rows(
  "test a ... ok",
  "test b ... FAILED",
  "test c ... ok",
  "thread 'b' panicked at src/x.rs:4",
  "test result: FAILED. 2 passed; 1 failed",
), 100);

test("a plain query matches case-insensitively and marks every hit", () => {
  const r = filterLines(OUT, "failed");
  expect(r.count).toBe(2);
  expect(r.total).toBe(5);
  expect(r.matches.map((m) => [m.i, m.row])).toEqual([[1, 101], [4, 104]]);
  expect(r.matches[1].hits).toEqual([[13, 19], [33, 39]]);
});

test("match case, whole word and regex are the find bar's", () => {
  expect(filterLines(OUT, "failed", { caseSensitive: true }).count).toBe(1);
  expect(filterLines(OUT, "ok", { wholeWord: true }).count).toBe(2);
  expect(filterLines(OUT, "test [ab] ", { regex: true }).count).toBe(2);
});

test("invert keeps the lines that don't match, with no hits to mark", () => {
  const r = filterLines(OUT, "ok", { invert: true });
  expect(r.matches.map((m) => m.i)).toEqual([1, 3, 4]);
  expect(r.matches.every((m) => m.hits.length === 0)).toBe(true);
});

test("an empty query matches nothing; a bad regex is an error, not a throw", () => {
  expect(filterLines(OUT, "")).toMatchObject({ count: 0, matches: [], error: null });
  expect(filterLines(OUT, "(", { regex: true }).error).toBeTruthy();
});

test("a zero-width pattern doesn't loop", () => {
  const r = filterLines(OUT, "^|ok", { regex: true });
  expect(r.count).toBe(2);
});

test("every match is counted, only the first MAX_SHOWN drawn", () => {
  const many = logicalLines(rows(...Array.from({ length: MAX_SHOWN + 20 }, (_, i) => `line ${i}`)));
  const r = filterLines(many, "line");
  expect(r.count).toBe(MAX_SHOWN + 20);
  expect(r.matches.length).toBe(MAX_SHOWN);
  expect(countLabel(r)).toBe(`${MAX_SHOWN + 20} of ${MAX_SHOWN + 20} lines (first ${MAX_SHOWN} shown)`);
});

test("the count label", () => {
  expect(countLabel(filterLines(OUT, "failed"))).toBe("2 of 5 lines");
  expect(countLabel(filterLines(OUT, "zzz"))).toBe("no match in 5 lines");
  expect(countLabel({ count: 1, total: 1, matches: [{}] })).toBe("1 of 1 line");
});

test("hits split a line into runs", () => {
  expect(splitHits("a FAILED b", [[2, 8]])).toEqual([
    { text: "a ", hit: false }, { text: "FAILED", hit: true }, { text: " b", hit: false },
  ]);
  expect(splitHits("", [])).toEqual([{ text: "", hit: false }]);
});
