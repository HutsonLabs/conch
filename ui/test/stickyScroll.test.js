// Which lines sticky scroll pins (ui/src/stickyScroll.js): indent measurement,
// the closing-line rule, and the enclosing-header walk.
import { test, expect } from "bun:test";
import { indentWidth, isCloser, stickyLines } from "../src/stickyScroll.js";

// A doc laid out as an array of lines → the accessor stickyLines wants.
const from = (src) => {
  const lines = src.split("\n");
  return (n) => lines[n];
};

// --- indentWidth -----------------------------------------------------------

test("indentWidth counts spaces and expands tabs to the next stop", () => {
  expect(indentWidth("no indent", 2)).toBe(0);
  expect(indentWidth("    four", 2)).toBe(4);
  expect(indentWidth("\tone tab", 4)).toBe(4);
  expect(indentWidth("\t\ttwo tabs", 2)).toBe(4);
  // A tab after one space fills to the stop, it doesn't add a full width.
  expect(indentWidth(" \tmixed", 4)).toBe(4);
});

test("indentWidth returns null for blank and whitespace-only lines", () => {
  expect(indentWidth("", 2)).toBeNull();
  expect(indentWidth("    ", 2)).toBeNull();
  expect(indentWidth("\t\t", 2)).toBeNull();
});

// --- isCloser --------------------------------------------------------------

test("isCloser recognizes lines that only close a block", () => {
  for (const s of ["}", "  }", "});", ")", "]", "  };", "end", "fi", "} else {"]) {
    expect(isCloser(s)).toBe(true);
  }
});

test("isCloser leaves real headers and content alone", () => {
  for (const s of ["function f() {", "if (x) {", "  return 1;", "class A {"]) {
    expect(isCloser(s)).toBe(false);
  }
});

// --- stickyLines -----------------------------------------------------------

const NESTED = [
  "class Thing {",        // 0
  "  method(a) {",        // 1
  "    if (a) {",         // 2
  "      work();",        // 3
  "      more();",        // 4
  "    }",                // 5
  "    tail();",          // 6
  "  }",                  // 7
  "}",                    // 8
].join("\n");

test("pins the chain of enclosing headers, outermost first", () => {
  expect(stickyLines(from(NESTED), 4)).toEqual([0, 1, 2]);
});

test("a line at the top level pins nothing", () => {
  expect(stickyLines(from(NESTED), 0)).toEqual([]);
});

test("a closing line is never itself pinned", () => {
  // Line 6 sits after the `if` closed: the `if` header is gone, the method
  // and class remain.
  expect(stickyLines(from(NESTED), 6)).toEqual([0, 1]);
});

test("a blank top line borrows the indent of the next real line", () => {
  const src = [
    "def outer():",   // 0
    "    def inner():", // 1
    "",               // 2
    "        body()",  // 3
  ].join("\n");
  expect(stickyLines(from(src), 2)).toEqual([0, 1]);
});

test("a multi-line signature pins the line the declaration starts on", () => {
  const src = [
    "function wide(",   // 0
    "  a,",             // 1
    "  b,",             // 2
    ") {",              // 3
    "  body();",        // 4
  ].join("\n");
  expect(stickyLines(from(src), 4)).toEqual([0]);
  // Inside the argument list, the continuation lines are not headers.
  expect(stickyLines(from(src), 2)).toEqual([0]);
});

test("maxDepth keeps the outermost headers and drops the innermost", () => {
  expect(stickyLines(from(NESTED), 4, { maxDepth: 2 })).toEqual([0, 1]);
  expect(stickyLines(from(NESTED), 4, { maxDepth: 0 })).toEqual([]);
});

test("tabSize changes how tab-indented nesting is measured", () => {
  const src = ["outer:", "\tinner:", "\t\tleaf"].join("\n");
  expect(stickyLines(from(src), 2, { tabSize: 4 })).toEqual([0, 1]);
});

test("maxScan bounds the upward walk", () => {
  const src = ["top() {", ...Array(50).fill("  filler();"), "  here();"].join("\n");
  expect(stickyLines(from(src), 51)).toEqual([0]);
  // With a walk too short to reach the header, nothing is pinned rather than
  // something wrong being pinned.
  expect(stickyLines(from(src), 51, { maxScan: 5 })).toEqual([]);
});

test("running off the end of the document is not an error", () => {
  expect(stickyLines(() => undefined, 10)).toEqual([]);
  expect(stickyLines(from("a\nb"), 99)).toEqual([]);
});
