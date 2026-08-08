// Pins the tree's keyed per-directory diff (ui/src/treeReconcile.js): rows
// keyed by name must be removed/created/patched minimally, an isDir flip must
// rebuild the row rather than patch it, and survivor reorders must be flagged.
import { test, expect } from "bun:test";
import { diffEntries } from "../src/treeReconcile.js";

const f = (name, extra = {}) => ({ name, isDir: false, ignored: false, symlink: false, size: 1, mtime: 10, ...extra });
const d = (name, extra = {}) => ({ name, isDir: true, ignored: false, symlink: false, size: null, mtime: null, ...extra });

test("identical listings diff to nothing", () => {
  const rows = [d("src"), f("a.js"), f("b.js")];
  const out = diffEntries(rows, rows.map((r) => ({ ...r })));
  expect(out.removed).toEqual([]);
  expect(out.created).toEqual([]);
  expect(out.patched).toEqual([]);
  expect(out.orderChanged).toBe(false);
});

test("adds and removes are keyed by name", () => {
  const out = diffEntries([f("a.js"), f("b.js")], [f("b.js"), f("c.js")]);
  expect(out.removed).toEqual(["a.js"]);
  expect(out.created).toEqual(["c.js"]);
  expect(out.orderChanged).toBe(false);
});

test("an isDir flip is a remove + create, never a patch", () => {
  const out = diffEntries([f("thing")], [d("thing")]);
  expect(out.removed).toEqual(["thing"]);
  expect(out.created).toEqual(["thing"]);
  expect(out.patched).toEqual([]);
});

test("metadata changes patch in place", () => {
  const out = diffEntries(
    [f("a.js", { size: 100, mtime: 5, ignored: false })],
    [f("a.js", { size: 200, mtime: 9, ignored: true })],
  );
  expect(out.removed).toEqual([]);
  expect(out.created).toEqual([]);
  expect(out.patched).toEqual([{ name: "a.js", patch: { ignored: true, size: 200, mtime: 9 } }]);
});

test("symlink toggling patches; null and undefined size read as equal", () => {
  const out = diffEntries(
    [f("a", { symlink: false, size: null })],
    [f("a", { symlink: true, size: undefined })],
  );
  expect(out.patched).toEqual([{ name: "a", patch: { symlink: true } }]);
});

test("survivor reorder is flagged without churn", () => {
  const out = diffEntries([f("a"), f("b"), f("c")], [f("c"), f("a"), f("b")]);
  expect(out.removed).toEqual([]);
  expect(out.created).toEqual([]);
  expect(out.orderChanged).toBe(true);
});

test("removals alone don't count as a reorder", () => {
  const out = diffEntries([f("a"), f("b"), f("c")], [f("a"), f("c")]);
  expect(out.removed).toEqual(["b"]);
  expect(out.orderChanged).toBe(false);
});
