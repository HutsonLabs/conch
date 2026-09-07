// Diagnostics through @codemirror/lint (ui/src/lspLint.js): the pure half of
// what lspUi.js wires. Everything here runs on an EditorState built from the
// vendored bundle — no DOM — plus a view-shaped stub ({state, dispatch}) for
// the commands, which is all nextDiagnostic/openLintPanel actually touch.
import { test, expect } from "bun:test";
import {
  EditorState, setDiagnostics, diagnosticCount, closeLintPanel,
} from "../vendor/codemirror/codemirror.js";
import { toLintDiagnostics } from "../src/lspMap.js";
import {
  lintExtensions, lintKeys, publishDiagnostics, currentDiagnostics,
  diagnosticsAt, diagnosticsChanged, toggleLintPanel,
} from "../src/lspLint.js";

const text = "const a = 1;\nfunction f() {\n  return a;\n}\n";
const at = (l1, c1, l2, c2) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } });
// Deliberately out of order: lint wants them sorted, and the mapping is
// what has to guarantee it.
const published = [
  { range: at(2, 2, 2, 8), severity: 2, message: "unreachable", source: "tsc" },
  { range: at(0, 6, 0, 7), severity: 1, message: "bad", code: "E1" },
];

const fresh = (doc = text) => EditorState.create({ doc, extensions: lintExtensions() });
const withDiags = (doc = text, diags = published) => {
  const s = fresh(doc);
  return s.update(publishDiagnostics(s, diags)).state;
};
// The commands read view.state and call view.dispatch/plugin/focus — nothing
// that needs a DOM.
const fakeView = (state) => ({
  state,
  dispatch(spec) { this.state = this.state.update(spec).state; },
  plugin: () => null,
  focus() {},
});

test("the lint extensions build a state, and setDiagnostics takes what toLintDiagnostics makes", () => {
  const s = fresh();
  expect(diagnosticCount(s)).toBe(0);
  const next = s.update(setDiagnostics(s, toLintDiagnostics(published, s.doc))).state;
  expect(diagnosticCount(next)).toBe(2);
});

test("publishDiagnostics maps against the state's own doc and lands in position order", () => {
  const s = withDiags();
  expect(diagnosticCount(s)).toBe(2);
  const list = currentDiagnostics(s);
  expect(list.map((d) => d.message)).toEqual(["bad", "unreachable"]);
  expect(list.map((d) => d.severity)).toEqual(["error", "warning"]);
  // Publishing again replaces, never accumulates.
  const cleared = s.update(publishDiagnostics(s, [])).state;
  expect(diagnosticCount(cleared)).toBe(0);
  expect(currentDiagnostics(cleared)).toEqual([]);
});

test("diagnosticsAt returns the diagnostics overlapping a range, ends inclusive", () => {
  const s = withDiags();
  // `a` in `const a` is 6..7.
  expect(diagnosticsAt(s, 6).map((d) => d.message)).toEqual(["bad"]);
  expect(diagnosticsAt(s, 7).map((d) => d.message)).toEqual(["bad"]);
  expect(diagnosticsAt(s, 8)).toEqual([]);
  // A whole-line range (what ⌘. asks over with an empty selection).
  const line3 = s.doc.line(3);
  expect(diagnosticsAt(s, line3.from, line3.to).map((d) => d.message)).toEqual(["unreachable"]);
  expect(diagnosticsAt(s, 0, s.doc.length).length).toBe(2);
  // The raw LSP diagnostic rides along for the code-action context.
  expect(diagnosticsAt(s, 6)[0].raw).toBe(published[1]);
});

test("diagnosticsAt follows edits — lint maps the ranges, the store never has to", () => {
  const s = withDiags();
  const edited = s.update({ changes: { from: 0, insert: "// hi\n" } }).state;
  expect(diagnosticsAt(edited, 6)).toEqual([]);
  expect(diagnosticsAt(edited, 12).map((d) => d.message)).toEqual(["bad"]);
  expect(diagnosticCount(edited)).toBe(2);
});

test("diagnosticsAt and currentDiagnostics are empty on a state without lint", () => {
  const s = EditorState.create({ doc: text });
  expect(diagnosticsAt(s, 0, s.doc.length)).toEqual([]);
  expect(currentDiagnostics(s)).toEqual([]);
});

test("diagnosticsChanged spots a publish among an update's transactions", () => {
  const s = fresh();
  const publish = s.update(publishDiagnostics(s, published));
  const edit = s.update({ changes: { from: 0, insert: "x" } });
  expect(diagnosticsChanged([publish])).toBe(true);
  expect(diagnosticsChanged([edit, publish])).toBe(true);
  expect(diagnosticsChanged([edit])).toBe(false);
  expect(diagnosticsChanged([])).toBe(false);
});

test("the three keys are bound: F8, ⇧F8, and ⌘⇧M", () => {
  const keys = Object.fromEntries(lintKeys.map((b) => [b.key, b]));
  expect(typeof keys.F8.run).toBe("function");
  expect(typeof keys["Shift-F8"].run).toBe("function");
  expect(typeof keys["Mod-Shift-m"].run).toBe("function");
  // The browser must not see ⌘⇧M (Chrome would open its bookmarks bar).
  expect(keys["Mod-Shift-m"].preventDefault).toBe(true);
});

test("F8 / ⇧F8 walk the diagnostics, selecting each one's range", () => {
  const v = fakeView(withDiags());
  const next = lintKeys.find((b) => b.key === "F8").run;
  const prev = lintKeys.find((b) => b.key === "Shift-F8").run;
  const sel = () => [v.state.selection.main.from, v.state.selection.main.to];
  expect(next(v)).toBe(true);
  expect(sel()).toEqual([6, 7]);
  expect(next(v)).toBe(true);
  expect(sel()).toEqual([30, 36]);
  expect(v.state.doc.sliceString(30, 36)).toBe("return");
  expect(prev(v)).toBe(true);
  expect(sel()).toEqual([6, 7]);
  // Nothing to walk: the key falls through to whatever else binds it.
  expect(next(fakeView(fresh()))).toBe(false);
});

test("⌘⇧M toggles the Problems panel rather than only opening it", () => {
  const v = fakeView(withDiags());
  expect(closeLintPanel(v)).toBe(false); // nothing open yet
  expect(toggleLintPanel(v)).toBe(true);
  expect(closeLintPanel(v)).toBe(true); // it was open — and is now closed
  toggleLintPanel(v);
  expect(toggleLintPanel(v)).toBe(true); // second press closes
  expect(closeLintPanel(v)).toBe(false);
  // Works before any diagnostics have arrived (the panel says so itself).
  expect(toggleLintPanel(fakeView(fresh()))).toBe(true);
});
