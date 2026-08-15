// Pins content-aware tool-result folding (ui/src/resultFold.js): what the
// classifier will and — more importantly — won't claim, what each per-kind
// parser pulls out, and the cost bounds that keep all of this cheap enough to
// run on every tool result. Plus the hunk context-folding rule it leans on
// (hunkSegments, ui/src/gitHunks.js), which is part of the same feature.
//
// The bias under test throughout is conservatism: "unknown" is always a safe
// answer (the caller falls back to the old clipped text), so every case that
// is only *nearly* a diff / test run / match listing must come back unknown.
import { test, expect } from "bun:test";
import {
  classifyResult,
  sniffLines,
  parseJson,
  parseTestOutput,
  classifyTestLine,
  testSummaryText,
  parseMatchLines,
  parseTrace,
  diffStats,
  CLASSIFY_MAX,
} from "../src/resultFold.js";
import { parseUnifiedDiff, hunkSegments } from "../src/gitHunks.js";

const DIFF = `diff --git a/ui/src/app.js b/ui/src/app.js
index 1111111..2222222 100644
--- a/ui/src/app.js
+++ b/ui/src/app.js
@@ -1,6 +1,6 @@
 import a from "a";
 const keep = 0;
-const x = 1;
+const x = 2;
 export default x;
`;

const VITEST = ` ✓ src/a.test.ts (2)
 ✗ src/b.test.ts (1)
   AssertionError: expected 1 to be 2
Test Files  1 failed | 1 passed (2)
Tests  1 failed | 2 passed (3)
`;

const CARGO = `running 3 tests
test config::tests::parses ... ok
test config::tests::rejects ... FAILED
test config::tests::defaults ... ok
test result: FAILED. 2 passed; 1 failed; 0 ignored
`;

const GREP = `ui/src/app.js:12:const x = 1;
ui/src/app.js:40:  const y = 2;
ui/src/dom.js:3:export function el() {}
`;

const TRACE = `TypeError: cfg.load is not a function
    at boot (/a/b.js:1:2)
    at start (/a/b.js:3:4)
    at main (/a/b.js:5:6)
`;

const PYTRACE = `Traceback (most recent call last):
  File "/a/b.py", line 3, in <module>
    main()
  File "/a/b.py", line 1, in main
    raise ValueError("bad")
ValueError: bad
`;

// --- classification --------------------------------------------------------

test("each shape is recognised from its own strong marker", () => {
  expect(classifyResult(DIFF)).toBe("diff");
  expect(classifyResult(VITEST)).toBe("test");
  expect(classifyResult(CARGO)).toBe("test");
  expect(classifyResult(GREP)).toBe("matches");
  expect(classifyResult(TRACE)).toBe("trace");
  expect(classifyResult(PYTRACE)).toBe("trace");
  expect(
    classifyResult(`{"a":1,"b":[1,2,3],"c":{"d":"a value long enough to be worth folding"}}`)
  ).toBe("json");
});

test("ordinary output stays unknown — the fallback is the safe answer", () => {
  expect(classifyResult(
    "Installed 3 packages in 412ms. Everything is up to date; nothing to do here."
  )).toBe("unknown");
  expect(classifyResult(
    "Server listening on http://localhost:3000\nPress Ctrl-C to stop the process."
  )).toBe("unknown");
  // Short results have nothing to fold, whatever they look like.
  expect(classifyResult("a.js:1:x\nb.js:2:y\nc.js:3:z")).toBe("unknown");
  expect(classifyResult("")).toBe("unknown");
  expect(classifyResult(null)).toBe("unknown");
});

test("a log with timestamps is not a match listing", () => {
  const log = [
    "12:34:56 starting the server on port 3000",
    "12:34:57 connected to the database successfully",
    "12:34:58 warming the cache, this may take a moment",
  ].join("\n");
  expect(classifyResult(log)).toBe("unknown");
});

test("prose containing a couple of path:line: hits is still prose", () => {
  const mixed = [
    "I looked through the tree and found the following interesting things:",
    "ui/src/app.js:12:const x = 1;",
    "which is the only place it is set, and then over in the other module",
    "ui/src/dom.js:3:export function el() {}",
    "so both of them would have to change together for this to work at all.",
    "That is the whole story as far as I can tell from reading the sources.",
  ].join("\n");
  expect(classifyResult(mixed)).toBe("unknown");
});

