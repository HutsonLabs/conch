// Pins ui/src/hostLayout.js: the host's layout document (hut_core::layout,
// #57) as the app reads it (#58). Op application must match the host's
// exactly (the same cases hut-core's own tests pin), and the mapping between
// a doc tab and the app's split tree must round-trip losslessly for what the
// doc models.
import { test, expect } from "bun:test";
import {
  emptyLayout, applyOp, applyChanges, parseHolder, docView, treeNode, buildTabOps,
  findPane, planReconcile, leafIdsOf,
} from "../src/hostLayout.js";
import { leaf, splitLeaf, setRatio, serialize } from "../src/splitTree.js";

const H = (k, i = "ab12") => `hut_${i}_sh_${k}`;
const pane = (id) => ({ pane: id });

function apply(doc, ...ops) {
  for (const op of ops) doc = applyOp(doc, op).doc;
  return doc;
}

function twoPanes() {
  return apply(emptyLayout("/p"),
    { op: "split", leaf: pane("p1") },
    { op: "split", leaf: pane("p2"), target: "p1" });
}

// --- Op application, as hut-core applies it ---

test("a split into nothing opens a tab the host names; a split of a leaf puts the new one far side", () => {
  const doc = twoPanes();
  expect(doc.rev).toBe(2);
  expect(doc.tabs).toEqual([{ id: "t1", root: { split: { dir: "row", ratio: 0.5, a: pane("p1"), b: pane("p2") } } }]);
  const first = applyOp(emptyLayout("/p"), { op: "split", leaf: pane("p1") });
  expect(first.change).toEqual({ rev: 1, op: "split", leaf: pane("p1"), dir: "row", ratio: 0.5, tab: "t1", index: 0 });
});

test("ratios clamp, nested splits go where the target is, and the doc is never mutated", () => {
  const doc = twoPanes();
  const before = JSON.stringify(doc);
  const next = applyOp(doc, { op: "split", leaf: pane("p3"), target: "p2", dir: "col", ratio: 2 }).doc;
  expect(JSON.stringify(doc)).toBe(before);
  const right = next.tabs[0].root.split.b.split;
  expect(right).toEqual({ dir: "col", ratio: 0.95, a: pane("p2"), b: pane("p3") });
});

test("refused ops throw and change nothing", () => {
  const doc = twoPanes();
  for (const op of [
    { op: "split", leaf: pane("p1") },
    { op: "split", leaf: pane("p9"), target: "nope" },
    { op: "split", leaf: pane("") },
    { op: "split", leaf: { split: { dir: "row", ratio: 0.5, a: pane("x"), b: pane("y") } } },
    { op: "split", leaf: pane("p9"), tab: "t1" },
    { op: "close" },
    { op: "close", leaf: "p9" },
    { op: "close", leaf: "p1", tab: "t9" },
    { op: "move", leaf: "p1", target: "p1" },
    { op: "move" },
    { op: "rename", tab: "t9", label: null },
    { op: "resize", tab: "t1", path: "a", ratio: 0.3 },
    { op: "resize", tab: "t1", path: "", ratio: NaN },
  ]) {
    expect(() => applyOp(doc, op)).toThrow();
  }
});

test("close collapses into the sibling; the last leaf takes its tab with it", () => {
  let doc = apply(twoPanes(), { op: "split", leaf: pane("p3"), target: "p1", dir: "col" });
  const c = applyOp(doc, { op: "close", leaf: "p3" });
  expect(c.change.tab).toBe("t1");
  expect(c.doc.tabs[0].root).toEqual(twoPanes().tabs[0].root);
  doc = apply(c.doc, { op: "close", leaf: "p1" }, { op: "close", leaf: "p2" });
  expect(doc.tabs).toEqual([]);
  expect(apply(twoPanes(), { op: "close", tab: "t1" }).tabs).toEqual([]);
});

