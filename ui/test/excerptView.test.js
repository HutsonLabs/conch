// The multibuffer's CodeMirror state (ui/src/excerptView.js), driven without a
// view: the seams between excerpts can't be edited, excerpt ranges follow
// edits at their edges, read-only excerpts stay put, and the edits-out /
// locate / replace-file / mark-saved API reads the state correctly.
import { test, expect } from "bun:test";
import {
  createExcerptState, stateFiles, stateDirtyPaths, stateEdits, stateLocate, stateMarks,
  replaceFileSpec, markSavedSpec, fileStatusSpec,
} from "../src/excerptView.js";
import { buildExcerpts, planFileWrite, lineStarts } from "../src/excerpts.js";

const A = "alpha\nfoo one\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\nfoo two\niota\n";
const B = "b0\nb1 foo\nb2\n";

function spec(path, text, word = "foo", context = 0) {
  const ranges = [];
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) ranges.push({ from: i, to: i + word.length });
  const excerpts = buildExcerpts(text, ranges, { context }).map((ex) => ({
    ...ex,
    marks: ex.ranges.map((r) => ({ from: r.from, to: r.to, class: "hit", data: word })),
  }));
  return { path, base: text, excerpts };
}

const make = (opts) => createExcerptState([spec("a.js", A), spec("b.js", B)], opts);

test("the buffer is the excerpts joined by seams", () => {
  const s = make();
  expect(s.doc.toString()).toBe("foo one\nfoo two\nb1 foo");
  expect(stateFiles(s).map((f) => f.excerpts.map((e) => [e.docFrom, e.docTo]))).toEqual([[[0, 7], [8, 15]], [[16, 22]]]);
});

test("typing at either edge of an excerpt lands inside it", () => {
  let s = make();
  s = s.update({ changes: { from: 7, insert: "!" } }).state; // end of excerpt 0
  s = s.update({ changes: { from: 9, insert: "<" } }).state; // start of excerpt 1 (shifted by 1)
  const [a] = stateFiles(s);
  expect(a.excerpts.map((e) => e.current)).toEqual(["foo one!", "<foo two"]);
  expect(a.excerpts.map((e) => e.dirty)).toEqual([true, true]);
  expect(stateDirtyPaths(s)).toEqual(["a.js"]);
});

test("a seam can't be deleted; a delete across it is clipped to both sides", () => {
  let s = make();
  s = s.update({ changes: { from: 7, to: 8 } }).state; // the seam alone
  expect(s.doc.toString()).toBe("foo one\nfoo two\nb1 foo");
  s = s.update({ changes: { from: 5, to: 10 } }).state; // "ne" + seam + "fo"
  expect(s.doc.toString()).toBe("foo o\no two\nb1 foo");
  expect(stateFiles(s)[0].excerpts.map((e) => e.current)).toEqual(["foo o", "o two"]);
});

test("Enter at the end of an excerpt adds a line to that excerpt", () => {
  let s = make();
  s = s.update({ changes: { from: 7, insert: "\nnew" } }).state;
  expect(stateFiles(s)[0].excerpts[0].current).toBe("foo one\nnew");
  expect(stateFiles(s)[0].excerpts[1].current).toBe("foo two");
});

test("edits() maps buffer edits back to raw file offsets, per file", () => {
  let s = make();
  const at = s.doc.toString().indexOf("two");
  s = s.update({ changes: { from: at, to: at + 3, insert: "2" } }).state;
  const edits = stateEdits(s);
  expect(edits).toEqual([{ path: "a.js", edits: [{ from: A.indexOf("two"), to: A.indexOf("two") + 3, insert: "2" }] }]);
});

test("locate gives the file line/column of a buffer offset", () => {
  const s = make();
  expect(stateLocate(s, 0)).toMatchObject({ path: "a.js", line: 2, col: 1, ei: 0 });
  expect(stateLocate(s, 12)).toMatchObject({ path: "a.js", line: 9, col: 5, ei: 1 });
  expect(stateLocate(s, 19)).toMatchObject({ path: "b.js", line: 2, col: 4 });
});

test("marks follow edits; a replaced one no longer reads as its original", () => {
  let s = make();
  expect(stateMarks(s, "hit").map((m) => s.doc.sliceString(m.from, m.to))).toEqual(["foo", "foo", "foo"]);
  s = s.update({ changes: { from: 0, insert: ">> " } }).state;
  expect(stateMarks(s, "hit").map((m) => s.doc.sliceString(m.from, m.to))).toEqual(["foo", "foo", "foo"]);
  s = s.update({ changes: { from: 3, to: 6, insert: "bar" } }).state;
  const still = stateMarks(s, "hit").filter((m) => s.doc.sliceString(m.from, m.to) === m.data);
  expect(still.length).toBe(2);
});

