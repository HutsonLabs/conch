// Pins the selection → chat formats (ui/src/handoff.js, #6).
//
// The mention syntax is not a preference: it is what the official VS Code
// extension inserts from `claude-code.insertAtMentioned` —
//   `@${rel}` / `@${rel}#L${line}` / `@${rel}#L${start}-${end}`
// — read out of the shipped bundle (docs/anthropic.claude-code-2.1.232-*.vsix,
// extension/extension.js). These tests are what keeps a future tidy-up from
// "improving" it into a form the CLI resolves as prose.
import { test, expect } from "bun:test";
import {
  lineSpan,
  spanFromLines,
  mentionRef,
  mentionForRange,
  fenceFor,
  clipOutput,
  quotedBlock,
  terminalSelectionBlock,
  failedCommandBlock,
  joinComposer,
} from "../src/handoff.js";

const DOC = "one\ntwo\nthree\nfour\nfive\n";

// --- Line spans ------------------------------------------------------------

test("an empty selection has no span — the whole file is mentioned", () => {
  expect(lineSpan(DOC, 0, 0)).toBeNull();
  expect(lineSpan(DOC, 7, 4)).toBeNull(); // reversed/degenerate
  expect(lineSpan("", 0, 0)).toBeNull();
});

test("a selection inside one line is that line", () => {
  expect(lineSpan(DOC, 0, 2)).toEqual({ start: 1, end: 1 });
  expect(lineSpan(DOC, 5, 6)).toEqual({ start: 2, end: 2 });
});

test("a selection across lines spans them inclusively", () => {
  // "two\nthree" — offsets 4..13
  expect(lineSpan(DOC, 4, 13)).toEqual({ start: 2, end: 3 });
});

test("stopping at the head of the next line does not claim that line", () => {
  // Drag through lines 2 and 3 and the caret lands at the start of line 4.
  expect(lineSpan(DOC, 4, 14)).toEqual({ start: 2, end: 3 });
  // …but a selection that genuinely starts a line still counts it as the head.
  expect(lineSpan(DOC, 14, 18)).toEqual({ start: 4, end: 4 });
});

test("the back-off never collapses a one-line selection", () => {
  expect(lineSpan("a\nb\n", 0, 2)).toEqual({ start: 1, end: 1 });
  expect(spanFromLines(3, 3, true)).toEqual({ start: 3, end: 3 });
});

test("spanFromLines is the same rule the doc-string form uses", () => {
  expect(spanFromLines(2, 4, false)).toEqual({ start: 2, end: 4 });
  expect(spanFromLines(2, 4, true)).toEqual({ start: 2, end: 3 });
  expect(spanFromLines(0, 0)).toEqual({ start: 1, end: 1 }); // clamped
});

// --- Mention syntax --------------------------------------------------------

test("no span mentions the file, exactly as before", () => {
  expect(mentionForRange("ui/src/editor.js", null)).toBe("@ui/src/editor.js");
  expect(mentionRef("ui/src/editor.js", null)).toBe("ui/src/editor.js");
});

test("one line is #L<n>, several are #L<start>-<end>", () => {
  expect(mentionForRange("ui/src/editor.js", { start: 12, end: 12 }))
    .toBe("@ui/src/editor.js#L12");
  expect(mentionForRange("ui/src/editor.js", { start: 12, end: 40 }))
    .toBe("@ui/src/editor.js#L12-40");
});

test("an absolute path mentions absolutely (a file outside the anchor)", () => {
  expect(mentionForRange("/tmp/scratch.py", { start: 3, end: 9 }))
    .toBe("@/tmp/scratch.py#L3-9");
});

test("nothing to mention produces nothing", () => {
  expect(mentionForRange("", { start: 1, end: 2 })).toBe("");
  expect(mentionForRange(null, null)).toBe("");
});

// --- Quoted blocks ---------------------------------------------------------

test("a fence outgrows any backtick run in the body", () => {
  expect(fenceFor("plain output")).toBe("```");
  expect(fenceFor("see ```js\nx\n```")).toBe("````");
  expect(fenceFor("`````")).toBe("``````");
});

test("terminal selections come through fenced and introduced", () => {
  expect(terminalSelectionBlock("error: nope\n  at x")).toBe(
    "From the terminal:\n```\nerror: nope\n  at x\n```",
  );
});

test("a selection quoting a fenced block does not end the fence early", () => {
  const out = terminalSelectionBlock("```\nnested\n```");
  expect(out.startsWith("From the terminal:\n````\n")).toBe(true);
  expect(out.endsWith("\n````")).toBe(true);
});

test("empty content yields no block at all", () => {
  expect(quotedBlock("   \n\n")).toBe("");
  expect(terminalSelectionBlock("")).toBe("");
});

// --- Clipping --------------------------------------------------------------

test("output past the line budget keeps both ends and says what it dropped", () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  const out = clipOutput(text, { maxLines: 10 });
  const lines = out.split("\n");
  expect(lines.length).toBe(11); // 10 kept + the elision note
  expect(lines[0]).toBe("line 0");
  expect(lines.at(-1)).toBe("line 499");
  expect(out).toContain("490 lines omitted");
});

test("short output is untouched apart from trailing blanks", () => {
  expect(clipOutput("a\nb\n\n\n")).toBe("a\nb");
});

test("a single enormous line is truncated by characters", () => {
  const out = clipOutput("x".repeat(50), { maxChars: 10 });
  expect(out).toBe("xxxxxxxxxx\n… truncated …");
});

// --- The failed command ----------------------------------------------------

test("the failed command and its output land in one console block", () => {
  expect(failedCommandBlock({ command: "❯ npm test", output: "1 failing", exit: 1 })).toBe(
    "This command failed (exit 1):\n```console\n❯ npm test\n1 failing\n```",
  );
});

test("a themed prompt line is kept whole — the branch and the sigil are context", () => {
  const out = failedCommandBlock({
    command: "➜  repo git:(main) ✗ npm test",
    output: "boom",
    exit: 1,
  });
  expect(out).toContain("➜  repo git:(main) ✗ npm test");
});

test("a silent failure still sends the command", () => {
  expect(failedCommandBlock({ command: "$ false", output: "", exit: 1 })).toBe(
    "This command failed (exit 1):\n```console\n$ false\n```",
  );
});

test("an unknown exit code is left out rather than guessed", () => {
  expect(failedCommandBlock({ command: "$ x", output: "boom", exit: null }))
    .toStartWith("This command failed:\n");
});

test("no command text means no block — 'exit 1' alone helps nobody", () => {
  expect(failedCommandBlock({ command: "  ", output: "boom", exit: 1 })).toBe("");
  expect(failedCommandBlock()).toBe("");
});

// --- Composer joining ------------------------------------------------------

test("a block into an empty composer stands alone", () => {
  expect(joinComposer("", "```\nx\n```")).toBe("```\nx\n```\n");
});

test("a block after a draft is separated by one blank line", () => {
  expect(joinComposer("why is this failing?", "```\nx\n```"))
    .toBe("why is this failing?\n\n```\nx\n```\n");
});

test("existing trailing whitespace never compounds into a gap", () => {
  expect(joinComposer("draft\n\n\n", "b")).toBe("draft\n\nb\n");
});

test("nothing to add leaves the draft as it was", () => {
  expect(joinComposer("draft\n", "")).toBe("draft");
});
