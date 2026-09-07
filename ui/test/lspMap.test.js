// Pins the pure LSP↔CodeMirror mapping (ui/src/lspMap.js): position
// conversions, publishDiagnostics → decoration spans, hover contents →
// markdown, and completion items → CM options.
import { test, expect } from "bun:test";
import {
  lineStarts, posToOffset, offsetToPos,
  mapDiagnostics, diagnosticCounts, hoverContents, mapCompletions,
  signatureInfo, mapCodeActions, renameTarget, validateRename, renameName,
  toLintDiagnostics, docOffset,
} from "../src/lspMap.js";
import { Text } from "../vendor/codemirror/codemirror.js";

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

// --- toLintDiagnostics -----------------------------------------------------
//
// publishDiagnostics → @codemirror/lint Diagnostic objects. Lint draws the
// squiggles, gutter markers, tooltip and Problems panel from these, so the
// shape has to be exactly what it documents: {from, to, severity, message,
// source?}, in document order, inside the document.

const at = (l1, c1, l2, c2) => ({ start: { line: l1, character: c1 }, end: { line: l2, character: c2 } });

test("toLintDiagnostics maps LSP severities 1-4 and defaults a missing one to error", () => {
  const out = toLintDiagnostics([
    { range: at(0, 0, 0, 5), severity: 1, message: "e" },
    { range: at(0, 6, 0, 7), severity: 2, message: "w" },
    { range: at(1, 0, 1, 8), severity: 3, message: "i" },
    { range: at(2, 2, 2, 8), severity: 4, message: "h" },
    { range: at(3, 0, 3, 1), message: "none" },
  ], text);
  expect(out.map((d) => d.severity)).toEqual(["error", "warning", "info", "hint", "error"]);
  expect(out[0]).toMatchObject({ from: 0, to: 5, message: "e" });
});

test("toLintDiagnostics clamps stale positions into the document", () => {
  const [past] = toLintDiagnostics([{ range: at(40, 3, 41, 0), message: "m" }], text);
  expect(past.from).toBe(text.length - 1);
  expect(past.to).toBe(text.length);
  const [wide] = toLintDiagnostics([{ range: at(0, 2, 0, 500), message: "m" }], text);
  expect(wide.to).toBe(12); // the line end, never into the next line
  const [neg] = toLintDiagnostics([{ range: at(-1, 5, 0, 3), message: "m" }], text);
  expect(neg.from).toBe(0);
  // Nothing to underline in an empty document; a diagnostic with no range
  // is noise, not a crash.
  expect(toLintDiagnostics([{ range: at(0, 0, 0, 0), message: "m" }], "")).toEqual([]);
  expect(toLintDiagnostics([{ message: "m" }, null], text)).toEqual([]);
  expect(toLintDiagnostics(null, text)).toEqual([]);
});

test("toLintDiagnostics widens an empty range to the word there, else one character", () => {
  // `return` at line 2, col 2 — the word.
  const [word] = toLintDiagnostics([{ range: at(2, 2, 2, 2), message: "m" }], text);
  expect(text.slice(word.from, word.to)).toBe("return");
  // On punctuation: one character.
  const [ch] = toLintDiagnostics([{ range: at(0, 8, 0, 8), message: "m" }], text);
  expect(text.slice(ch.from, ch.to)).toBe("=");
  // At the very end of the document: the last character.
  const [end] = toLintDiagnostics([{ range: at(3, 1, 3, 1), message: "m" }], text);
  expect(end.from).toBe(text.length - 1);
  expect(end.to).toBe(text.length);
  // An inverted range is treated as empty, not as a negative span.
  const [inv] = toLintDiagnostics([{ range: at(0, 7, 0, 6), message: "m" }], text);
  expect(inv.to).toBeGreaterThan(inv.from);
});

test("toLintDiagnostics keeps the message and folds source and code into source", () => {
  const out = toLintDiagnostics([
    { range: at(0, 0, 0, 1), message: "unused", source: "eslint", code: "no-unused-vars" },
    { range: at(0, 2, 0, 3), message: "m", source: "rust-analyzer" },
    { range: at(0, 4, 0, 5), message: "m", code: 2304 },
    { range: at(0, 6, 0, 7), message: "bare" },
    { range: at(0, 8, 0, 9) },
  ], text);
  expect(out[0].message).toBe("unused");
  expect(out[0].source).toBe("eslint(no-unused-vars)");
  expect(out[1].source).toBe("rust-analyzer");
  expect(out[2].source).toBe("2304");
  expect(out[3].source).toBeUndefined();
  expect(out[4].message).toBe("");
});

