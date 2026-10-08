// The multibuffer's excerpt model (ui/src/excerpts.js): cutting excerpts
// around ranges, merging, the buffer layout and its seams, mapping offsets
// back to file positions, and planning the guarded write-back.
import { test, expect } from "bun:test";
import {
  lineStarts, lineAt, eolOf, toDoc, toFile,
  matchRanges, buildExcerpts, hiddenAfter, layout, spanAt, excerptLineCol,
  fileToBuffer, minimalEdit, fileEdits, planFileWrite, multibufferSummary,
} from "../src/excerpts.js";

const lines = (n, f = (i) => `line ${i + 1}`) => Array.from({ length: n }, (_, i) => f(i)).join("\n") + "\n";
const offsetOf = (text, line, col = 0) => lineStarts(text)[line] + col;

// --- primitives ------------------------------------------------------------

test("lineStarts and lineAt agree, including the empty line after a final newline", () => {
  const t = "ab\ncd\n";
  expect(lineStarts(t)).toEqual([0, 3, 6]);
  expect(lineAt(lineStarts(t), 0)).toBe(0);
  expect(lineAt(lineStarts(t), 2)).toBe(0);
  expect(lineAt(lineStarts(t), 3)).toBe(1);
  expect(lineAt(lineStarts(t), 6)).toBe(2);
});

test("eolOf reads the first line break; toDoc/toFile round-trip CRLF", () => {
  expect(eolOf("a\r\nb")).toBe("\r\n");
  expect(eolOf("a\nb\r\n")).toBe("\n");
  expect(eolOf("no break")).toBe("\n");
  expect(toDoc("a\r\nb\r\n")).toBe("a\nb\n");
  expect(toFile("a\nb", "\r\n")).toBe("a\r\nb");
  expect(toFile("a\nb", "\n")).toBe("a\nb");
});

// --- matchRanges -------------------------------------------------------------

test("matchRanges turns search hits into raw offsets", () => {
  const t = "foo bar\nbaz foo\n";
  const { ranges, stale } = matchRanges(t, [
    { lineNumber: 1, lineText: "foo bar", ranges: [[0, 3]] },
    { lineNumber: 2, lineText: "baz foo", ranges: [[4, 7]] },
  ]);
  expect(stale).toBe(0);
  expect(ranges.map((r) => t.slice(r.from, r.to))).toEqual(["foo", "foo"]);
});

test("matchRanges drops a hit whose line moved since the search", () => {
  const t = "inserted\nfoo bar\n";
  const { ranges, stale } = matchRanges(t, [{ lineNumber: 1, lineText: "foo bar", ranges: [[0, 3]] }]);
  expect(ranges).toEqual([]);
  expect(stale).toBe(1);
});

test("matchRanges accepts a truncated lineText (long lines are cut at 500 bytes)", () => {
  const t = "abc def ghi\n";
  const { ranges } = matchRanges(t, [{ lineNumber: 1, lineText: "abc d", ranges: [[0, 3]] }]);
  expect(ranges).toEqual([{ from: 0, to: 3 }]);
});

test("matchRanges ignores the \\r of a CRLF line and out-of-range lines", () => {
  const t = "foo\r\nbar\r\n";
  const { ranges, stale } = matchRanges(t, [
    { lineNumber: 2, lineText: "bar", ranges: [[0, 3]] },
    { lineNumber: 9, lineText: "x", ranges: [[0, 1]] },
  ]);
  expect(ranges).toEqual([{ from: 5, to: 8 }]);
  expect(stale).toBe(1);
});

// --- buildExcerpts -----------------------------------------------------------

test("an excerpt is the hit's line plus context, whole lines, original text kept", () => {
  const t = lines(20);
  const at = offsetOf(t, 9, 5); // "line 10", the "10"
  const [ex, ...rest] = buildExcerpts(t, [{ from: at, to: at + 2 }], { context: 2 });
  expect(rest).toEqual([]);
  expect(ex.startLine).toBe(7);
  expect(ex.endLine).toBe(11);
  expect(ex.text).toBe("line 8\nline 9\nline 10\nline 11\nline 12");
  expect(ex.raw).toBe(ex.text);
  expect(t.slice(ex.fileFrom, ex.fileTo)).toBe(ex.raw);
  expect(ex.hiddenBefore).toBe(7);
  expect(ex.ranges).toEqual([{ from: 19, to: 21 }]);
  expect(ex.text.slice(19, 21)).toBe("10");
});

