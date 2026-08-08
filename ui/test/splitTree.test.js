// Pins the terminal pane's split-tree model (ui/src/splitTree.js): the pure
// structure behind ⌘D / ⌘⇧D splits — create/remove/resize/navigate plus the
// serialize/deserialize pair uistate persistence rides on. terminals.js
// trusts these invariants blindly (it positions xterms straight off
// layout()'s rects), so they're pinned here where there's no DOM in the way.
import { test, expect } from "bun:test";
import {
  leaf, isLeaf, splitLeaf, removeLeaf, leafIds, count, getNode, setRatio,
  layout, navigate, serialize, deserialize,
} from "../src/splitTree.js";

/// t1 | (t2 / t3) — t1 left, right half stacked. The tree ⌘D then ⌘⇧D makes.
function sample() {
  let root = leaf("t1");
  root = splitLeaf(root, "t1", "row", "t2");
  root = splitLeaf(root, "t2", "col", "t3");
  return root;
}

// --- Construction ---

test("a lone leaf is a leaf", () => {
  expect(isLeaf(leaf("t1"))).toBe(true);
  expect(leafIds(leaf("t1"))).toEqual(["t1"]);
  expect(count(leaf("t1"))).toBe(1);
});

test("splitting the root leaf makes a two-leaf split with the new shell on the far side", () => {
  const root = splitLeaf(leaf("t1"), "t1", "row", "t2");
  expect(root.dir).toBe("row");
  expect(root.ratio).toBe(0.5);
  expect(root.a.id).toBe("t1");
  expect(root.b.id).toBe("t2");
});

test("splitting a nested leaf leaves the rest of the tree untouched", () => {
  const root = sample();
  expect(leafIds(root)).toEqual(["t1", "t2", "t3"]);
  expect(root.a.id).toBe("t1");
  expect(root.b.dir).toBe("col");
  expect(root.b.a.id).toBe("t2");
  expect(root.b.b.id).toBe("t3");
});

test("splitting an id that isn't in the tree returns null", () => {
  expect(splitLeaf(sample(), "nope", "row", "t9")).toBe(null);
});

test("splitLeaf does not mutate its argument", () => {
  const root = sample();
  const snapshot = JSON.stringify(root);
  splitLeaf(root, "t3", "row", "t4");
  expect(JSON.stringify(root)).toBe(snapshot);
});

test("a requested split ratio is clamped away from 0 and 1", () => {
  expect(splitLeaf(leaf("t1"), "t1", "row", "t2", 0).ratio).toBeCloseTo(0.05);
  expect(splitLeaf(leaf("t1"), "t1", "row", "t2", 1).ratio).toBeCloseTo(0.95);
});

// --- Removal ---

test("removing one side of a two-leaf split promotes the sibling to root", () => {
  const root = splitLeaf(leaf("t1"), "t1", "row", "t2");
  const after = removeLeaf(root, "t1");
  expect(isLeaf(after)).toBe(true);
  expect(after.id).toBe("t2");
});

test("removing a nested leaf promotes its sibling subtree, ratios intact", () => {
  let root = sample();
  root = setRatio(root, "", 0.3);
  const after = removeLeaf(root, "t2");
  expect(leafIds(after)).toEqual(["t1", "t3"]);
  expect(after.ratio).toBeCloseTo(0.3); // the surviving split keeps its ratio
  expect(after.b.id).toBe("t3");
});

test("removing the last leaf empties the tree", () => {
  expect(removeLeaf(leaf("t1"), "t1")).toBe(null);
});

test("removing an unknown id returns the tree unchanged", () => {
  const root = sample();
  expect(removeLeaf(root, "nope")).toBe(root);
});

test("removeLeaf does not mutate its argument", () => {
  const root = sample();
  const snapshot = JSON.stringify(root);
  removeLeaf(root, "t2");
  expect(JSON.stringify(root)).toBe(snapshot);
});

// --- Paths and ratios ---

test("getNode walks a/b paths from the root", () => {
  const root = sample();
  expect(getNode(root, "")).toBe(root);
  expect(getNode(root, "a").id).toBe("t1");
  expect(getNode(root, "ba").id).toBe("t2");
  expect(getNode(root, "bb").id).toBe("t3");
});

test("getNode returns null off the end of the tree or on a bad step", () => {
  const root = sample();
  expect(getNode(root, "aa")).toBe(null); // "a" is a leaf
  expect(getNode(root, "x")).toBe(null);
});

test("setRatio rewrites one split and shares the rest of the tree", () => {
  const root = sample();
  const after = setRatio(root, "b", 0.7);
  expect(after.b.ratio).toBeCloseTo(0.7);
  expect(after.ratio).toBeCloseTo(0.5); // root untouched
  expect(after.a).toBe(root.a); // untouched subtrees are shared, not copied
  expect(root.b.ratio).toBeCloseTo(0.5); // original unmutated
});