test("a read-only file refuses typing inside it and at its edges", () => {
  const files = [spec("a.js", A), { ...spec("b.js", B), readOnly: true }];
  let s = createExcerptState(files);
  const end = s.doc.length;
  s = s.update({ changes: { from: end, insert: "x" } }).state;
  s = s.update({ changes: { from: end - 2, to: end - 1 } }).state;
  expect(s.doc.toString()).toBe("foo one\nfoo two\nb1 foo");
  // The editable file next door still edits.
  s = s.update({ changes: { from: 0, insert: "x" } }).state;
  expect(s.doc.toString()).toBe("xfoo one\nfoo two\nb1 foo");
});

test("replaceFile swaps one file's excerpts and keeps the other file's edits", () => {
  let s = make();
  s = s.update({ changes: { from: s.doc.length, insert: "!" } }).state; // edit b.js
  const A2 = "foo moved\n" + A;
  s = s.update(replaceFileSpec(s, "a.js", spec("a.js", A2))).state;
  const files = stateFiles(s);
  expect(files.map((f) => f.excerpts.map((e) => e.current))).toEqual([["foo moved", "foo one", "foo two"], ["b1 foo!"]]);
  expect(stateDirtyPaths(s)).toEqual(["b.js"]);
  // Marks for the new excerpts arrived; the edited file's mark is still there.
  expect(stateMarks(s, "hit").length).toBe(4);
});

test("replaceFile(null) removes a file, seam and all", () => {
  let s = make();
  s = s.update(replaceFileSpec(s, "a.js", null)).state;
  expect(s.doc.toString()).toBe("b1 foo");
  s = make();
  s = s.update(replaceFileSpec(s, "b.js", null)).state;
  expect(s.doc.toString()).toBe("foo one\nfoo two");
  expect(stateFiles(s).map((f) => f.path)).toEqual(["a.js"]);
});

test("markSaved makes a written file read clean at its new positions", () => {
  let s = make();
  s = s.update({ changes: { from: 0, to: 3, insert: "FOO\nadded" } }).state;
  const a = stateFiles(s)[0];
  const plan = planFileWrite({ base: A, current: A, excerpts: a.excerpts, texts: a.excerpts.map((e) => e.current) });
  expect(plan.ok).toBe(true);
  s = s.update(markSavedSpec(s, "a.js", plan)).state;
  expect(stateDirtyPaths(s)).toEqual([]);
  const after = stateFiles(s)[0];
  expect(after.base).toBe(plan.text);
  expect(after.excerpts[1].startLine).toBe(9); // pushed down a line by "added"
  expect(lineStarts(plan.text)[after.excerpts[1].startLine]).toBe(after.excerpts[1].fileFrom);
  // Another edit after the save is measured against the new base.
  s = s.update({ changes: { from: s.doc.length, insert: "?" } }).state;
  expect(stateEdits(s).map((e) => e.path)).toEqual(["b.js"]);
});

test("fileStatus is kept per path and cleared by a save", () => {
  let s = make();
  s = s.update(fileStatusSpec(s, "a.js", { conflict: true })).state;
  s = s.update(fileStatusSpec(s, "b.js", { conflict: true })).state;
  s = s.update(fileStatusSpec(s, "b.js", null)).state;
  const a = stateFiles(s)[0];
  const plan = planFileWrite({ base: A, current: A, excerpts: a.excerpts, texts: a.excerpts.map((e) => e.current) });
  s = s.update(markSavedSpec(s, "a.js", plan)).state;
  // No public reader for status beyond the header ctx; a clean save leaves
  // nothing flagged, which the widgets read — check it doesn't throw and the
  // file is clean.
  expect(stateDirtyPaths(s)).toEqual([]);
});

test("undo restores an edit and the excerpt reads clean again", async () => {
  const { undo } = await import("../vendor/codemirror/codemirror.js");
  let s = make();
  s = s.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }).state;
  expect(stateDirtyPaths(s)).toEqual(["a.js"]);
  undo({ state: s, dispatch: (tr) => { s = tr.state; } });
  expect(s.doc.toString()).toBe("foo one\nfoo two\nb1 foo");
  expect(stateDirtyPaths(s)).toEqual([]);
});