test("a test run that failed is classified as tests, not as its stack trace", () => {
  const failing = VITEST + "    at Object.<anonymous> (/a/b.test.ts:4:5)\n"
    + "    at run (/a/vitest.js:9:1)\n    at go (/a/vitest.js:2:1)\n";
  expect(classifyResult(failing)).toBe("test");
});

test("classification is bounded: nothing past CLASSIFY_MAX is even looked at", () => {
  const huge = DIFF + "-x\n+y\n".repeat(CLASSIFY_MAX);
  expect(huge.length).toBeGreaterThan(CLASSIFY_MAX);
  expect(classifyResult(huge)).toBe("unknown");
});

test("the sniff sample is bounded in both lines and characters", () => {
  const many = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  expect(sniffLines(many).length).toBeLessThanOrEqual(80);
  // The cut line is dropped rather than half-matched.
  const wide = "x".repeat(9000) + "\nsecond";
  expect(sniffLines(wide)).toEqual([]);
});

// --- json ------------------------------------------------------------------

test("only whole JSON containers parse; scalars and fragments do not", () => {
  expect(parseJson('{"a":1}')).toEqual({ a: 1 });
  expect(parseJson("  [1,2]  ")).toEqual([1, 2]);
  expect(parseJson('"just a string"')).toBeUndefined();
  expect(parseJson("42")).toBeUndefined();
  expect(parseJson('{"a":1} trailing')).toBeUndefined();
  expect(parseJson("{not json}")).toBeUndefined();
  expect(parseJson("")).toBeUndefined();
});

// --- diff ------------------------------------------------------------------

test("diff stats count hunks and body lines, not file headers", () => {
  expect(diffStats(parseUnifiedDiff(DIFF))).toEqual({ hunks: 1, added: 1, removed: 1 });
  expect(diffStats([])).toEqual({ hunks: 0, added: 0, removed: 0 });
});

test("context runs fold in the middle, keeping padding beside the changes", () => {
  const lines = [
    " a", " b", " c", " d", " e", " f", // 6 leading context lines
    "-old",
    "+new",
    " g", " h", " i", " j", " k", " l", // 6 trailing context lines
  ];
  const segs = hunkSegments(lines, 2);
  // Nothing is kept at the very top of the hunk (the @@ header says where we
  // are); two lines survive above the change and two below it.
  expect(segs[0]).toEqual({ type: "fold", from: 0, to: 4 });
  expect(segs.slice(1, 3)).toEqual([{ type: "line", index: 4 }, { type: "line", index: 5 }]);
  expect(segs.slice(3, 5)).toEqual([{ type: "line", index: 6 }, { type: "line", index: 7 }]);
  expect(segs.slice(5, 7)).toEqual([{ type: "line", index: 8 }, { type: "line", index: 9 }]);
  expect(segs[7]).toEqual({ type: "fold", from: 10, to: 14 });
  expect(segs).toHaveLength(8);
});

test("short context runs are left alone — folding two lines saves nothing", () => {
  const lines = [" a", "-old", "+new", " b", " c"];
  expect(hunkSegments(lines, 2).every((s) => s.type === "line")).toBe(true);
  expect(hunkSegments(lines, 2)).toHaveLength(5);
});

test("every hunk line is still reachable through the segments", () => {
  const lines = [" a", " b", " c", " d", " e", "+x", " f", " g", " h", " i", " j"];
  const seen = new Set();
  for (const s of hunkSegments(lines, 2)) {
    if (s.type === "line") seen.add(s.index);
    else for (let i = s.from; i < s.to; i++) seen.add(i);
  }
  expect(seen.size).toBe(lines.length);
});

// --- tests -----------------------------------------------------------------

