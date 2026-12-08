// Pins ui/src/hostLayout.js: the host's panel layout document
// (hut_core::layout, #57) as the app reads it (#58). Op application must
// match the host's exactly: the cases hut-core's own tests run
// (src-tauri/crates/hut-core/tests/layout_cases.json, expected results
// written by the Rust build) run here through the port, and must come out
// the same, refusals included. The view the app builds from a document is
// pinned below them.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  emptyLayout, applyOp, applyChanges, parseHolder, docView, findPane, planReconcile, leafIdsOf, panelIdsOf,
  panelOfLeaf, fromV1,
} from "../src/hostLayout.js";

const H = (k, i = "ab12") => `hut_${i}_sh_${k}`;
const pane = (id) => ({ pane: id });

function apply(doc, ...ops) {
  for (const op of ops) doc = applyOp(doc, op).doc;
  return doc;
}

/// s1 and s2 in p1, s3 in p2 to its right.
function twoPanels() {
  return apply(emptyLayout("/p"),
    { op: "open", leaf: pane("s1") },
    { op: "open", leaf: pane("s2") },
    { op: "open", leaf: pane("s3"), beside: "p1" });
}

// --- The host's own cases ---

const CASES = JSON.parse(readFileSync(join(import.meta.dir, "../../src-tauri/crates/hut-core/tests/layout_cases.json"), "utf8"));

test("the shared cases are there to run", () => {
  expect(CASES.length).toBeGreaterThan(4);
  for (const c of CASES) expect(c.want).toBeDefined();
});

for (const c of CASES) {
  test(`as the host: ${c.name}`, () => {
    let doc = c.from_v1 ? fromV1(c.from_v1) : emptyLayout("/w");
    const changes = [];
    for (const op of c.ops) {
      try {
        const r = applyOp(doc, op);
        doc = r.doc;
        changes.push(r.change);
      } catch {
        changes.push(null);
      }
    }
    expect(changes).toEqual(c.want.changes);
    expect(doc).toEqual(c.want.doc);
  });
}

// --- Op application, beyond the cases ---

test("the doc is never mutated, and a refusal throws", () => {
  const doc = twoPanels();
  const before = JSON.stringify(doc);
  applyOp(doc, { op: "move", leaf: "s1", beside: "p2", dir: "col" });
  applyOp(doc, { op: "close", panel: "p1" });
  expect(() => applyOp(doc, { op: "move", leaf: "s3", beside: "p2" })).toThrow();
  expect(JSON.stringify(doc)).toBe(before);
});

test("lookups: leaves, panels, and the panel a leaf is in", () => {
  const doc = twoPanels();
  expect(leafIdsOf(doc)).toEqual(["s1", "s2", "s3"]);
  expect(panelIdsOf(doc)).toEqual(["p1", "p2"]);
  expect(panelOfLeaf(doc, "s3")).toBe("p2");
  expect(panelOfLeaf(doc, "nope")).toBe(null);
  expect(leafIdsOf(emptyLayout("/p"))).toEqual([]);
});

test("applyChanges replays the host's logged changes, skips what it has, and refuses a gap", () => {
  const host = [];
  let doc = emptyLayout("/p");
  for (const op of [{ op: "open", leaf: pane("s1") }, { op: "open", leaf: pane("s2"), beside: "p1" }, { op: "open", leaf: pane("s3") }]) {
    const r = applyOp(doc, op);
    doc = r.doc;
    host.push(r.change);
  }
  const mine = applyChanges(emptyLayout("/p"), host.slice(0, 2));
  expect(mine.rev).toBe(2);
  expect(applyChanges(mine, host)).toEqual(doc);
  expect(applyChanges(mine, host.slice(2))).toEqual(doc);
  expect(applyChanges(emptyLayout("/p"), host.slice(1))).toBe(null);
  // An op this build doesn't know (an older daemon's split) is a refusal.
  expect(applyChanges(emptyLayout("/p"), [{ rev: 1, op: "split", leaf: pane("s1") }])).toBe(null);
});

test("a schema 1 document converts as the host converts it", () => {
  const v1 = { v: 1, project: "/p", rev: 3, next_tab: 3, tabs: [
    { id: "t1", label: { mode: "name", text: "dev" }, root: { split: { dir: "row", ratio: 0.3, a: pane("s1"), b: pane("s2") } } },
    { id: "t2", root: { agent: "ag_1" } },
  ] };
  expect(fromV1(v1)).toEqual({ v: 2, project: "/p", rev: 4, next_panel: 2, root: { panel: { id: "p1", tabs: [
    { pane: "s1", label: { mode: "name", text: "dev" } }, pane("s2"), { agent: "ag_1" },
  ] } } });
  expect(fromV1({ v: 1, project: "/p", rev: 0, tabs: [] })).toEqual({ v: 2, project: "/p", rev: 1, next_panel: 1 });
});