test("toLintDiagnostics sorts by position and carries the raw LSP diagnostic", () => {
  const b = { range: at(2, 2, 2, 8), message: "b" };
  const a = { range: at(0, 6, 0, 7), message: "a" };
  const a2 = { range: at(0, 6, 0, 12), message: "a2" };
  const out = toLintDiagnostics([b, a2, a], text);
  expect(out.map((d) => d.message)).toEqual(["a", "a2", "b"]);
  // The very object the server sent — the code-action request needs it
  // verbatim as its context.
  expect(out[0].raw).toBe(a);
  expect(out[2].raw).toBe(b);
});

test("toLintDiagnostics reads a CodeMirror Text the same as a string", () => {
  const doc = Text.of(text.split("\n"));
  const input = [
    { range: at(2, 2, 2, 2), message: "m" },
    { range: at(40, 0, 40, 0), message: "past" },
    { range: at(0, 6, 0, 500), message: "wide" },
  ];
  const fromText = toLintDiagnostics(input, doc);
  const fromString = toLintDiagnostics(input, text);
  expect(fromText.map(({ raw, ...d }) => d)).toEqual(fromString.map(({ raw, ...d }) => d));
  expect(doc.sliceString(fromText[1].from, fromText[1].to)).toBe("return");
});

test("docOffset turns an LSP position into a clamped offset, for strings and Text", () => {
  const doc = Text.of(text.split("\n"));
  expect(docOffset(text, { line: 1, character: 9 })).toBe(22);
  expect(docOffset(doc, { line: 1, character: 9 })).toBe(22);
  expect(docOffset(doc, { line: 0, character: 500 })).toBe(12);
  expect(docOffset(doc, { line: 99, character: 0 })).toBe(text.length);
  expect(docOffset(doc, { line: -2, character: 4 })).toBe(0);
  expect(docOffset(doc, null)).toBe(0);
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

// --- signatureInfo ---------------------------------------------------------

const SIG = {
  signatures: [{
    label: "greet(name: string, loud: boolean): string",
    parameters: [{ label: [6, 18] }, { label: [20, 33] }],
  }],
  activeSignature: 0,
  activeParameter: 1,
};

test("signatureInfo highlights the active parameter by label offsets", () => {
  const info = signatureInfo(SIG);
  expect(info.label).toBe("greet(name: string, loud: boolean): string");
  expect(info.activeRange).toEqual([20, 33]);
  // The offsets really do bracket the second parameter, not a shifted span.
  expect(info.label.slice(...info.activeRange)).toBe("loud: boolean");
  expect(info.count).toBe(1);
  expect(info.index).toBe(0);
});

test("signatureInfo takes a substring parameter label when offsets are absent", () => {
  const info = signatureInfo({
    signatures: [{ label: "f(a, b)", parameters: [{ label: "a" }, { label: "b" }] }],
    activeParameter: 1,
  });
  expect(info.activeRange).toEqual([5, 6]);
});

test("signatureInfo leaves the highlight off rather than guessing", () => {
  const info = signatureInfo({
    signatures: [{ label: "f(a, b)", parameters: [{ label: "nowhere" }] }],
    activeParameter: 0,
  });
  expect(info.activeRange).toBeNull();
  // Out-of-bounds offsets are refused the same way.
  expect(signatureInfo({
    signatures: [{ label: "f()", parameters: [{ label: [2, 99] }] }],
    activeParameter: 0,
  }).activeRange).toBeNull();
});

test("the signature's own activeParameter wins over the result's", () => {
  const info = signatureInfo({
    signatures: [{ label: "f(a, b)", parameters: [{ label: "a" }, { label: "b" }], activeParameter: 0 }],
    activeParameter: 1,
  });
  expect(info.activeRange).toEqual([2, 3]);
});

test("signatureInfo picks the active overload and counts them", () => {
  const info = signatureInfo({
    signatures: [{ label: "f()" }, { label: "f(a)" }, { label: "f(a, b)" }],
    activeSignature: 2,
  });
  expect(info.label).toBe("f(a, b)");
  expect(info.index).toBe(2);
  expect(info.count).toBe(3);
});

test("signatureInfo clamps an out-of-range activeSignature", () => {
  expect(signatureInfo({ signatures: [{ label: "f()" }], activeSignature: 7 }).index).toBe(0);
});

test("signatureInfo prefers the parameter's docs over the signature's", () => {
  expect(signatureInfo({
    signatures: [{
      label: "f(a)",
      documentation: "the function",
      parameters: [{ label: "a", documentation: { kind: "markdown", value: "the param" } }],
    }],
    activeParameter: 0,
  }).doc).toBe("the param");
  expect(signatureInfo({
    signatures: [{ label: "f(a)", documentation: "the function", parameters: [{ label: "a" }] }],
  }).doc).toBe("the function");
});

test("signatureInfo returns null when there is nothing to show", () => {
  expect(signatureInfo(null)).toBeNull();
  expect(signatureInfo({ signatures: [] })).toBeNull();
  expect(signatureInfo({ signatures: [{ label: "" }] })).toBeNull();
});

// --- mapCodeActions --------------------------------------------------------

test("mapCodeActions floats preferred, then quickfix, keeping server order", () => {
  const rows = mapCodeActions([
    { title: "extract function", kind: "refactor.extract" },
    { title: "import Foo", kind: "quickfix" },
    { title: "add missing semicolon", kind: "quickfix", isPreferred: true },
    { title: "import Bar", kind: "quickfix" },
  ]);
  expect(rows.map((r) => r.title)).toEqual([
    "add missing semicolon", "import Foo", "import Bar", "extract function",
  ]);
});

test("mapCodeActions folds a legacy bare Command into the CodeAction shape", () => {
  const [row] = mapCodeActions([
    { title: "Organize imports", command: "_typescript.organizeImports", arguments: ["/a.ts"] },
  ]);
  expect(row.kind).toBe("");
  expect(row.action.command.command).toBe("_typescript.organizeImports");
  expect(row.action.command.arguments).toEqual(["/a.ts"]);
  expect(row.action.edit).toBeUndefined();
});

test("mapCodeActions leaves a CodeAction's own command object alone", () => {
  const action = { title: "Fix all", kind: "source.fixAll", command: { title: "Fix all", command: "x" } };
  const [row] = mapCodeActions([action]);
  expect(row.action).toBe(action);
});

test("mapCodeActions keeps a disabled action, with its reason", () => {
  const [row] = mapCodeActions([
    { title: "extract", kind: "refactor", disabled: { reason: "selection spans two functions" } },
  ]);
  expect(row.disabled).toBe("selection spans two functions");
});

test("mapCodeActions drops entries with no usable title", () => {
  expect(mapCodeActions([{ kind: "quickfix" }, { title: "   " }, null]).length).toBe(0);
  expect(mapCodeActions(null)).toEqual([]);
});

// --- Rename (#5) -----------------------------------------------------------
//
// prepareRename is the request that decides whether a position can be renamed
// at all, and it has four legal reply shapes. Getting one wrong either offers
// a rename the server will refuse, or refuses one it would have done.

test("prepareRename's plain-Range reply gives a span and no placeholder", () => {
  const t = renameTarget({
    start: { line: 2, character: 9 }, end: { line: 2, character: 10 },
  });
  expect(t.allowed).toBe(true);
  expect(t.range.start).toEqual({ line: 2, character: 9 });
  expect(t.range.end).toEqual({ line: 2, character: 10 });
  expect(t.placeholder).toBe(null);
});

test("the {range, placeholder} reply carries the name to prefill", () => {
  const t = renameTarget({
    range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
    placeholder: "a",
  });
  expect(t.allowed).toBe(true);
  expect(t.placeholder).toBe("a");
  expect(t.range.start).toEqual({ line: 0, character: 6 });
});

test("defaultBehavior means yes, work the span out yourself", () => {
  const t = renameTarget({ defaultBehavior: true });
  expect(t.allowed).toBe(true);
  expect(t.range).toBe(null);
  expect(t.placeholder).toBe(null);
});

test("a refusal is a refusal, however it is spelled", () => {
  // null is the spec's "can't rename here"; the others are servers being
  // loose with the shape, and guessing "yes" would corrupt a file.
  expect(renameTarget(null).allowed).toBe(false);
  expect(renameTarget(undefined).allowed).toBe(false);
  expect(renameTarget({ defaultBehavior: false }).allowed).toBe(false);
  expect(renameTarget({}).allowed).toBe(false);
  expect(renameTarget("nonsense").allowed).toBe(false);
  expect(renameTarget({ range: { start: { line: 1 } } }).allowed).toBe(false);
});

test("a new name is checked before the server is troubled with it", () => {
  expect(validateRename("next", "prev")).toBe(null);
  expect(validateRename("  next  ", "prev")).toBe(null); // trimmed, then fine
  expect(validateRename("", "prev")).toBe("a new name is required");
  expect(validateRename("   ", "prev")).toBe("a new name is required");
  expect(validateRename("prev", "prev")).toBe("that is already the name");
  expect(validateRename("two words", "prev")).toBe("a name can't contain spaces");
  expect(validateRename("with\nnewline", "prev")).toBe("a name can't contain spaces");
  // No old name known (defaultBehavior) — only the empty check can apply.
  expect(validateRename("next", null)).toBe(null);
});

test("the name sent to the server is the trimmed one", () => {
  expect(renameName("  next\t")).toBe("next");
  expect(renameName("next")).toBe("next");
  expect(renameName(null)).toBe("");
});