test("context clamps at the top and bottom of the file, never onto the phantom last line", () => {
  const t = lines(3);
  const [ex] = buildExcerpts(t, [{ from: 0, to: 1 }, { from: offsetOf(t, 2), to: offsetOf(t, 2) + 1 }], { context: 5 });
  expect(ex.startLine).toBe(0);
  expect(ex.endLine).toBe(2);
  expect(ex.text).toBe("line 1\nline 2\nline 3");
});

test("overlapping and touching excerpts merge; a gap leaves two with a hidden count", () => {
  const t = lines(40);
  const hit = (line) => ({ from: offsetOf(t, line), to: offsetOf(t, line) + 4 });
  // lines 5 and 9 with context 2: 3..7 and 7..11 overlap → one; 12 touches → same
  const merged = buildExcerpts(t, [hit(9), hit(5), hit(14)], { context: 2 });
  expect(merged.map((e) => [e.startLine, e.endLine])).toEqual([[3, 16]]);
  expect(merged[0].ranges.length).toBe(3);
  const apart = buildExcerpts(t, [hit(5), hit(30)], { context: 2 });
  expect(apart.map((e) => [e.startLine, e.endLine, e.hiddenBefore])).toEqual([[3, 7, 3], [28, 32, 20]]);
  expect(hiddenAfter(t, apart)).toBe(7);
});

test("mergeGap merges across that many hidden lines", () => {
  const t = lines(40);
  const hit = (line) => ({ from: offsetOf(t, line), to: offsetOf(t, line) + 1 });
  expect(buildExcerpts(t, [hit(5), hit(12)], { context: 2 }).length).toBe(2);
  expect(buildExcerpts(t, [hit(5), hit(12)], { context: 2, mergeGap: 2 }).length).toBe(1);
});

test("a range spanning lines, and one ending at a line start, cover the right lines", () => {
  const t = lines(10);
  const [ex] = buildExcerpts(t, [{ from: offsetOf(t, 2), to: offsetOf(t, 4) }], { context: 0 });
  expect([ex.startLine, ex.endLine]).toEqual([2, 3]);
});

test("extra fields on a range ride through to the excerpt", () => {
  const t = lines(5);
  const [ex] = buildExcerpts(t, [{ from: 0, to: 4, kind: "hit", n: 7 }], { context: 0 });
  expect(ex.ranges).toEqual([{ from: 0, to: 4, kind: "hit", n: 7 }]);
});

test("CRLF: doc text has no \\r, raw keeps it, ranges are doc-relative", () => {
  const t = "a\r\nfoo x\r\nb\r\n";
  const at = t.indexOf("x");
  const [ex] = buildExcerpts(t, [{ from: at, to: at + 1 }], { context: 1 });
  expect(ex.raw).toBe("a\r\nfoo x\r\nb");
  expect(ex.text).toBe("a\nfoo x\nb");
  expect(ex.text.slice(ex.ranges[0].from, ex.ranges[0].to)).toBe("x");
});

test("an empty file still yields one (empty) excerpt for a range at 0", () => {
  const [ex] = buildExcerpts("", [{ from: 0, to: 0 }]);
  expect(ex.text).toBe("");
  expect([ex.fileFrom, ex.fileTo]).toEqual([0, 0]);
});

// --- layout / mapping ---------------------------------------------------------

const FILES = [
  { path: "a", excerpts: [{ text: "a1\na2", startLine: 4 }, { text: "a3", startLine: 20 }] },
  { path: "empty", excerpts: [] },
  { path: "b", excerpts: [{ text: "", startLine: 0 }, { text: "b1", startLine: 9 }] },
];