// --- The doc as the app shows it ---

test("holder ids parse to the pane key and the install that minted it", () => {
  expect(parseHolder("hut_ab12_sh_x1y2z3")).toEqual({ key: "sh_x1y2z3", install: "ab12" });
  expect(parseHolder("hut_sh_x1y2z3")).toEqual({ key: "sh_x1y2z3", install: null });
  expect(parseHolder("ag_123")).toBe(null);
  expect(parseHolder("hut_ab12_quick_x")).toBe(null);
});

test("the view: shells by pane key with their holder, label and panel; the panel tree keyed the same", () => {
  const doc = apply(emptyLayout("/p"),
    { op: "open", leaf: pane(H("aaaaaa")) },
    { op: "open", leaf: pane(H("bbbbbb", "zz99")), beside: "p1", ratio: 0.7 },
    { op: "open", leaf: pane(H("cccccc")), beside: "p2", dir: "col" },
    { op: "open", leaf: pane(H("dddddd")), panel: "p1" },
    { op: "rename", leaf: H("dddddd"), label: { mode: "prefix", text: "db" } });
  const view = docView(doc);
  expect(view.exact).toBe(true);
  expect(view.tabs).toEqual([
    { key: "sh_aaaaaa", holder: H("aaaaaa"), label: null, panel: "p1" },
    { key: "sh_dddddd", holder: H("dddddd"), label: { mode: "prefix", text: "db" }, panel: "p1" },
    { key: "sh_bbbbbb", holder: H("bbbbbb", "zz99"), label: null, panel: "p2" },
    { key: "sh_cccccc", holder: H("cccccc"), label: null, panel: "p3" },
  ]);
  expect(view.tree).toEqual({ split: { dir: "row", ratio: 0.7,
    a: { panel: { id: "p1", keys: ["sh_aaaaaa", "sh_dddddd"] } },
    b: { split: { dir: "col", ratio: 0.5, a: { panel: { id: "p2", keys: ["sh_bbbbbb"] } }, b: { panel: { id: "p3", keys: ["sh_cccccc"] } } } } } });
  expect(docView(emptyLayout("/p"))).toEqual({ tabs: [], tree: null, exact: true });
});

test("an agent tab or a name the app can't read is hidden; a panel of nothing else goes, and the view is not exact", () => {
  const doc = apply(emptyLayout("/p"),
    { op: "open", leaf: pane(H("aaaaaa")) },
    { op: "open", leaf: { agent: "ag_1" } },
    { op: "open", leaf: { agent: "ag_2" }, beside: "p1" },
    { op: "open", leaf: pane("not-a-holder"), panel: "p2" });
  const view = docView(doc);
  expect(view.exact).toBe(false);
  expect(view.tree).toEqual({ panel: { id: "p1", keys: ["sh_aaaaaa"] } });
  expect(view.tabs.map((t) => t.key)).toEqual(["sh_aaaaaa"]);
  expect(leafIdsOf(doc)).toEqual([H("aaaaaa"), "ag_1", "ag_2", "not-a-holder"]);
});

test("a pane link's key resolves through the layout to its holder and panel", () => {
  const doc = apply(emptyLayout("/p"),
    { op: "open", leaf: pane(H("aaaaaa")) },
    { op: "open", leaf: pane(H("bbbbbb", "zz99")), beside: "p1" });
  expect(findPane(doc, "sh_bbbbbb")).toEqual({ panel: "p2", holder: H("bbbbbb", "zz99") });
  expect(findPane(doc, "sh_bbbbbb", "zz99")).toEqual({ panel: "p2", holder: H("bbbbbb", "zz99") });
  expect(findPane(doc, "sh_bbbbbb", "ab12")).toBe(null);
  expect(findPane(doc, "sh_cccccc")).toBe(null);
  expect(findPane(null, "sh_aaaaaa")).toBe(null);
});

// --- Making the app's shells match a view ---

test("reconcile: the view's new shells are added; hosted shells it lost close; one on its way stays", () => {
  const view = docView(apply(emptyLayout("/p"),
    { op: "open", leaf: pane(H("aaaaaa")) },
    { op: "open", leaf: pane(H("cccccc")), beside: "p1" }));
  const plan = planReconcile([
    { key: "sh_aaaaaa", hosted: true },
    { key: "sh_bbbbbb", hosted: true },
    { key: "sh_dddddd", hosted: false },
  ], view);
  expect(plan.add.map((t) => t.key)).toEqual(["sh_cccccc"]);
  expect(plan.close).toEqual(["sh_bbbbbb"]);
});
