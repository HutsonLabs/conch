// "Select text" (selectText.js): which rows of the terminal come along, and
// how wrapped rows join.
import { test, expect } from "bun:test";
import { screenText } from "../src/selectText.js";

/// A fake xterm buffer: each row `[text, wrapped]` (or a plain string).
const buffer = (rows) => ({
  length: rows.length,
  getLine: (i) => {
    const r = rows[i];
    if (r == null) return undefined;
    const [text, isWrapped] = typeof r === "string" ? [r, false] : r;
    return { isWrapped, translateToString: (trim) => (trim ? text.replace(/\s+$/, "") : text) };
  },
});

test("the screen and its scrollback, trailing blank rows dropped, row ends trimmed", () => {
  const b = buffer(["$ ls   ", "a  b  c", "$ ", "", ""]);
  expect(screenText(b, { rows: 5 })).toBe("$ ls\na  b  c\n$");
});

test("a wrapped row joins the line it continues", () => {
  const b = buffer(["$ echo aaaaaaaa", ["bbbbbbbb", true], ["cc", true], "aaaaaaaabbbbbbbbcc", "$"]);
  expect(screenText(b, { rows: 5 })).toBe("$ echo aaaaaaaabbbbbbbbcc\naaaaaaaabbbbbbbbcc\n$");
});

test("only the last rows + scrollback come, never starting inside a wrapped line", () => {
  const rows = [];
  for (let i = 0; i < 50; i++) rows.push(`line ${i}`);
  expect(screenText(buffer(rows), { rows: 5, scrollback: 10 }).split("\n")).toEqual(rows.slice(35));
  // Row 35 continues row 34: the cut moves up to the line's start.
  rows[35] = ["tail of 34", true];
  expect(screenText(buffer(rows), { rows: 5, scrollback: 10 }).split("\n")[0]).toBe("line 34tail of 34");
});

test("an empty terminal is empty text", () => {
  expect(screenText(buffer([]), { rows: 24 })).toBe("");
  expect(screenText(buffer(["", "  "]), { rows: 24 })).toBe("");
});