test("move: a tab to an index, a leaf onto another, a leaf into a new tab", () => {
  let doc = apply(twoPanes(), { op: "split", leaf: pane("p3") }, { op: "split", leaf: pane("p4"), tab: "mine", index: 0 });
  expect(doc.tabs.map((t) => t.id)).toEqual(["mine", "t1", "t2"]);
  let m = applyOp(doc, { op: "move", tab: "mine", index: 99 });
  expect(m.change.index).toBe(2);
  expect(m.doc.tabs.map((t) => t.id)).toEqual(["t1", "t2", "mine"]);
  m = applyOp(doc, { op: "move", leaf: "p3", target: "p1", dir: "col", ratio: 0.3 });
  expect(m.change).toMatchObject({ tab: "t1", dir: "col", ratio: 0.3 });
  expect(m.doc.tabs.map((t) => t.id)).toEqual(["mine", "t1"]);
  expect(m.doc.tabs[1].root.split.a).toEqual({ split: { dir: "col", ratio: 0.3, a: pane("p1"), b: pane("p3") } });
  m = applyOp(doc, { op: "move", leaf: "p2" });
  expect(m.change).toMatchObject({ to_tab: "t3", index: 3 });
  expect(m.doc.tabs.at(-1)).toEqual({ id: "t3", root: pane("p2") });
});

test("rename and resize; an empty label is the automatic title", () => {
  let doc = apply(twoPanes(), { op: "rename", tab: "t1", label: { mode: "name", text: "api" } });
  expect(doc.tabs[0].label).toEqual({ mode: "name", text: "api" });
  doc = apply(doc, { op: "rename", tab: "t1", label: { mode: "name", text: "" } });
  expect(doc.tabs[0].label).toBeUndefined();
  doc = apply(doc, { op: "resize", tab: "t1", path: "", ratio: 0.01 });
  expect(doc.tabs[0].root.split.ratio).toBe(0.05);
});

test("a replayed op naming the tab the host minted keeps the next minted id the same", () => {
  const host = apply(emptyLayout("/p"), { op: "split", leaf: pane("a"), tab: "t7" }, { op: "split", leaf: pane("b") });
  expect(host.tabs.map((t) => t.id)).toEqual(["t7", "t8"]);
});

test("applyChanges replays the host's logged changes, skips what it has, and refuses a gap", () => {
  const host = [];
  let doc = emptyLayout("/p");
  for (const op of [{ op: "split", leaf: pane("p1") }, { op: "split", leaf: pane("p2"), target: "p1" }, { op: "split", leaf: pane("p3") }]) {
    const r = applyOp(doc, op);
    doc = r.doc;
    host.push(r.change);
  }
  const mine = applyChanges(emptyLayout("/p"), host.slice(0, 2));
  expect(mine.rev).toBe(2);
  expect(applyChanges(mine, host)).toEqual(doc);
  expect(applyChanges(mine, host.slice(2))).toEqual(doc);
  expect(applyChanges(emptyLayout("/p"), host.slice(1))).toBe(null);
});

// --- The doc as the app shows it ---

test("holder ids parse to the pane key and the install that minted it", () => {
  expect(parseHolder("hut_ab12_sh_x1y2z3")).toEqual({ key: "sh_x1y2z3", install: "ab12" });
  expect(parseHolder("hut_sh_x1y2z3")).toEqual({ key: "sh_x1y2z3", install: null });
  expect(parseHolder("ag_123")).toBe(null);
  expect(parseHolder("hut_ab12_quick_x")).toBe(null);
});

test("a doc tab becomes the app's split tree keyed by pane keys, and back, losslessly", () => {
  let tree = leaf("sh_aaaaaa");
  tree = splitLeaf(tree, "sh_aaaaaa", "row", "sh_bbbbbb");
  tree = splitLeaf(tree, "sh_bbbbbb", "col", "sh_cccccc", 0.3);
  tree = setRatio(tree, "", 0.7);
  const holders = { sh_aaaaaa: H("aaaaaa"), sh_bbbbbb: H("bbbbbb", "zz99"), sh_cccccc: H("cccccc") };
  const node = treeNode(tree, (k) => holders[k]);
  const doc = { ...emptyLayout("/p"), rev: 4, tabs: [{ id: "t1", label: { mode: "prefix", text: "db" }, root: node }] };
  const [view] = docView(doc);
  expect(view.id).toBe("t1");
  expect(view.label).toEqual({ mode: "prefix", text: "db" });
  expect(view.exact).toBe(true);
  expect(serialize(view.tree)).toEqual(serialize(tree));
  expect(view.holders).toEqual(holders);
  expect(treeNode(view.tree, (k) => view.holders[k])).toEqual(node);
});