test("layout joins every excerpt with one seam newline and records the spans", () => {
  const { doc, spans } = layout(FILES);
  expect(doc).toBe("a1\na2\na3\n\nb1");
  expect(spans).toEqual([
    { fi: 0, ei: 0, from: 0, to: 5 },
    { fi: 0, ei: 1, from: 6, to: 8 },
    { fi: 2, ei: 0, from: 9, to: 9 },
    { fi: 2, ei: 1, from: 10, to: 12 },
  ]);
  for (const s of spans.slice(1)) expect(doc[s.from - 1]).toBe("\n"); // the seams
});

test("spanAt: every offset belongs to exactly one span, ends included", () => {
  const { spans } = layout(FILES);
  expect([0, 5, 6, 8, 9, 10, 12].map((p) => spanAt(spans, p))).toEqual([0, 0, 1, 1, 2, 3, 3]);
  expect(spanAt([], 0)).toBe(-1);
});

test("excerptLineCol maps a doc offset to the file's line and column", () => {
  const ex = { startLine: 4 };
  expect(excerptLineCol(ex, "a1\na2", 0)).toEqual({ line: 4, col: 0 });
  expect(excerptLineCol(ex, "a1\na2", 4)).toEqual({ line: 5, col: 1 });
});

test("fileToBuffer finds the buffer offset of a file line, or null", () => {
  const { spans } = layout(FILES);
  const exOf = (s) => FILES[s.fi].excerpts[s.ei];
  const textOf = (s) => exOf(s).text;
  expect(fileToBuffer(spans, exOf, textOf, 0, 5, 1)).toBe(4);
  expect(fileToBuffer(spans, exOf, textOf, 0, 20, 99)).toBe(8);
  expect(fileToBuffer(spans, exOf, textOf, 0, 10)).toBeNull();
  expect(fileToBuffer(spans, exOf, textOf, 2, 9)).toBe(10);
});

// --- edits out -----------------------------------------------------------------

test("minimalEdit trims the common prefix and suffix", () => {
  expect(minimalEdit("abc", "abc")).toBeNull();
  expect(minimalEdit("hello world", "hello there world")).toEqual({ from: 6, to: 6, insert: "there " });
  expect(minimalEdit("aaa", "aa")).toEqual({ from: 2, to: 3, insert: "" });
  expect(minimalEdit("x", "y")).toEqual({ from: 0, to: 1, insert: "y" });
});

test("fileEdits gives raw, ascending, minimal edits for the edited excerpts only", () => {
  const t = lines(30);
  const hit = (line) => ({ from: offsetOf(t, line), to: offsetOf(t, line) + 4 });
  const exs = buildExcerpts(t, [hit(3), hit(20)], { context: 1 });
  const cur = [exs[0].text.replace("line 4", "LINE 4"), exs[1].text];
  const edits = fileEdits(exs, cur);
  expect(edits).toEqual([{ from: offsetOf(t, 3), to: offsetOf(t, 3) + 4, insert: "LINE" }]);
});

test("fileEdits restores CRLF in inserted line breaks", () => {
  const t = "a\r\nb\r\nc\r\n";
  const exs = buildExcerpts(t, [{ from: 3, to: 4 }], { context: 0 });
  const edits = fileEdits(exs, ["b\nnew"], "\r\n");
  expect(edits).toEqual([{ from: 4, to: 4, insert: "\r\nnew" }]);
});

// --- planFileWrite ---------------------------------------------------------------

function setup(n = 30, hits = [3, 20]) {
  const t = lines(n);
  const exs = buildExcerpts(t, hits.map((l) => ({ from: offsetOf(t, l), to: offsetOf(t, l) + 4 })), { context: 1 });
  return { t, exs };
}