test("setRatio clamps and ignores invalid paths", () => {
  const root = sample();
  expect(setRatio(root, "", 0.001).ratio).toBeCloseTo(0.05);
  expect(setRatio(root, "", 0.999).ratio).toBeCloseTo(0.95);
  expect(setRatio(root, "a", 0.7)).toBe(root); // a leaf has no ratio
  expect(setRatio(root, "zz", 0.7)).toBe(root);
});

// --- Layout ---

test("a lone leaf fills the whole rect and needs no dividers", () => {
  const { panes, dividers } = layout(leaf("t1"), { x: 0, y: 0, w: 100, h: 50 });
  expect(panes).toEqual([{ id: "t1", x: 0, y: 0, w: 100, h: 50 }]);
  expect(dividers).toEqual([]);
});

test("a row split divides the width by its ratio with the gap between", () => {
  const root = setRatio(splitLeaf(leaf("t1"), "t1", "row", "t2"), "", 0.25);
  const { panes, dividers } = layout(root, { x: 0, y: 0, w: 106, h: 50 }, 6);
  expect(panes[0]).toEqual({ id: "t1", x: 0, y: 0, w: 25, h: 50 });
  expect(panes[1]).toEqual({ id: "t2", x: 31, y: 0, w: 75, h: 50 });
  expect(dividers).toEqual([
    { path: "", dir: "row", x: 25, y: 0, w: 6, h: 50, region: { x: 0, y: 0, w: 106, h: 50 } },
  ]);
});

test("a col split divides the height, divider spanning the width", () => {
  const root = splitLeaf(leaf("t1"), "t1", "col", "t2");
  const { panes, dividers } = layout(root, { x: 10, y: 20, w: 80, h: 104 }, 4);
  expect(panes[0]).toEqual({ id: "t1", x: 10, y: 20, w: 80, h: 50 });
  expect(panes[1]).toEqual({ id: "t2", x: 10, y: 74, w: 80, h: 50 });
  expect(dividers[0]).toMatchObject({ path: "", dir: "col", x: 10, y: 70, w: 80, h: 4 });
});

test("nested layout: every pane rect is disjoint and inside the container", () => {
  const { panes } = layout(sample(), { x: 0, y: 0, w: 200, h: 100 }, 6);
  for (const p of panes) {
    expect(p.x).toBeGreaterThanOrEqual(0);
    expect(p.y).toBeGreaterThanOrEqual(0);
    expect(p.x + p.w).toBeLessThanOrEqual(200);
    expect(p.y + p.h).toBeLessThanOrEqual(100);
  }
  // No two panes overlap.
  for (const p of panes)
    for (const q of panes) {
      if (p === q) continue;
      const sep =
        p.x + p.w <= q.x || q.x + q.w <= p.x || p.y + p.h <= q.y || q.y + q.h <= p.y;
      expect(sep).toBe(true);
    }
});

test("nested dividers carry the path of the split they resize", () => {
  const { dividers } = layout(sample(), { x: 0, y: 0, w: 200, h: 100 }, 6);
  expect(dividers.map((d) => d.path).sort()).toEqual(["", "b"]);
  const inner = dividers.find((d) => d.path === "b");
  expect(inner.dir).toBe("col");
  // The inner split's region is the right-hand half the drag maps into.
  expect(inner.region).toEqual({ x: 103, y: 0, w: 97, h: 100 });
});

test("a gap wider than the rect never yields negative pane sizes", () => {
  const root = splitLeaf(leaf("t1"), "t1", "row", "t2");
  const { panes } = layout(root, { x: 0, y: 0, w: 4, h: 50 }, 6);
  for (const p of panes) expect(p.w).toBeGreaterThanOrEqual(0);
});

// --- Navigation ---

test("navigate crosses a row split left and right", () => {
  const root = splitLeaf(leaf("t1"), "t1", "row", "t2");
  expect(navigate(root, "t1", "right")).toBe("t2");
  expect(navigate(root, "t2", "left")).toBe("t1");
  expect(navigate(root, "t1", "left")).toBe(null); // edge of the tree
  expect(navigate(root, "t1", "up")).toBe(null); // nothing above in a row
});

test("navigate crosses a col split up and down", () => {
  const root = splitLeaf(leaf("t1"), "t1", "col", "t2");
  expect(navigate(root, "t1", "down")).toBe("t2");
  expect(navigate(root, "t2", "up")).toBe("t1");
  expect(navigate(root, "t2", "down")).toBe(null);
});

