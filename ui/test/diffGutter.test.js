// diffGutterRanges (ui/src/diff.js): unified `git diff` text → the line
// ranges the editor's gutter change markers paint (#61). Getting the walk
// wrong paints bars on the wrong lines for every dirty file, so the hunk
// arithmetic is pinned here — context lines, multi-hunk offsets, deletions
// (top / middle / end), and `\ No newline` markers.
import { describe, expect, test } from "bun:test";
import { diffGutterRanges } from "../src/diff.js";

const HEADER = "diff --git a/f.txt b/f.txt\nindex 000..111 100644\n--- a/f.txt\n+++ b/f.txt\n";

describe("diffGutterRanges", () => {
  test("empty / whitespace diff yields no ranges", () => {
    expect(diffGutterRanges("")).toEqual({ added: [], modified: [], deleted: [] });
    expect(diffGutterRanges(null)).toEqual({ added: [], modified: [], deleted: [] });
  });

  test("pure addition run between context lines", () => {
    const d = HEADER + "@@ -1,2 +1,4 @@\n one\n+two\n+three\n four\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [{ from: 2, to: 3 }],
      modified: [],
      deleted: [],
    });
  });

  test("whole-file addition (old side -0,0) is one added range", () => {
    const d = HEADER + "@@ -0,0 +1,3 @@\n+a\n+b\n+c\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [{ from: 1, to: 3 }],
      modified: [],
      deleted: [],
    });
  });

  test("replaced lines (- then +) are modified, not added", () => {
    const d = HEADER + "@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n ctx\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [],
      modified: [{ from: 2, to: 2 }],
      deleted: [],
    });
  });

  test("uneven replacement (2 deleted, 1 added) is still modified", () => {
    const d = HEADER + "@@ -1,4 +1,3 @@\n ctx\n-a\n-b\n+c\n ctx\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [],
      modified: [{ from: 2, to: 2 }],
      deleted: [],
    });
  });

  test("pure deletion mid-file marks the gap after the preceding line", () => {
    // Lines 3-4 of the old file removed; new file's line 2 is the last one
    // before the gap.
    const d = HEADER + "@@ -2,3 +2,1 @@\n keep\n-gone\n-gone too\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [],
      modified: [],
      deleted: [2],
    });
  });

  test("zero-count new side (+c,0) marks the gap after line c", () => {
    const d = HEADER + "@@ -3,2 +2,0 @@\n-gone\n-gone too\n";
    expect(diffGutterRanges(d)).toEqual({ added: [], modified: [], deleted: [2] });
  });

  test("deletion at the top of the file lands on 0 (before line 1)", () => {
    const d = HEADER + "@@ -1,2 +0,0 @@\n-first\n-second\n";
    expect(diffGutterRanges(d)).toEqual({ added: [], modified: [], deleted: [0] });
  });

  test("multi-hunk: later hunks use their own +c start, kinds kept apart", () => {
    const d = HEADER +
      "@@ -1,2 +1,3 @@\n ctx\n+added\n ctx\n" +
      "@@ -10,3 +11,3 @@\n ctx\n-old\n+new\n ctx\n" +
      "@@ -20,2 +21,1 @@\n keep\n-dropped\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [{ from: 2, to: 2 }],
      modified: [{ from: 12, to: 12 }],
      deleted: [21],
    });
  });

  test("no-newline markers don't advance the walk or split runs", () => {
    const d = HEADER +
      "@@ -1,2 +1,2 @@\n ctx\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [],
      modified: [{ from: 2, to: 2 }],
      deleted: [],
    });
  });

  test("hunk headers without counts default to 1", () => {
    const d = HEADER + "@@ -1 +1 @@\n-old\n+new\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [],
      modified: [{ from: 1, to: 1 }],
      deleted: [],
    });
  });

  test("a run ending at the hunk's end still flushes", () => {
    const d = HEADER + "@@ -1,1 +1,2 @@\n ctx\n+tail";
    expect(diffGutterRanges(d)).toEqual({
      added: [{ from: 2, to: 2 }],
      modified: [],
      deleted: [],
    });
  });

  test("file headers between hunks (multi-file diff) end the previous hunk", () => {
    const d = HEADER + "@@ -1,1 +1,2 @@\n ctx\n+one\n" +
      "diff --git a/g.txt b/g.txt\n--- a/g.txt\n+++ b/g.txt\n@@ -1,1 +1,2 @@\n ctx\n+two\n";
    expect(diffGutterRanges(d)).toEqual({
      added: [{ from: 2, to: 2 }, { from: 2, to: 2 }],
      modified: [],
      deleted: [],
    });
  });
});
