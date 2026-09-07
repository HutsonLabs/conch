// Pins the editor's git gutter (ui/src/gitGutter.js, the pure half, and the
// CodeMirror state half of ui/src/gitGutterUi.js): unified `git diff -U0`
// text → per-line marks on the NEW side, the buffer edit that reverts one
// change, the debounced / stale-dropping refresh queue, and the StateField
// that keeps marks glued to their lines while the user types between
// refreshes. A wrong walk paints bars on the wrong lines of every dirty file,
// so the hunk arithmetic is pinned line by line — -U0 headers with single-
// line ranges, deletions top / middle / EOF, uneven -/+ runs, renames, CRLF.
import { describe, expect, test } from "bun:test";
import { marksFromDiff, revertChange, createRefreshQueue } from "../src/gitGutter.js";
import {
  gitGutterExtension, setGitMarks, dropGitMark, gitMarksIn, gitMarkAt,
} from "../src/gitGutterUi.js";
import { EditorState } from "../vendor/codemirror/codemirror.js";

const HEADER = "diff --git a/f.txt b/f.txt\nindex 000..111 100644\n--- a/f.txt\n+++ b/f.txt\n";

describe("marksFromDiff", () => {
  test("empty / null diff yields no marks", () => {
    expect(marksFromDiff("")).toEqual([]);
    expect(marksFromDiff(null)).toEqual([]);
    expect(marksFromDiff(undefined)).toEqual([]);
  });

  test("an added run is one added mark per new line, carrying the run", () => {
    const d = HEADER + "@@ -1,0 +2,2 @@\n+two\n+three\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "added", from: 2, to: 3 },
      { line: 3, kind: "added", from: 2, to: 3 },
    ]);
  });

  test("added run with context (-U3 style) still lands on the new-side lines", () => {
    const d = HEADER + "@@ -1,2 +1,4 @@\n one\n+two\n+three\n four\n";
    expect(marksFromDiff(d).map((m) => [m.line, m.kind])).toEqual([[2, "added"], [3, "added"]]);
  });

  test("a - run paired with a + run is modified for the + lines, with the old text", () => {
    const d = HEADER + "@@ -2 +2 @@\n-old\n+new\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "modified", from: 2, to: 2, oldLines: ["old"] },
    ]);
  });

  test("uneven runs: 2 deleted / 1 added is one modified line carrying both old lines", () => {
    const d = HEADER + "@@ -2,2 +2 @@\n-a\n-b\n+c\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "modified", from: 2, to: 2, oldLines: ["a", "b"] },
    ]);
  });

  test("uneven runs: 1 deleted / 3 added is three modified lines sharing the old text", () => {
    const d = HEADER + "@@ -2 +2,3 @@\n-a\n+x\n+y\n+z\n";
    const marks = marksFromDiff(d);
    expect(marks.map((m) => [m.line, m.kind])).toEqual([[2, "modified"], [3, "modified"], [4, "modified"]]);
    for (const m of marks) expect(m).toMatchObject({ from: 2, to: 4, oldLines: ["a"] });
  });

  test("a pure deletion mid-file is one deleted mark on the line after the gap", () => {
    // Old lines 3-4 removed; new line 2 is the last before the gap, so the
    // marker sits on new line 3 (the line that now follows it).
    const d = HEADER + "@@ -3,2 +2,0 @@\n-gone\n-gone too\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 3, kind: "deleted", from: 3, to: 2, oldLines: ["gone", "gone too"] },
    ]);
  });

  test("a deletion at the top of the file marks line 1", () => {
    const d = HEADER + "@@ -1,2 +0,0 @@\n-a\n-b\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 1, kind: "deleted", from: 1, to: 0, oldLines: ["a", "b"] },
    ]);
  });

  test("a deletion at EOF clamps onto the last line with atEnd", () => {
    // New file has 4 lines; old lines 5-6 were removed after the last one.
    const d = HEADER + "@@ -5,2 +4,0 @@\n-e\n-f\n";
    expect(marksFromDiff(d, { lines: 4 })).toEqual([
      { line: 4, kind: "deleted", from: 5, to: 4, oldLines: ["e", "f"], atEnd: true },
    ]);
    // Without a line count nothing can be clamped: the line after the gap.
    expect(marksFromDiff(d)).toEqual([
      { line: 5, kind: "deleted", from: 5, to: 4, oldLines: ["e", "f"] },
    ]);
  });

  test("EOF deletion in a buffer whose last line is empty (trailing newline) is not clamped", () => {
    // "a\nb\n" is 3 CodeMirror lines (the third empty): line 3 exists, and the
    // triangle on its top edge is the bottom edge of line 2 — exactly right.
    const d = HEADER + "@@ -3 +2,0 @@\n-c\n";
    expect(marksFromDiff(d, { lines: 3 })).toEqual([
      { line: 3, kind: "deleted", from: 3, to: 2, oldLines: ["c"] },
    ]);
  });

  test("\\ No newline at end of file markers are ignored", () => {
    const d = HEADER + "@@ -3 +3 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 3, kind: "modified", from: 3, to: 3, oldLines: ["old"] },
    ]);
  });

  test("multiple hunks keep their own new-side offsets", () => {
    const d = HEADER
      + "@@ -1 +1 @@\n-a\n+A\n"
      + "@@ -4,0 +5,2 @@\n+p\n+q\n"
      + "@@ -9,3 +11,0 @@\n-x\n-y\n-z\n";
    expect(marksFromDiff(d).map((m) => [m.line, m.kind])).toEqual([
      [1, "modified"], [5, "added"], [6, "added"], [12, "deleted"],
    ]);
  });

  test("-U0 single-line range headers parse (no ,count on either side)", () => {
    expect(marksFromDiff(HEADER + "@@ -3 +3,2 @@\n-o\n+n1\n+n2\n").map((m) => m.line)).toEqual([3, 4]);
    expect(marksFromDiff(HEADER + "@@ -3 +3 @@\n-o\n+n\n").map((m) => m.line)).toEqual([3]);
    expect(marksFromDiff(HEADER + "@@ -3,0 +4 @@\n+n\n").map((m) => m.line)).toEqual([4]);
  });

  test("a hunk header with a function context suffix still parses", () => {
    const d = HEADER + "@@ -10,2 +10,3 @@ function f() {\n a();\n+b();\n c();\n";
    expect(marksFromDiff(d)).toEqual([{ line: 11, kind: "added", from: 11, to: 11 }]);
  });

  test("a rename header (similarity index / rename from / rename to) is not a hunk", () => {
    const d = [
      "diff --git a/old.js b/new.js",
      "similarity index 90%",
      "rename from old.js",
      "rename to new.js",
      "index 111..222 100644",
      "--- a/old.js",
      "+++ b/new.js",
      "@@ -2 +2 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "modified", from: 2, to: 2, oldLines: ["x"] },
    ]);
  });

  test("CRLF diff text (remote git on a CRLF checkout) parses like LF, old text without \\r", () => {
    const d = (HEADER + "@@ -2 +2,2 @@\n-old\n+new\n+more\n").replace(/\n/g, "\r\n");
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "modified", from: 2, to: 3, oldLines: ["old"] },
      { line: 3, kind: "modified", from: 2, to: 3, oldLines: ["old"] },
    ]);
  });

  test("a -/+ pair separated by context is a deletion and an addition, not modified", () => {
    const d = HEADER + "@@ -2,3 +2,3 @@\n-a\n ctx\n+b\n";
    expect(marksFromDiff(d)).toEqual([
      { line: 2, kind: "deleted", from: 2, to: 1, oldLines: ["a"] },
      { line: 3, kind: "added", from: 3, to: 3 },
    ]);
  });
});