test("planFileWrite applies the edits when the file is as it was", () => {
  const { t, exs } = setup();
  const texts = [exs[0].text.replace("line 4", "line 4\nadded"), exs[1].text.replace("line 21", "X")];
  const r = planFileWrite({ base: t, current: t, excerpts: exs, texts });
  expect(r.ok).toBe(true);
  expect(r.applied).toBe(2);
  expect(r.text).toBe(t.replace("line 4\n", "line 4\nadded\n").replace("line 21\n", "X\n"));
  // New positions track the written text, line numbers shifted by the insert.
  expect(r.text.slice(r.excerpts[0].fileFrom, r.excerpts[0].fileTo)).toBe(texts[0]);
  expect(r.excerpts[1].startLine).toBe(exs[1].startLine + 1);
  expect(r.excerpts[1].text).toBe(texts[1]);
});

test("planFileWrite relocates excerpts when the file changed elsewhere", () => {
  const { t, exs } = setup();
  const moved = "header 1\nheader 2\n" + t; // an agent prepended two lines
  const texts = [exs[0].text, exs[1].text.replace("line 21", "X")];
  const r = planFileWrite({ base: t, current: moved, excerpts: exs, texts });
  expect(r.ok).toBe(true);
  expect(r.text).toBe(moved.replace("line 21\n", "X\n"));
  expect(r.excerpts[1].startLine).toBe(exs[1].startLine + 2);
});

test("planFileWrite reports a conflict when an edited excerpt's text is gone", () => {
  const { t, exs } = setup();
  const changed = t.replace("line 21", "someone else");
  const texts = [exs[0].text, exs[1].text.replace("line 22", "mine")];
  const r = planFileWrite({ base: t, current: changed, excerpts: exs, texts });
  expect(r).toEqual({ ok: false, conflict: [1] });
});

test("planFileWrite: an unedited excerpt that vanished is not a conflict", () => {
  const { t, exs } = setup();
  const changed = t.replace("line 21", "someone else");
  const texts = [exs[0].text.replace("line 4", "mine"), exs[1].text];
  const r = planFileWrite({ base: t, current: changed, excerpts: exs, texts });
  expect(r.ok).toBe(true);
  expect(r.text).toBe(changed.replace("line 4\n", "mine\n"));
  expect(r.excerpts[1]).toBeNull();
});

test("planFileWrite refuses an ambiguous relocation", () => {
  const t = "x\ndup\nx\n";
  const exs = buildExcerpts(t, [{ from: 2, to: 5 }], { context: 0 });
  const current = "x\ndup\nmore\ndup\nx\n".replace(/^x\n/, "y\n");
  const r = planFileWrite({ base: t, current: "z\n" + current, excerpts: exs, texts: ["DUP"] });
  expect(r.ok).toBe(false);
});

test("planFileWrite with force writes the edits over the base, whatever is on disk", () => {
  const { t, exs } = setup();
  const texts = [exs[0].text, exs[1].text.replace("line 22", "mine")];
  const r = planFileWrite({ base: t, current: "totally different", excerpts: exs, texts, force: true });
  expect(r.ok).toBe(true);
  expect(r.text).toBe(t.replace("line 22\n", "mine\n"));
});

test("planFileWrite keeps a CRLF file CRLF", () => {
  const t = "a\r\nb\r\nc\r\n";
  const exs = buildExcerpts(t, [{ from: 3, to: 4 }], { context: 0 });
  const r = planFileWrite({ base: t, current: t, excerpts: exs, texts: ["b\nb2"] });
  expect(r.text).toBe("a\r\nb\r\nb2\r\nc\r\n");
});

test("planFileWrite with nothing edited writes the text back unchanged", () => {
  const { t, exs } = setup();
  const r = planFileWrite({ base: t, current: t, excerpts: exs, texts: exs.map((e) => e.text) });
  expect(r.ok).toBe(true);
  expect(r.applied).toBe(0);
  expect(r.text).toBe(t);
});

// --- summary ----------------------------------------------------------------------

test("multibufferSummary names counts, edits and stale matches", () => {
  expect(multibufferSummary({ matches: 6, files: 3, edited: 1 })).toBe("6 matches · 3 files · 1 file edited");
  expect(multibufferSummary({ matches: 1, files: 1 })).toBe("1 match · 1 file");
  expect(multibufferSummary({ matches: 2, files: 1, stale: 1 })).toBe("2 matches · 1 file · 1 match skipped (the file changed)");
});
