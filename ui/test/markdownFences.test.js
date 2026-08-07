// Regression tests for issue #13: chat responses wrongly swallowed into one
// giant code block. Pins the fence segmentation in ui/src/markdown.js
// (segmentFences — the pure core renderMarkdown draws from) and the streaming
// holdback (trimStreamingTail). Built from the realistic broken transcripts:
// an odd number of fences, a fence "opened" inside a list item, inline code
// containing ```, and a ```lang line inside an already-open block.
import { test, expect } from "bun:test";
import { segmentFences, trimStreamingTail } from "../src/markdown.js";

// --- segmentFences: fence lines are line-anchored and stateful -------------

test("balanced fences split into prose/code/prose", () => {
  const segs = segmentFences("Before\n```js\nconst x = 1;\n```\nAfter");
  expect(segs).toEqual([
    { type: "prose", text: "Before" },
    { type: "code", lang: "js", text: "const x = 1;" },
    { type: "prose", text: "After" },
  ]);
});

test("odd fence count: the unterminated fence auto-closes at message end", () => {
  // A stray trailing fence used to leave the parser in code mode; the region
  // still renders as code, but the message ends cleanly (no crash, no state
  // leaking into the next render).
  const segs = segmentFences("Intro\n```python\nprint(1)\n# never closed");
  expect(segs).toEqual([
    { type: "prose", text: "Intro" },
    { type: "code", lang: "python", text: "print(1)\n# never closed", unterminated: true },
  ]);
});

test("a ```lang line inside an open block is content; a bare ``` closes", () => {
  // CommonMark: a closing fence carries no info string. A model echoing a
  // markdown tutorial emits ```python *inside* an open block — that must not
  // close-and-reopen (which swallowed the rest of the message).
  const segs = segmentFences("```\n```python\nprint(1)\n```\nafter");
  expect(segs).toEqual([
    { type: "code", lang: "", text: "```python\nprint(1)" },
    { type: "prose", text: "after" },
  ]);
});

test("indented fences inside list items do not open block scope", () => {
  // 4+ spaces of indent is an indented chunk, not a fence (CommonMark). This
  // used to open a code block that ate every list item after it.
  const text = [
    "- run the build:",
    "    ```bash",
    "    make all",
    "    ```",
    "- then deploy",
    "",
    "Trailing prose stays prose.",
  ].join("\n");
  const segs = segmentFences(text);
  expect(segs).toEqual([{ type: "prose", text }]);
});

test("``` inside inline code / mid-line never flips parser state", () => {
  const text = "Use ``` ```--flag``` ``` to fence, or type ``` anywhere mid-sentence x``` y.\n\nNext paragraph.";
  expect(segmentFences(text)).toEqual([{ type: "prose", text }]);
});

test("longer fences protect echoed tool output containing ``` lines", () => {
  // Echoed transcript wrapped in ```` — the ``` lines inside are content, and
  // only a closer at least as long as the opener ends the block.
  const segs = segmentFences("````\n```js\ninner\n```\n````\ndone");
  expect(segs).toEqual([
    { type: "code", lang: "", text: "```js\ninner\n```" },
    { type: "prose", text: "done" },
  ]);
});

test("a closing fence may be longer than the opener", () => {
  const segs = segmentFences("```\ncode\n````\nafter");
  expect(segs).toEqual([
    { type: "code", lang: "", text: "code" },
    { type: "prose", text: "after" },
  ]);
});

test("fence lines with up to 3 spaces of indent still fence", () => {
  const segs = segmentFences("   ```\ncode\n   ```\nafter");
  expect(segs).toEqual([
    { type: "code", lang: "", text: "code" },
    { type: "prose", text: "after" },
  ]);
});

test("info strings with extra words keep only the language", () => {
  const segs = segmentFences("```js title=app.js\nx\n```");
  expect(segs).toEqual([{ type: "code", lang: "js", text: "x" }]);
});

// --- trimStreamingTail: partial fences never lock the stream ---------------

test("a partial fence line at the stream tail is held back", () => {
  expect(trimStreamingTail("hello\n```")).toBe("hello");
  expect(trimStreamingTail("hello\n```py")).toBe("hello");
  expect(trimStreamingTail("hello\n``")).toBe("hello");
});

test("a completed fence line (newline landed) is rendered", () => {
  expect(trimStreamingTail("hello\n```js\n")).toBe("hello\n```js");
});

test("table holdback does not eat code lines inside an open fence", () => {
  // Pipe-heavy code (shell pipelines, table literals) streaming inside a
  // fence used to be withheld as a "maybe table", making the block jump.
  expect(trimStreamingTail("```\n| a |\n| b |\n| c")).toBe("```\n| a |\n| b |");
});

test("prose table holdback still works outside fences", () => {
  // Unconfirmed table run (no delimiter row yet) stays withheld.
  expect(trimStreamingTail("intro\n| a | b |\n| 1 | 2")).toBe("intro");
});

test("mid-code partial lines stream through untrimmed", () => {
  expect(trimStreamingTail("```js\nconst x = 1;\nconst y")).toBe(
    "```js\nconst x = 1;\nconst y"
  );
});