test("navigate is geometric across nesting: right from t1 reaches the stacked pair", () => {
  const root = sample(); // t1 | (t2 / t3)
  // Both t2 and t3 adjoin t1's right edge; t2 (larger overlap is a tie —
  // equal halves — so the nearer-first scan keeps the first best) is fine,
  // but the requirement is simply: it lands on one of them, and moving back
  // returns to t1.
  const right = navigate(root, "t1", "right");
  expect(["t2", "t3"]).toContain(right);
  expect(navigate(root, "t2", "left")).toBe("t1");
  expect(navigate(root, "t3", "left")).toBe("t1");
  expect(navigate(root, "t2", "down")).toBe("t3");
  expect(navigate(root, "t3", "up")).toBe("t2");
});

test("navigate prefers the neighbour with the larger orthogonal overlap", () => {
  // Left column split 20/80; right column split 80/20. Moving right from the
  // tall lower-left pane should land on the tall upper-right pane.
  let root = leaf("L1");
  root = splitLeaf(root, "L1", "row", "R1");
  root = splitLeaf(root, "L1", "col", "L2", 0.2);
  root = splitLeaf(root, "R1", "col", "R2", 0.8);
  expect(navigate(root, "L2", "right")).toBe("R1");
  expect(navigate(root, "R1", "left")).toBe("L2");
});

test("navigate skips panes that are beside, not beyond", () => {
  const root = sample();
  expect(navigate(root, "t2", "right")).toBe(null);
  expect(navigate(root, "t1", "down")).toBe(null); // t1 spans the full height
});

test("navigate from an unknown id is null", () => {
  expect(navigate(sample(), "nope", "left")).toBe(null);
});

// --- Serialize / deserialize ---

test("a lone leaf serializes to its pane key and an empty tree to null", () => {
  expect(serialize(leaf("sh_a1"))).toBe("sh_a1");
  expect(serialize(null)).toBe(null);
});

test("round trip preserves structure, ratios, AND leaf identity", () => {
  let root = sample();
  root = setRatio(root, "", 0.3);
  root = setRatio(root, "b", 0.6);
  const data = serialize(root);
  expect(JSON.parse(JSON.stringify(data))).toEqual(data); // JSON-safe for uistate
  const back = deserialize(data);
  // The whole point of the format change: the same panes come back, so each
  // one can re-attach to the shell it left behind.
  expect(leafIds(back)).toEqual(["t1", "t2", "t3"]);
  expect(back.ratio).toBeCloseTo(0.3);
  expect(back.dir).toBe("row");
  expect(back.b.dir).toBe("col");
  expect(back.b.ratio).toBeCloseTo(0.6);
});

test("deserialize clamps out-of-range stored ratios", () => {
  const back = deserialize({ d: "row", r: 42, a: "t1", b: "t2" });
  expect(back.ratio).toBeCloseTo(0.95);
});

/// The upgrade path. Old uistate serialized every leaf to 0; such a tree can
/// no longer name its shells, so it is dropped rather than migrated (the
/// workspace opens on a default tab instead of claiming panes with no
/// sessions behind them).
test("deserialize drops legacy keyless trees rather than migrating them", () => {
  expect(deserialize(0)).toBe(null);
  expect(deserialize({ d: "row", r: 0.5, a: 0, b: 0 })).toBe(null);
  expect(deserialize({ d: "row", r: 0.5, a: "t1", b: 0 })).toBe(null); // half-legacy
});

/// Duplicate keys would collide in the tab's pane Map and in the backend's
/// session map — two xterms, one shell.
test("deserialize rejects a tree that repeats a leaf key", () => {
  expect(deserialize({ d: "row", r: 0.5, a: "t1", b: "t1" })).toBe(null);
});

test("a shared `seen` set makes the duplicate check span tabs", () => {
  const seen = new Set();
  expect(leafIds(deserialize("t1", seen))).toEqual(["t1"]);
  expect(deserialize("t1", seen)).toBe(null); // same key, second tab
  expect(leafIds(deserialize("t2", seen))).toEqual(["t2"]);
});

test("deserialize rejects malformed input outright", () => {
  expect(deserialize(null)).toBe(null);
  expect(deserialize(1)).toBe(null);
  expect(deserialize("")).toBe(null);
  expect(deserialize({ d: "diag", r: 0.5, a: "t1", b: "t2" })).toBe(null);
  expect(deserialize({ d: "row", r: "half", a: "t1", b: "t2" })).toBe(null);
  expect(deserialize({ d: "row", r: NaN, a: "t1", b: "t2" })).toBe(null);
  expect(deserialize({ d: "row", r: 0.5, a: "t1" })).toBe(null); // missing b
  expect(deserialize({ d: "row", r: 0.5, a: { d: "col" }, b: "t2" })).toBe(null); // bad subtree
});
