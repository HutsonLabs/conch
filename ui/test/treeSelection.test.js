// Pins the tree's multi-select model (ui/src/treeSelection.js): plain click
// replaces, ⌘-click toggles, ⇧-click ranges off the anchor, pruning survives
// reloads, and nested paths collapse to their selected ancestor.
import { test, expect } from "bun:test";
import {
  makeSelection, selectOnly, selectToggle, selectRange, pruneSelection, topLevelOnly,
} from "../src/treeSelection.js";

const order = ["/r/a", "/r/b", "/r/c", "/r/d", "/r/e"];

test("plain click selects exactly that row and anchors there", () => {
  const s = selectOnly(makeSelection(), "/r/b");
  expect([...s.set]).toEqual(["/r/b"]);
  expect(s.anchor).toBe("/r/b");
});

test("toggle adds, moves the anchor, and removes on repeat", () => {
  let s = selectOnly(makeSelection(), "/r/a");
  s = selectToggle(s, "/r/c");
  expect([...s.set].sort()).toEqual(["/r/a", "/r/c"]);
  expect(s.anchor).toBe("/r/c");
  s = selectToggle(s, "/r/c");
  expect([...s.set]).toEqual(["/r/a"]);
  expect(s.anchor).toBe(null);
});

test("shift-click ranges from the anchor, in either direction", () => {
  let s = selectOnly(makeSelection(), "/r/d");
  s = selectRange(s, order, "/r/b");
  expect([...s.set].sort()).toEqual(["/r/b", "/r/c", "/r/d"]);
  expect(s.anchor).toBe("/r/d"); // anchor holds for the next shift-click
  s = selectRange(s, order, "/r/e");
  expect([...s.set].sort()).toEqual(["/r/d", "/r/e"]);
});

test("shift-click with no usable anchor degrades to a plain click", () => {
  const s = selectRange(makeSelection(), order, "/r/c");
  expect([...s.set]).toEqual(["/r/c"]);
  const gone = selectRange({ anchor: "/r/zz", set: new Set(["/r/zz"]) }, order, "/r/a");
  expect([...gone.set]).toEqual(["/r/a"]);
});

test("pruning drops dead paths and a dead anchor", () => {
  const s = { anchor: "/r/b", set: new Set(["/r/a", "/r/b"]) };
  const alive = (p) => p === "/r/a";
  const out = pruneSelection(s, alive);
  expect([...out.set]).toEqual(["/r/a"]);
  expect(out.anchor).toBe(null);
});

test("topLevelOnly strips paths inside a selected directory", () => {
  expect(topLevelOnly(["/r/dir", "/r/dir/child.js", "/r/other"])).toEqual(["/r/dir", "/r/other"]);
  // A sibling with a shared name prefix is not "inside".
  expect(topLevelOnly(["/r/dir", "/r/dir2"])).toEqual(["/r/dir", "/r/dir2"]);
});
