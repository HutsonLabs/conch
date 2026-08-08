// Pins the hunk-level diff helpers (ui/src/gitHunks.js): unified-diff parsing,
// minimal single-hunk patch construction (what git_stage_hunk applies), the
// -/+ run pairing, and the intra-line word diff.
import { test, expect } from "bun:test";
import {
  parseUnifiedDiff, buildHunkPatch, pairChanges, wordTokens, wordDiffParts,
} from "../src/gitHunks.js";

const DIFF = [
  "diff --git a/src/a.js b/src/a.js",
  "index 1111111..2222222 100644",
  "--- a/src/a.js",
  "+++ b/src/a.js",
  "@@ -1,3 +1,3 @@",
  " const x = 1;",
  "-const y = 2;",
  "+const y = 3;",
  " done();",
  "@@ -10,2 +10,3 @@ function f() {",
  " a();",
  "+b();",
  " c();",
  "",
].join("\n");

test("parseUnifiedDiff splits files and hunks", () => {
  const files = parseUnifiedDiff(DIFF);
  expect(files.length).toBe(1);
  expect(files[0].header).toEqual([
    "diff --git a/src/a.js b/src/a.js",
    "index 1111111..2222222 100644",
    "--- a/src/a.js",
    "+++ b/src/a.js",
  ]);
  expect(files[0].hunks.length).toBe(2);
  expect(files[0].hunks[0].header).toBe("@@ -1,3 +1,3 @@");
  expect(files[0].hunks[0].lines).toEqual([
    " const x = 1;", "-const y = 2;", "+const y = 3;", " done();",
  ]);
  expect(files[0].hunks[1].header).toBe("@@ -10,2 +10,3 @@ function f() {");
});

test("parseUnifiedDiff handles multiple files and no-newline markers", () => {
  const text = [
    "diff --git a/x b/x",
    "--- a/x",
    "+++ b/x",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "\\ No newline at end of file",
    "diff --git a/y b/y",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/y",
    "@@ -0,0 +1 @@",
    "+hello",
  ].join("\n");
  const files = parseUnifiedDiff(text);
  expect(files.length).toBe(2);
  expect(files[0].hunks[0].lines).toEqual(["-old", "+new", "\\ No newline at end of file"]);
  expect(files[1].header[1]).toBe("new file mode 100644");
  expect(files[1].hunks[0].lines).toEqual(["+hello"]);
});

test("parseUnifiedDiff of empty text yields no files", () => {
  expect(parseUnifiedDiff("")).toEqual([]);
  expect(parseUnifiedDiff(null)).toEqual([]);
});

test("buildHunkPatch = file headers + that hunk, newline-terminated", () => {
  const files = parseUnifiedDiff(DIFF);
  const patch = buildHunkPatch(files[0], files[0].hunks[1]);
  expect(patch).toBe([
    "diff --git a/src/a.js b/src/a.js",
    "index 1111111..2222222 100644",
    "--- a/src/a.js",
    "+++ b/src/a.js",
    "@@ -10,2 +10,3 @@ function f() {",
    " a();",
    "+b();",
    " c();",
    "",
  ].join("\n"));
  expect(patch.endsWith("\n")).toBe(true);
  // The other hunk is not in the patch.
  expect(patch.includes("const y")).toBe(false);
});

test("pairChanges pairs adjacent -/+ runs positionally", () => {
  const lines = [" ctx", "-a", "-b", "+A", "+B", "+C", " ctx", "-x", " ctx", "+y"];
  // -a/-b pair with +A/+B (min of 2 and 3); the lone -x and the lone +y are
  // separated by context, so neither pairs.
  expect(pairChanges(lines)).toEqual([[1, 3], [2, 4]]);
});

test("wordTokens groups identifiers, whitespace, punctuation", () => {
  expect(wordTokens("foo.bar = 12;")).toEqual(["foo", ".", "bar", " ", "=", " ", "12", ";"]);
  expect(wordTokens("")).toEqual([]);
});

test("wordDiffParts marks only the changed tokens", () => {
  const p = wordDiffParts("const y = 2;", "const y = 3;");
  expect(p.del).toEqual([
    { text: "const y = ", changed: false },
    { text: "2", changed: true },
    { text: ";", changed: false },
  ]);
  expect(p.add).toEqual([
    { text: "const y = ", changed: false },
    { text: "3", changed: true },
    { text: ";", changed: false },
  ]);
});

test("wordDiffParts returns null when lines share no substance", () => {
  expect(wordDiffParts("alpha beta", "gamma delta")).toBe(null);
  // Whitespace-only commonality doesn't count.
  expect(wordDiffParts("aa bb", "cc dd")).toBe(null);
});

test("wordDiffParts caps very long lines", () => {
  const long = "x".repeat(600);
  expect(wordDiffParts(long, long + "y", 500)).toBe(null);
});
