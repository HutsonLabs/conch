// The run gutter's (#9) CodeMirror state half (ui/src/runGutterView.js),
// without a DOM: a test file's ▶s, the store's results turned into ✓ / ✗,
// the red ● on the failing line, the failure note and the describe's tally —
// and all of it riding along when lines are typed above.
import { afterEach, describe, expect, test } from "bun:test";
import { EditorState } from "../vendor/codemirror/codemirror.js";
import {
  runGutterExtension, runMarksIn, runNotesIn, runnablesIn, runPathOf, updateRunEntry, clearRunStore,
} from "../src/runGutterView.js";

const PATH = "/r/ui/test/splitTree.test.js";
const SRC = [
  "describe('splitTree', () => {",
  "  test('splits a leaf into a row', () => {",
  "    expect(1).toBe(1);",
  "  });",
  "  test('resizes the ratio within bounds', () => {",
  "    const n = resize(row(0.8), 0.1);",
  "    expect(n.ratio).toBe(0.85);",
  "  });",
  "});",
].join("\n");


afterEach(() => clearRunStore());

const stateOf = (doc = SRC, path = PATH) => EditorState.create({ doc, extensions: runGutterExtension(path) });

describe("runGutterView", () => {
  test("a ▶ on every runnable; nothing at all for a file no table reads", () => {
    const s = stateOf();
    expect(runPathOf(s)).toBe(PATH);
    expect(runMarksIn(s)).toEqual([{ line: 1, kind: "run" }, { line: 2, kind: "run" }, { line: 5, kind: "run" }]);
    expect(runGutterExtension("/r/README.md")).toEqual([]);
    expect(runGutterExtension(null)).toEqual([]);
  });

  test("results: ✓ / ✗, ● on the failing line, the note there, the tally on the describe", () => {
    let s = stateOf();
    const [suite, ok, bad] = runnablesIn(s);
    updateRunEntry(PATH, (e) => ({
      ...e,
      results: new Map([
        [ok.id, { status: "pass", short: "", failLine: null, at: Date.UTC(2026, 9, 7, 9, 14) }],
        [bad.id, { status: "fail", short: "Received 0.9", failLine: 2, at: new Date(2026, 9, 7, 9, 14).getTime() }],
        [suite.id, { status: "fail", summary: "1 passed · 1 failed · 0.4s", at: 0 }],
      ]),
    }));
    // A state made now reads the store at once (a reopened tab).
    s = stateOf();
    expect(runMarksIn(s)).toEqual([
      { line: 1, kind: "fail" }, { line: 2, kind: "pass" }, { line: 5, kind: "fail" }, { line: 7, kind: "failline" },
    ]);
    expect(runNotesIn(s)).toEqual([
      { line: 1, kind: "summary", text: "1 passed · 1 failed · 0.4s" },
      { line: 7, kind: "fail", text: "Received 0.9 — run 09:14" },
    ]);
    // Two lines typed above the describe: everything moves with its test.
    s = s.update({ changes: { from: 0, insert: "// a\n// b\n" } }).state;
    expect(runMarksIn(s).map((m) => m.line)).toEqual([3, 4, 7, 9]);
    expect(runNotesIn(s).map((n) => n.line)).toEqual([3, 9]);
  });

  test("a running target pulses and says nothing yet", () => {
    let s = stateOf();
    const [, ok] = runnablesIn(s);
    updateRunEntry(PATH, (e) => ({ ...e, running: new Set([ok.id]) }));
    s = stateOf();
    expect(runMarksIn(s)[1]).toEqual({ line: 2, kind: "running" });
    expect(runNotesIn(s)).toEqual([]);
  });
});
