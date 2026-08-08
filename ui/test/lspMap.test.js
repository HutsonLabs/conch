// Pins the pure LSP↔CodeMirror mapping (ui/src/lspMap.js): position
// conversions, publishDiagnostics → decoration spans, hover contents →
// markdown, and completion items → CM options.
import { test, expect } from "bun:test";
import {
  lineStarts, posToOffset, offsetToPos,
  mapDiagnostics, diagnosticCounts, hoverContents, mapCompletions,
} from "../src/lspMap.js";

const text = "const a = 1;\nfunction f() {\n  return a;\n}\n";

test("lineStarts marks each line's first offset", () => {
  expect(lineStarts("")).toEqual([0]);
  expect(lineStarts("ab\ncd")).toEqual([0, 3]);
  expect(lineStarts("ab\n")).toEqual([0, 3]);
});

test("posToOffset adds character to the line start", () => {
  const s = lineStarts(text);
  expect(posToOffset(s, text.length, 0, 6)).toBe(6);
  expect(posToOffset(s, text.length, 1, 9)).toBe(22); // `f` in function f
  expect(text[posToOffset(s, text.length, 1, 9)]).toBe("f");
});

test("posToOffset clamps past-the-end lines and characters", () => {
  const s = lineStarts(text);
  expect(posToOffset(s, text.length, 99, 0)).toBe(text.length);
  // Character beyond the line clamps to the line end, not into the next line.
  expect(posToOffset(s, text.length, 0, 500)).toBe(12);
  expect(posToOffset(s, text.length, -1, 5)).toBe(0);
});

test("offsetToPos inverts posToOffset", () => {
  const s = lineStarts(text);
  for (const off of [0, 6, 12, 13, 22, text.length]) {
    const { line, character } = offsetToPos(s, off);
    expect(posToOffset(s, text.length, line, character)).toBe(off);
  }
});

test("mapDiagnostics converts ranges and severities, sorted by position", () => {
  const mapped = mapDiagnostics([
    { range: { start: { line: 2, character: 9 }, end: { line: 2, character: 10 } },
      severity: 2, message: "unused", source: "eslint" },
    { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
      severity: 1, message: "bad" },
  ], text);
  expect(mapped.map((d) => d.severity)).toEqual(["error", "warning"]);
  expect(mapped[0]).toMatchObject({ from: 6, to: 7, message: "bad", line: 0, source: "" });
  expect(text.slice(mapped[1].from, mapped[1].to)).toBe("a");
  expect(mapped[1].source).toBe("eslint");
});

test("mapDiagnostics widens empty ranges and defaults missing severity to error", () => {
  const [d] = mapDiagnostics(
    [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 6 } }, message: "m" }],
    text,
  );
  expect(d.to).toBe(d.from + 1);
  expect(d.severity).toBe("error");
});

test("mapDiagnostics clamps stale out-of-range diagnostics into the document", () => {
  const [d] = mapDiagnostics(
    [{ range: { start: { line: 40, character: 3 }, end: { line: 41, character: 0 } }, message: "m" }],
    text,
  );
  expect(d.from).toBe(text.length - 1);
  expect(d.to).toBe(text.length);
  expect(mapDiagnostics([{ range: { start: { line: 0, character: 0 } }, message: "m" }], "")).toEqual([]);
});

test("diagnosticCounts tallies per severity", () => {
  const mapped = mapDiagnostics([
    { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 1, message: "" },
    { range: { start: { line: 0, character: 2 }, end: { line: 0, character: 3 } }, severity: 1, message: "" },
    { range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } }, severity: 2, message: "" },
    { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } }, severity: 4, message: "" },
  ], text);
  expect(diagnosticCounts(mapped)).toEqual({ error: 2, warning: 1, info: 0, hint: 1 });
});

test("hoverContents handles MarkupContent, MarkedString, arrays, and nothing", () => {
  expect(hoverContents(null)).toBeNull();
  expect(hoverContents({ contents: [] })).toBeNull();
  expect(hoverContents({ contents: "plain" })).toBe("plain");
  expect(hoverContents({ contents: { kind: "markdown", value: "**doc**" } })).toBe("**doc**");
  expect(hoverContents({ contents: { language: "rust", value: "fn f()" } }))
    .toBe("```rust\nfn f()\n```");
  expect(hoverContents({ contents: [{ language: "ts", value: "let a: number" }, "the a"] }))
    .toBe("```ts\nlet a: number\n```\n\nthe a");
  expect(hoverContents({ contents: ["", "  "] })).toBeNull();
});

test("mapCompletions maps items from both bare-array and CompletionList shapes", () => {
  const items = [
    { label: "greet", kind: 3, detail: "fn greet(name)" },
    { label: "value", kind: 6 },
  ];
  expect(mapCompletions(items).options).toEqual([
    { label: "greet", type: "function", detail: "fn greet(name)" },
    { label: "value", type: "variable" },
  ]);
  const list = mapCompletions({ isIncomplete: true, items });
  expect(list.incomplete).toBe(true);
  expect(list.options.length).toBe(2);
  expect(mapCompletions(items).incomplete).toBe(false);
});

test("mapCompletions uses insertText/textEdit as apply only when it differs", () => {
  const { options } = mapCompletions([
    { label: "push", kind: 2, insertText: "push" },
    { label: "log", kind: 2, textEdit: { newText: "log()" } },
  ]);
  expect(options[0].apply).toBeUndefined();
  expect(options[1].apply).toBe("log()");
});

test("mapCompletions strips snippet placeholders and unknown kinds fall back to text", () => {
  const { options } = mapCompletions([
    { label: "if", kind: 15, insertText: "if ${1:cond} { $0 }", insertTextFormat: 2 },
    { label: "odd", kind: 99 },
    { label: "none" },
  ]);
  expect(options[0].apply).toBe("if cond {  }");
  expect(options[1].type).toBe("text");
  expect(options[2].type).toBe("text");
});

test("mapCompletions handles null and empty results", () => {
  expect(mapCompletions(null)).toEqual({ options: [], incomplete: false });
  expect(mapCompletions([])).toEqual({ options: [], incomplete: false });
  expect(mapCompletions({ items: [] })).toEqual({ options: [], incomplete: false });
});