test("building a tree with ops on the host gives the same tree back", () => {
  let tree = leaf("sh_aaaaaa");
  tree = splitLeaf(tree, "sh_aaaaaa", "row", "sh_bbbbbb", 0.6);
  tree = splitLeaf(tree, "sh_aaaaaa", "col", "sh_cccccc", 0.25);
  tree = splitLeaf(tree, "sh_bbbbbb", "col", "sh_dddddd");
  const holderOf = (k) => `hut_ab12_${k}`;
  const ops = buildTabOps(tree, holderOf, { tab: "tab_x", index: 0 });
  expect(ops[0]).toEqual({ op: "split", leaf: { pane: "hut_ab12_sh_aaaaaa" }, tab: "tab_x", index: 0 });
  const doc = apply(twoPanes(), ...ops);
  expect(doc.tabs[0].id).toBe("tab_x");
  expect(serialize(docView(doc)[0].tree)).toEqual(serialize(tree));
});

test("an agent leaf or a name the app can't read is hidden, and its tab is not exact", () => {
  const doc = { ...emptyLayout("/p"), rev: 1, tabs: [
    { id: "t1", root: { split: { dir: "row", ratio: 0.5, a: pane(H("aaaaaa")), b: { agent: "ag_1" } } } },
    { id: "t2", root: { agent: "ag_2" } },
  ] };
  const view = docView(doc);
  expect(view.length).toBe(1);
  expect(view[0].exact).toBe(false);
  expect(view[0].tree).toEqual(leaf("sh_aaaaaa"));
  expect(leafIdsOf(doc)).toEqual([H("aaaaaa"), "ag_1", "ag_2"]);
});

test("a pane link's key resolves through the layout to its holder and tab", () => {
  const doc = apply(emptyLayout("/p"),
    { op: "split", leaf: pane(H("aaaaaa")) },
    { op: "split", leaf: pane(H("bbbbbb", "zz99")) });
  expect(findPane(doc, "sh_bbbbbb")).toEqual({ tab: "t2", holder: H("bbbbbb", "zz99") });
  expect(findPane(doc, "sh_bbbbbb", "zz99")).toEqual({ tab: "t2", holder: H("bbbbbb", "zz99") });
  expect(findPane(doc, "sh_bbbbbb", "ab12")).toBe(null);
  expect(findPane(doc, "sh_cccccc")).toBe(null);
  expect(findPane(null, "sh_aaaaaa")).toBe(null);
});

// --- Making the app's tabs match a view ---

test("reconcile: tabs matched by host id, else by a shared pane; leaves added and removed; strays closed", () => {
  const app = [
    { tid: "tab1", hostTab: "t1", keys: ["sh_a", "sh_b"] },
    { tid: "tab2", hostTab: null, keys: ["sh_c"] },
    { tid: "tab3", hostTab: "gone", keys: ["sh_d"] },
  ];
  const view = [
    { id: "t2", tree: leaf("sh_c") },
    { id: "t1", tree: splitLeaf(leaf("sh_a"), "sh_a", "row", "sh_e") },
    { id: "t3", tree: leaf("sh_f") },
  ];
  const plan = planReconcile(app, view);
  expect(plan.tabs).toEqual([
    { tid: "tab2", view: view[0], add: [], remove: [] },
    { tid: "tab1", view: view[1], add: ["sh_e"], remove: ["sh_b"] },
    { tid: null, view: view[2], add: ["sh_f"], remove: [] },
  ]);
  expect(plan.close).toEqual(["tab3"]);
});

test("reconcile: a pane that moved tabs leaves the old one and joins the new", () => {
  const app = [{ tid: "tab1", hostTab: "t1", keys: ["sh_a", "sh_b"] }];
  const view = [{ id: "t1", tree: leaf("sh_a") }, { id: "t2", tree: leaf("sh_b") }];
  const plan = planReconcile(app, view);
  expect(plan.tabs[0]).toMatchObject({ tid: "tab1", add: [], remove: ["sh_b"] });
  expect(plan.tabs[1]).toMatchObject({ tid: null, add: ["sh_b"] });
});