describe("revertChange", () => {
  const doc = (text) => EditorState.create({ doc: text }).doc;
  const apply = (text, mark) => {
    const st = EditorState.create({ doc: text });
    return st.update({ changes: revertChange(mark, st.doc) }).state.doc.toString();
  };

  test("added run: the new lines go, including their newline", () => {
    const mark = { line: 2, kind: "added", from: 2, to: 3 };
    expect(apply("a\nb\nc\nd\n", mark)).toBe("a\nd\n");
  });

  test("added run through the last line eats the preceding newline instead", () => {
    const mark = { line: 3, kind: "added", from: 3, to: 3 };
    expect(apply("a\nb\nc", mark)).toBe("a\nb");
  });

  test("modified run: new lines replaced by the old ones (counts may differ)", () => {
    const mark = { line: 2, kind: "modified", from: 2, to: 2, oldLines: ["x", "y"] };
    expect(apply("a\nb\nc\n", mark)).toBe("a\nx\ny\nc\n");
  });

  test("deleted mid-file: old lines reinserted before the marked line", () => {
    const mark = { line: 2, kind: "deleted", from: 2, to: 1, oldLines: ["gone"] };
    expect(apply("a\nb\n", mark)).toBe("a\ngone\nb\n");
  });

  test("deleted at EOF (no trailing newline): old lines appended after the last line", () => {
    const mark = { line: 2, kind: "deleted", from: 3, to: 2, oldLines: ["c"], atEnd: true };
    expect(apply("a\nb", mark)).toBe("a\nb\nc");
  });

  test("deleted at EOF with a trailing newline inserts before the empty last line", () => {
    const mark = { line: 3, kind: "deleted", from: 3, to: 2, oldLines: ["c"] };
    expect(apply("a\nb\n", mark)).toBe("a\nb\nc\n");
  });

  test("a mark whose lines no longer exist yields no change", () => {
    const mark = { line: 9, kind: "added", from: 9, to: 10 };
    expect(revertChange(mark, doc("a\nb"))).toBeNull();
  });
});

