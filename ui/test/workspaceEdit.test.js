// WorkspaceEdit normalization (ui/src/workspaceEdit.js) — the shape a code
// action's changes arrive in, and the offsets the editor applies them at.
import { test, expect } from "bun:test";
import {
  uriToPath, parseWorkspaceEdit, editOffsets, applyEdits, editSummary,
} from "../src/workspaceEdit.js";

const edit = (line, character, endCharacter, newText) => ({
  range: {
    start: { line, character },
    end: { line, character: endCharacter },
  },
  newText,
});

// --- uriToPath -------------------------------------------------------------

test("uriToPath percent-decodes a file URI", () => {
  expect(uriToPath("file:///a/b%20c.rs")).toBe("/a/b c.rs");
  expect(uriToPath("file:///Users/dr%20h%C3%BCtson/x.js")).toBe("/Users/dr hütson/x.js");
});

test("uriToPath rejects anything that isn't an absolute file path", () => {
  expect(uriToPath("untitled:Untitled-1")).toBeNull();
  expect(uriToPath("jdt://contents/rt.jar")).toBeNull();
  expect(uriToPath("file://relative")).toBeNull();
  expect(uriToPath("file:///bad%ZZ")).toBeNull();
  expect(uriToPath(undefined)).toBeNull();
});

// --- parseWorkspaceEdit ----------------------------------------------------

test("parses the legacy `changes` map", () => {
  const { files, unsupported, dropped } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [edit(0, 0, 3, "let")] },
  });
  expect(unsupported).toEqual([]);
  expect(dropped).toBe(0);
  expect(files).toEqual([{
    path: "/a.ts",
    edits: [{ start: { line: 0, character: 0 }, end: { line: 0, character: 3 }, newText: "let" }],
  }]);
});

test("prefers documentChanges when both shapes are present", () => {
  const { files } = parseWorkspaceEdit({
    changes: { "file:///old.ts": [edit(0, 0, 1, "x")] },
    documentChanges: [
      { textDocument: { uri: "file:///new.ts", version: 2 }, edits: [edit(1, 0, 1, "y")] },
    ],
  });
  expect(files.map((f) => f.path)).toEqual(["/new.ts"]);
});

test("resource operations are reported, not silently skipped", () => {
  const { files, unsupported } = parseWorkspaceEdit({
    documentChanges: [
      { kind: "rename", oldUri: "file:///a.ts", newUri: "file:///b.ts" },
      { textDocument: { uri: "file:///c.ts" }, edits: [edit(0, 0, 1, "z")] },
    ],
  });
  expect(files.map((f) => f.path)).toEqual(["/c.ts"]);
  expect(unsupported).toEqual(["rename file operation"]);
});

test("a non-file URI is reported rather than dropped", () => {
  const { files, unsupported } = parseWorkspaceEdit({
    changes: { "untitled:Untitled-1": [edit(0, 0, 1, "x")] },
  });
  expect(files).toEqual([]);
  expect(unsupported.length).toBe(1);
});

test("edits are sorted into document order", () => {
  const { files } = parseWorkspaceEdit({
    changes: {
      "file:///a.ts": [edit(5, 2, 4, "late"), edit(0, 0, 1, "early"), edit(5, 0, 1, "mid")],
    },
  });
  expect(files[0].edits.map((e) => [e.start.line, e.start.character]))
    .toEqual([[0, 0], [5, 0], [5, 2]]);
});

test("overlapping edits are dropped and counted, not applied", () => {
  const { files, dropped } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [edit(0, 0, 10, "first"), edit(0, 5, 12, "overlaps")] },
  });
  expect(dropped).toBe(1);
  expect(files[0].edits.map((e) => e.newText)).toEqual(["first"]);
});

test("edits that merely touch are both kept", () => {
  const { files, dropped } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [edit(0, 0, 5, "a"), edit(0, 5, 8, "b")] },
  });
  expect(dropped).toBe(0);
  expect(files[0].edits.length).toBe(2);
});

test("a missing range end means an insertion at the start", () => {
  const { files } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [{ range: { start: { line: 2, character: 4 } }, newText: "ins" }] },
  });
  expect(files[0].edits[0]).toEqual({
    start: { line: 2, character: 4 },
    end: { line: 2, character: 4 },
    newText: "ins",
  });
});

test("two documentChanges entries for one file merge into a single list", () => {
  const { files } = parseWorkspaceEdit({
    documentChanges: [
      { textDocument: { uri: "file:///a.ts" }, edits: [edit(3, 0, 1, "b")] },
      { textDocument: { uri: "file:///a.ts" }, edits: [edit(0, 0, 1, "a")] },
    ],
  });
  expect(files.length).toBe(1);
  expect(files[0].edits.map((e) => e.newText)).toEqual(["a", "b"]);
});

test("an empty or absent edit yields nothing to apply", () => {
  expect(parseWorkspaceEdit({}).files).toEqual([]);
  expect(parseWorkspaceEdit(null).files).toEqual([]);
  expect(parseWorkspaceEdit({ changes: { "file:///a.ts": [] } }).files).toEqual([]);
});

// --- editOffsets / applyEdits ----------------------------------------------

const TEXT = "one\ntwo\nthree\n";

test("editOffsets resolves line/character against the text", () => {
  const { files } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [edit(1, 0, 3, "TWO")] },
  });
  expect(editOffsets(TEXT, files[0].edits)).toEqual([{ from: 4, to: 7, insert: "TWO" }]);
});

test("editOffsets clamps a position past the end of its line", () => {
  const { files } = parseWorkspaceEdit({
    changes: { "file:///a.ts": [edit(0, 99, 99, "!")] },
  });
  expect(editOffsets(TEXT, files[0].edits)).toEqual([{ from: 3, to: 3, insert: "!" }]);
});

test("applyEdits applies every edit, back to front", () => {
  const { files } = parseWorkspaceEdit({
    changes: {
      "file:///a.ts": [edit(0, 0, 3, "ONE"), edit(2, 0, 5, "THREE")],
    },
  });
  const offsets = editOffsets(TEXT, files[0].edits);
  expect(applyEdits(TEXT, offsets)).toBe("ONE\ntwo\nTHREE\n");
});

test("applyEdits handles pure insertions and deletions", () => {
  expect(applyEdits("abc", [{ from: 1, to: 1, insert: "X" }])).toBe("aXbc");
  expect(applyEdits("abc", [{ from: 1, to: 2, insert: "" }])).toBe("ac");
});

// --- editSummary -----------------------------------------------------------

test("editSummary counts files and names what was skipped", () => {
  expect(editSummary([{}], [], 0)).toBe("1 file changed");
  expect(editSummary([{}, {}], [], 0)).toBe("2 files changed");
  expect(editSummary([{}], [], 2)).toBe("1 file changed · 2 overlapping edits skipped");
  expect(editSummary([{}], ["rename file operation"], 0))
    .toBe("1 file changed · 1 unsupported");
});