test("per-line test roles cover the runners we claim to know", () => {
  expect(classifyTestLine(" ✓ src/a.test.ts (2)")).toBe("pass");
  expect(classifyTestLine(" ✗ src/b.test.ts (1)")).toBe("fail");
  expect(classifyTestLine("FAIL src/c.test.js")).toBe("fail");
  expect(classifyTestLine("PASS src/c.test.js")).toBe("pass");
  expect(classifyTestLine("test a::b ... ok")).toBe("pass");
  expect(classifyTestLine("test a::b ... FAILED")).toBe("fail");
  expect(classifyTestLine("    --- FAIL: TestThing (0.00s)")).toBe("fail");
  expect(classifyTestLine("test result: FAILED. 2 passed; 1 failed")).toBe("summary");
  expect(classifyTestLine("Tests:       1 failed, 2 passed, 3 total")).toBe("summary");
  expect(classifyTestLine("compiling the workspace")).toBeNull();
  expect(classifyTestLine("")).toBeNull();
});

test("failures carry the detail printed beneath them; passes are counted", () => {
  const t = parseTestOutput(VITEST);
  expect(t.failed).toBe(1);
  expect(t.passed).toBe(1);
  expect(t.failures).toHaveLength(1);
  expect(t.failures[0].text).toBe("✗ src/b.test.ts (1)");
  expect(t.failures[0].detail).toEqual(["   AssertionError: expected 1 to be 2"]);
  expect(t.passes).toEqual(["✓ src/a.test.ts (2)"]);
  expect(t.summary).toEqual([
    "Test Files  1 failed | 1 passed (2)",
    "Tests  1 failed | 2 passed (3)",
  ]);
});

test("unclaimed lines are kept, so the folded view isn't lossy", () => {
  const t = parseTestOutput(CARGO);
  expect(t.passed).toBe(2);
  expect(t.failed).toBe(1);
  expect(t.other).toEqual(["running 3 tests"]);
});

test("output with neither a summary nor several test lines is not a test run", () => {
  expect(parseTestOutput("PASS src/a.js\nsomething else entirely\n")).toBeNull();
  expect(parseTestOutput("nothing here at all")).toBeNull();
});

test("the summary line leads with failures", () => {
  expect(testSummaryText({ failed: 2, passed: 30 })).toBe("2 failed · 30 passed");
  expect(testSummaryText({ passed: 30 })).toBe("30 passed");
  expect(testSummaryText({})).toBe("no tests reported");
});

// --- matches ---------------------------------------------------------------

test("hits group by file, keeping line numbers and text", () => {
  const m = parseMatchLines(GREP);
  expect(m.total).toBe(3);
  expect(m.files.map((f) => f.file)).toEqual(["ui/src/app.js", "ui/src/dom.js"]);
  expect(m.files[0].hits).toEqual([
    { line: 12, col: null, text: "const x = 1;" },
    { line: 40, col: null, text: "  const y = 2;" },
  ]);
});

test("ripgrep's column form and context separators are understood", () => {
  const m = parseMatchLines("a/b.js:1:5:one\na/b.js:2:7:two\n--\na/b.js:9:1:three\n");
  expect(m.total).toBe(3);
  expect(m.files[0].hits[0]).toEqual({ line: 1, col: 5, text: "one" });
});

test("a match listing needs enough hits and few enough misses", () => {
  expect(parseMatchLines("a/b.js:1:x\na/b.js:2:y")).toBeNull(); // only two
  expect(parseMatchLines("a/b.js:1:x\na/b.js:2:y\na/b.js:3:z\nnoise\nnoise\nnoise"))
    .toBeNull();
  expect(parseMatchLines("12:34:56 boot\n12:34:57 ok\n12:34:58 done")).toBeNull();
});

// --- traces ----------------------------------------------------------------

test("a trace splits into its message and its frames", () => {
  const t = parseTrace(TRACE);
  expect(t.message).toEqual(["TypeError: cfg.load is not a function"]);
  expect(t.frames).toHaveLength(3);
  const p = parseTrace(PYTRACE);
  expect(p.message).toEqual(["Traceback (most recent call last):"]);
  // Everything from the first frame on is frames — the interleaved source
  // lines and the final exception go with them rather than being dropped.
  expect(p.frames).toContain("ValueError: bad");
});

test("no frames, no trace", () => {
  expect(parseTrace("just an error message with no frames underneath it")).toBeNull();
});