describe("createRefreshQueue", () => {
  const tick = (ms) => new Promise((r) => setTimeout(r, ms));

  test("schedule() coalesces a burst into one fetch after the debounce", async () => {
    let key = { path: "/r/a.js" };
    const fetched = [];
    const applied = [];
    const q = createRefreshQueue({
      current: () => key,
      fetch: async (k) => { fetched.push(k.path); return "diff"; },
      apply: (text) => applied.push(text),
      debounceMs: 20,
    });
    q.schedule(); q.schedule(); q.schedule();
    expect(fetched).toEqual([]);
    await tick(40);
    expect(fetched).toEqual(["/r/a.js"]);
    expect(applied).toEqual(["diff"]);
  });

  test("a response for a file the pane has left is dropped", async () => {
    let key = { path: "/r/a.js" };
    const applied = [];
    let release;
    const q = createRefreshQueue({
      current: () => key,
      fetch: () => new Promise((r) => { release = r; }),
      apply: (text) => applied.push(text),
    });
    q.refresh();
    key = { path: "/r/b.js" }; // the pane moved on mid-flight
    release("stale");
    await tick(0);
    expect(applied).toEqual([]);
  });

  test("clear() applies null at once and invalidates the flight", async () => {
    const key = { path: "/r/a.js" };
    const applied = [];
    let release;
    const q = createRefreshQueue({
      current: () => key,
      fetch: () => new Promise((r) => { release = r; }),
      apply: (text) => applied.push(text),
      debounceMs: 10,
    });
    q.schedule();
    q.refresh();
    q.clear();
    expect(applied).toEqual([null]);
    release("late");
    await tick(30);
    expect(applied).toEqual([null]); // neither the flight nor the timer landed
  });

  test("no current file applies null without fetching", async () => {
    let fetched = 0;
    const applied = [];
    const q = createRefreshQueue({
      current: () => null,
      fetch: async () => { fetched++; return ""; },
      apply: (t) => applied.push(t),
    });
    await q.refresh();
    expect(fetched).toBe(0);
    expect(applied).toEqual([null]);
  });

  test("a failed fetch keeps the last-good marks (apply not called)", async () => {
    const applied = [];
    const q = createRefreshQueue({
      current: () => ({ path: "/r/a.js" }),
      fetch: async () => { throw new Error("index.lock"); },
      apply: (t) => applied.push(t),
    });
    await q.refresh();
    expect(applied).toEqual([]);
  });

  test("the newest refresh wins when two overlap", async () => {
    const applied = [];
    const releases = [];
    const q = createRefreshQueue({
      current: () => ({ path: "/r/a.js" }),
      fetch: () => new Promise((r) => releases.push(r)),
      apply: (t) => applied.push(t),
    });
    q.refresh();
    q.refresh();
    releases[0]("first");
    await tick(0);
    expect(applied).toEqual([]); // superseded before it landed
    releases[1]("second");
    await tick(0);
    expect(applied).toEqual(["second"]);
  });
});

describe("gitGutter state field", () => {
  const marks = [
    { line: 2, kind: "modified", from: 2, to: 2, oldLines: ["old"] },
    { line: 4, kind: "added", from: 4, to: 4 },
  ];
  const state = (doc) => EditorState.create({ doc, extensions: gitGutterExtension() });
  const lines = (st) => gitMarksIn(st).map((m) => [m.line, m.kind]);

  test("setGitMarks installs marks keyed by line", () => {
    const st = state("a\nb\nc\nd\ne").update({ effects: setGitMarks.of(marks) }).state;
    expect(lines(st)).toEqual([[2, "modified"], [4, "added"]]);
    expect(gitMarkAt(st, 2)).toMatchObject({ kind: "modified", oldLines: ["old"] });
    expect(gitMarkAt(st, 3)).toBeNull();
  });

  test("marks ride their lines through edits above them", () => {
    let st = state("a\nb\nc\nd\ne").update({ effects: setGitMarks.of(marks) }).state;
    st = st.update({ changes: { from: 0, insert: "new\nnew\n" } }).state;
    expect(lines(st)).toEqual([[4, "modified"], [6, "added"]]);
    expect(gitMarkAt(st, 4)).toMatchObject({ kind: "modified" });
  });

  test("typing inside a marked line keeps its mark", () => {
    let st = state("a\nb\nc\nd\ne").update({ effects: setGitMarks.of(marks) }).state;
    st = st.update({ changes: { from: 3, insert: "bb" } }).state; // inside line 2
    expect(lines(st)).toEqual([[2, "modified"], [4, "added"]]);
  });

  test("setGitMarks(null) clears, and dropGitMark removes just one", () => {
    let st = state("a\nb\nc\nd\ne").update({ effects: setGitMarks.of(marks) }).state;
    st = st.update({ effects: dropGitMark.of(gitMarkAt(st, 2)) }).state;
    expect(lines(st)).toEqual([[4, "added"]]);
    st = st.update({ effects: setGitMarks.of(null) }).state;
    expect(lines(st)).toEqual([]);
  });

  test("marks past the end of the buffer are dropped rather than thrown", () => {
    const st = state("a\nb").update({
      effects: setGitMarks.of([{ line: 7, kind: "added", from: 7, to: 7 }]),
    }).state;
    expect(lines(st)).toEqual([]);
  });
});
