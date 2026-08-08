// Pins the tree filter's name matching and the bare-letter type-ahead
// (ui/src/treeFilter.js): substring beats subsequence, prefixes beat interior
// hits, type-ahead cycles forward with wraparound, and ancestor expansion
// enumerates shallowest-first.
import { test, expect } from "bun:test";
import { filterMatch, typeAheadIndex, ancestorDirs } from "../src/treeFilter.js";

test("substring match reports its range, case-insensitively", () => {
  const m = filterMatch("Read", "README.md");
  expect(m.start).toBe(0);
  expect(m.end).toBe(4);
});

test("prefix hits outscore interior hits, which outscore subsequences", () => {
  const prefix = filterMatch("tree", "tree.js").score;
  const interior = filterMatch("tree", "subtree.js").score;
  const subseq = filterMatch("tjs", "tree.js").score;
  expect(prefix).toBeGreaterThan(interior);
  expect(interior).toBeGreaterThan(subseq);
});

test("subsequence must be in order; a miss is null", () => {
  expect(filterMatch("tjs", "tree.js")).not.toBe(null);
  expect(filterMatch("sjt", "tree.js")).toBe(null);
  expect(filterMatch("zz", "tree.js")).toBe(null);
  expect(filterMatch("", "tree.js")).toBe(null);
});

const names = ["alpha", "beta", "banana", "gamma", "bed"];

test("single-letter type-ahead starts after the focused row and cycles", () => {
  expect(typeAheadIndex(names, 1, "b")).toBe(2); // from "beta", next b-name
  expect(typeAheadIndex(names, 4, "b")).toBe(1); // wraps past the end
});

test("a longer buffer refines in place instead of jumping on", () => {
  expect(typeAheadIndex(names, 1, "be")).toBe(1); // "beta" itself still matches
  expect(typeAheadIndex(names, 1, "ban")).toBe(2);
  expect(typeAheadIndex(names, 1, "zzz")).toBe(-1);
});

test("ancestorDirs walks shallowest-first and skips the leaf", () => {
  expect(ancestorDirs("a/b/c.txt")).toEqual(["a", "a/b"]);
  expect(ancestorDirs("top.txt")).toEqual([]);
});
