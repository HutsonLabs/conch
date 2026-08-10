// The references panel's pure half (ui/src/refs.js): grouping the server's
// flat location list, preview lines, and the highlighted span within one.
import { test, expect } from "bun:test";
import { groupReferences, previewLine, hitRange, refsSummary } from "../src/refs.js";

const at = (path, line, character, endCharacter = character + 3) =>
  ({ path, line, character, endLine: line, endCharacter });

test("groups by file, files alphabetical and hits in document order", () => {
  const groups = groupReferences([
    at("/b.ts", 9, 4),
    at("/a.ts", 5, 0),
    at("/b.ts", 2, 1),
    at("/a.ts", 5, 8),
  ]);
  expect(groups.map((g) => g.path)).toEqual(["/a.ts", "/b.ts"]);
  expect(groups[0].hits.map((h) => [h.line, h.character])).toEqual([[5, 0], [5, 8]]);
  expect(groups[1].hits.map((h) => h.line)).toEqual([2, 9]);
});

test("hits carry a flat index in the order the panel walks them", () => {
  const groups = groupReferences([at("/b.ts", 0, 0), at("/a.ts", 1, 0), at("/a.ts", 0, 0)]);
  expect(groups.flatMap((g) => g.hits.map((h) => h.index))).toEqual([0, 1, 2]);
  expect(groups[0].hits[0].line).toBe(0); // /a.ts line 0 is first overall
});

test("locations without a path are ignored", () => {
  expect(groupReferences([{ line: 1 }, null, at("/a.ts", 0, 0)]).length).toBe(1);
  expect(groupReferences(undefined)).toEqual([]);
});

// --- previewLine -----------------------------------------------------------

const TEXT = "first\n  second line   \nthird\n";

test("previewLine returns the line, trimmed of trailing whitespace", () => {
  expect(previewLine(TEXT, 1)).toBe("  second line");
});

test("previewLine is empty past the end of the file", () => {
  expect(previewLine(TEXT, 99)).toBe("");
  expect(previewLine(undefined, 0)).toBe("");
});

test("previewLine caps a very long line", () => {
  expect(previewLine("x".repeat(5000), 0, 40).length).toBe(40);
});

// --- hitRange --------------------------------------------------------------

test("hitRange is the matched span within the line", () => {
  expect(hitRange(at("/a.ts", 0, 2, 7), "  needle here")).toEqual([2, 7]);
});

test("hitRange clamps to the line it is highlighting", () => {
  expect(hitRange(at("/a.ts", 0, 40, 60), "short")).toEqual([5, 5]);
  expect(hitRange(at("/a.ts", 0, 1, 99), "short")).toEqual([1, 5]);
});

test("a multi-line location highlights to end of line", () => {
  const hit = { line: 3, character: 4, endLine: 7, endCharacter: 2 };
  expect(hitRange(hit, "some text here")).toEqual([4, 14]);
});

// --- refsSummary -----------------------------------------------------------

test("refsSummary counts references and files", () => {
  const groups = groupReferences([at("/a.ts", 0, 0), at("/a.ts", 1, 0), at("/b.ts", 0, 0)]);
  expect(refsSummary("thing", groups)).toBe("3 references to “thing” in 2 files");
  expect(refsSummary("thing", groupReferences([at("/a.ts", 0, 0)])))
    .toBe("1 reference to “thing” in 1 file");
  expect(refsSummary("thing", [])).toBe("no references to “thing”");
});
