// Pins the commit review's pure half (ui/src/commitReviewModel.js).
import { test, expect } from "bun:test";
import {
  commitMoved, commitTitle, fileState, notePlace, noteLine, notesPrompt, noteTarget, plainError, progressText, reviewBadge,
  shownUnits, sinceShown, sinceText, sortNotes, unitExcerpt, unitHeader, unitRows, unitStat,
} from "../src/commitReviewModel.js";

const hunk = (lines, oldStart = 5, newStart = 7, more = {}) => ({ id: "h", oldStart, newStart, lines, ...more });

test("a hunk's rows carry both sides' line numbers", () => {
  const u = hunk([" a", "-b", "+B", "+C", " d"]);
  expect(unitRows(u).map((r) => [r.kind, r.o, r.n])).toEqual([
    ["ctx", 4, 6], ["del", 5, null], ["add", null, 7], ["add", null, 8], ["ctx", 6, 9],
  ]);
  expect(unitHeader(u)).toBe("@@ -5,3 +7,4 @@");
  expect(unitStat(u)).toEqual({ added: 2, deleted: 1 });
  expect(noteTarget(unitRows(u)[1])).toEqual({ side: "old", line: 6 });
  expect(noteTarget(unitRows(u)[2])).toEqual({ side: "new", line: 8 });
});

test("no carriage return reaches the editor, and one that makes the difference shows", () => {
  const dos = unitRows(hunk([" a\r", "-b\r", "+c\r"]));
  expect(dos.map((r) => r.text)).toEqual(["a", "b", "c"]);
  const mixed = unitRows(hunk(["-b\r", "+b", " x\ry"]));
  expect(mixed.map((r) => r.text)).toEqual(["b␍", "b", "x␍y"]);
  expect(unitExcerpt(hunk(["-b\r", "+b"])).text).not.toContain("\r");
});

test("a unit with no lines is one line saying what it is", () => {
  const u = { id: "w", whole: "Binary file", oldStart: 0, newStart: 0, lines: [] };
  expect(unitExcerpt(u, { index: 3 })).toMatchObject({ text: "Binary file", data: { index: 3, hunk: { rows: [] } } });
  expect(unitHeader(u)).toBe("Binary file");
});

const file = (path, marks, more = {}) => ({
  path, status: "M", units: marks.map((mark) => ({ ...hunk(["+x"]), mark: mark ?? undefined })),
  reviewed: marks.every(Boolean) && !more.changed, changed: false, ...more,
});

test("what's left drops the reviewed files and hunks, and keeps a changed file whole", () => {
  const review = { files: [file("a", ["you", null]), file("b", ["you"]), file("c", ["you", "you"], { changed: true })] };
  const at = (left) => shownUnits(review, left).map((s) => [s.file.path, s.units]);
  expect(at(false)).toEqual([["a", [0, 1]], ["b", [0]], ["c", [0, 1]]]);
  expect(at(true)).toEqual([["a", [1]], ["c", [0, 1]]]);
});

test("an agent's marks are always labelled", () => {
  expect(fileState(file("a", ["you", "agent"]))).toEqual({ key: "agent", text: "Marked by an agent" });
  expect(fileState(file("a", ["you"])).text).toBe("Reviewed");
  expect(fileState(file("a", ["you", null, null])).text).toBe("1 of 3 parts");
  expect(fileState(file("a", ["you"], { changed: true })).text).toBe("Changed since review");
  expect(progressText({ reviewed: 2, total: 4, byAgent: 1, notes: 0 })).toBe("2 of 4 reviewed (1 by an agent)");
});

test("the panel's row shows progress and notes, and nothing without a review", () => {
  expect(reviewBadge(undefined)).toBe(null);
  expect(reviewBadge({ reviewed: 2, total: 4, byAgent: 0, notes: 1 }).text).toBe("2/4 · 1 note");
  expect(reviewBadge({ reviewed: 0, total: 4, byAgent: 0, notes: 3 }).text).toBe("3 notes");
  expect(reviewBadge({ reviewed: 4, total: 4, byAgent: 0, notes: 0 })).toMatchObject({ text: "4/4", done: true });
});

test("notes: their place, their words, and the prompt for Claude", () => {
  const review = {
    change: "kxyzkxyzkxyzkxyz", description: "Fix it\n\nmore", summary: { notes: 2 },
    files: [{ path: "a", units: [hunk([" a", "-b", "+B"]), hunk(["+z"], 30, 40)] }],
  };
  const shown = shownUnits({ files: review.files.map((f) => ({ ...f, reviewed: false })) }, false);
  const note = (side, line, more = {}) => ({ path: "a", side, line, placed: true, state: "open", author: "you", ...more });
  expect(notePlace(note("new", 40), shown)).toEqual({ path: "a", unit: 1, row: 0 });
  expect(notePlace(note("old", 6), shown)).toEqual({ path: "a", unit: 0, row: 1 });
  expect(notePlace(note("new", 99), shown)).toBe(null);
  expect(notePlace(note("new", 40, { placed: false }), shown)).toBe(null);
  expect(noteLine(note("new", 1, { state: "resolved", resolvedBy: "agent" }))).toBe("You · Resolved by an agent");
  expect(sortNotes([note("new", 1, { state: "resolved" }), note("new", 9), note("new", 2)]).map((n) => n.line)).toEqual([2, 9, 1]);
  const text = notesPrompt(review);
  expect(text).toContain("2 notes on commit kxyzkxyzkxyz (“Fix it”)");
  expect(text).toContain("conch review notes -r kxyzkxyzkxyz");
  expect(text).toContain("conch review resolve NOTE");
});

test("errors read plainly", () => {
  expect(plainError("bug: unknown command: jj_review")).toContain("older than this Conch");
  expect(plainError(new Error("no"))).toBe("no");
  expect(commitMoved("This commit changed; showing the new version")).toBe(true);
  expect(commitTitle("")).toBe("No commit message");
});

test("since your last review: only what changed, marked by file", () => {
  const review = { files: [file("a", ["you", null]), file("b", ["you"])] };
  const cmp = { files: [{ path: "a", status: "M", units: [hunk(["+x"])] }, { path: "b", units: [hunk(["+x"])] }, { path: "z", units: [hunk(["-x"])] }] };
  const at = (left) => sinceShown(review, cmp, left).map(({ file: f, units }) => [f.path, f.reviewed, f.gone, units]);
  expect(at(false)).toEqual([["a", false, false, [0]], ["b", true, false, [0]], ["z", false, true, [0]]]);
  expect(at(true).map((x) => x[0])).toEqual(["a", "z"]);
  expect(sinceText({ files: [], message: false }).empty).toContain("Nothing changed");
  expect(sinceText({ files: [], message: true }).empty).toContain("Only the commit message");
  expect(sinceText({ files: [], gone: true }).note).toContain("no longer in this repo");
});
