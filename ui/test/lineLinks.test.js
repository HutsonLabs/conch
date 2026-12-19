// Links to a terminal line (ui/src/lineLinks.js, #25):
// conch://pane/<id>?line=<n>, built and read back (termhut:// read too), and where such a line
// is in a pane's buffer once scrollback has trimmed some of it away.
import { test, expect } from "bun:test";
import { buildLineLink, parseLineLink, lineAt, resolveLine, trimTracker } from "../src/lineLinks.js";

const PANE = "sh_lx2k9a7q3f";

test("a link names the pane and the 1-based line, and reads back", () => {
  const url = buildLineLink(PANE, 42);
  expect(url).toBe(`conch://pane/${PANE}?line=42`);
  expect(parseLineLink(url)).toEqual({ pane: PANE, line: 42 });
  expect(parseLineLink(buildLineLink(PANE, 1))).toEqual({ pane: PANE, line: 1 });
  // Spelled a little differently, it is the same link.
  expect(parseLineLink(` conch://pane/${PANE}/?line=7&x=1 `)).toEqual({ pane: PANE, line: 7 });
});

test("a link made before the rename, termhut://, reads the same forever", () => {
  expect(parseLineLink(`termhut://pane/${PANE}?line=42`)).toEqual({ pane: PANE, line: 42 });
  const made = buildLineLink(PANE, 9, { hash: "0123abcd", host: "dev@box:2222", path: "/x", install: "k3f9x2m1p0qa" });
  expect(made.startsWith("conch://")).toBe(true);
  expect(parseLineLink(made.replace(/^conch:/, "termhut:"))).toEqual(parseLineLink(made));
  expect(parseLineLink(`conchx://pane/${PANE}?line=1`)).toBeNull();
  expect(parseLineLink(`hut://pane/${PANE}?line=1`)).toBeNull();
});

test("only a pane key and a positive whole line make a link", () => {
  expect(buildLineLink("t1", 3)).toBeNull();
  expect(buildLineLink(PANE, 0)).toBeNull();
  expect(buildLineLink(PANE, 2.5)).toBeNull();
  expect(buildLineLink(PANE, -1)).toBeNull();
  for (const bad of [
    "",
    "not a url",
    `conch://pane/${PANE}`,
    `conch://pane/${PANE}?line=`,
    `conch://pane/${PANE}?line=0`,
    `conch://pane/${PANE}?line=-3`,
    `conch://pane/${PANE}?line=1e3`,
    `conch://pane/${PANE}?line=99999999999999999999`,
    "conch://pane/?line=3",
    "conch://pane/sh_BAD!?line=3",
    `conch://pane/${PANE}/extra?line=3`,
    `conch://clone/${PANE}?line=3`,
    `https://pane/${PANE}?line=3`,
    null,
    undefined,
  ]) {
    expect(parseLineLink(bad)).toBeNull();
  }
});

test("a buffer row's absolute line counts what scrollback trimmed", () => {
  expect(lineAt(0, 0)).toBe(1);
  expect(lineAt(9, 0)).toBe(10);
  expect(lineAt(0, 500)).toBe(501);
});

test("a line still in the buffer scrolls to the middle of the viewport", () => {
  // 100 rows of buffer, 20 on screen, nothing trimmed.
  expect(resolveLine(50, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 49, top: 39, clipped: null });
  // Near the top or bottom the viewport stops at the buffer's edge.
  expect(resolveLine(1, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: null });
  expect(resolveLine(100, { trimmed: 0, length: 100, rows: 20 })).toEqual({ row: 99, top: 80, clipped: null });
  // A buffer shorter than the screen never scrolls.
  expect(resolveLine(3, { trimmed: 0, length: 5, rows: 20 })).toEqual({ row: 2, top: 0, clipped: null });
  // Trimmed lines shift where an absolute line sits.
  expect(resolveLine(1050, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 49, top: 39, clipped: null });
});

test("a line trimmed away goes to the top, one not written yet to the bottom", () => {
  expect(resolveLine(10, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: "trimmed" });
  expect(resolveLine(1000, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 0, top: 0, clipped: "trimmed" });
  expect(resolveLine(5000, { trimmed: 1000, length: 100, rows: 20 })).toEqual({ row: 99, top: 80, clipped: "past" });
});

test("the trim tracker reads trimming off an anchor line as it moves up", () => {
  const t = trimTracker();
  expect(t.trimmed).toBe(0);
  expect(t.observe(null)).toBe(true); // nothing anchored yet: anchor one
  t.anchor(30); // absolute line 30 (0-based)
  expect(t.observe(30)).toBe(false);
  expect(t.trimmed).toBe(0);
  // The buffer filled and 12 lines went off the top: the anchor moved up.
  t.observe(18);
  expect(t.trimmed).toBe(12);
  // Re-anchored at the cursor's row, the count carries on.
  t.anchor(40); // row 40 now is absolute 52
  t.observe(35);
  expect(t.trimmed).toBe(17);
  // The anchor itself trimmed (a burst bigger than the scrollback): at least
  // everything up to it is gone, and a fresh anchor is wanted.
  expect(t.observe(-1)).toBe(true);
  expect(t.trimmed).toBe(53);
  // Never counts backwards.
  t.anchor(0);
  t.observe(0);
  expect(t.trimmed).toBe(53);
  // A fresh shell's buffer starts over.
  t.reset();
  expect(t.trimmed).toBe(0);
  expect(t.observe(null)).toBe(true);
});

test("the tracker asks for a new anchor once the old one nears the top", () => {
  const t = trimTracker();
  t.anchor(100);
  expect(t.observe(100, 24)).toBe(false);
  expect(t.observe(30, 24)).toBe(false);
  expect(t.observe(23, 24)).toBe(true);
});

// Across devices (docs/mockups/ipad-parity): where the shell lives, and what
// the line reads.
import { lineHash, findLinkedLine, sameServer, linkHostOf, parseLinkHost } from "../src/lineLinks.js";

const WHERE = { host: "dev@box:2222", path: "/home/dev/api", install: "k3f9x2m1p0qa" };

test("a cross-device link carries the server, the project, the install and the line's text", () => {
  const url = buildLineLink(PANE, 9, { hash: lineHash("$ cargo test"), prev: lineHash("ok"), ...WHERE });
  expect(parseLineLink(url)).toEqual({ pane: PANE, line: 9, hash: lineHash("$ cargo test"), prev: lineHash("ok"), ...WHERE });
});

test("the server travels whole or not at all, and only well-formed", () => {
  const plain = { pane: PANE, line: 3 };
  expect(parseLineLink(buildLineLink(PANE, 3, { host: "box", path: "/x" }))).toEqual(plain); // no install
  expect(parseLineLink(buildLineLink(PANE, 3, { ...WHERE, path: "relative" }))).toEqual(plain);
  expect(parseLineLink(buildLineLink(PANE, 3, { ...WHERE, host: "box;rm -rf /" }))).toEqual(plain);
  expect(parseLineLink(buildLineLink(PANE, 3, { ...WHERE, install: "NOPE!" }))).toEqual(plain);
  expect(parseLineLink(buildLineLink(PANE, 3, { hash: "xyz" }))).toEqual(plain);
});

test("a line hash ignores the blanks a terminal pads with", () => {
  expect(lineHash("abc   ")).toBe(lineHash("abc"));
  expect(lineHash("abc")).not.toBe(lineHash("abd"));
  expect(lineHash("")).toMatch(/^[0-9a-f]{8}$/);
});

test("a linked line is found by its text: the line above settles a repeat, the number breaks a tie here, the latest wins elsewhere", () => {
  const lines = ["$ make", "ok", "$ make", "fail", "$ make", "ok"];
  const at = (n, opts) => findLinkedLine(lines, { line: n, hash: lineHash("$ make"), prev: lineHash("fail") }, opts);
  expect(at(1)).toBe(5); // only one "$ make" follows "fail"
  const any = (n, near) => findLinkedLine(lines, { line: n, hash: lineHash("$ make") }, { near });
  expect(any(2, true)).toBe(1);
  expect(any(4, true)).toBe(3);
  expect(any(1, false)).toBe(5);
  expect(findLinkedLine(lines, { line: 2, hash: lineHash("gone") })).toBeNull();
  expect(findLinkedLine(lines, { line: 2 })).toBe(2); // no text to go on: the number
});

test("a link's host matches a saved server by host, and by user and port where it says them", () => {
  expect(sameServer({ host: "box", user: "dev", port: 2222 }, "dev@box:2222")).toBe(true);
  expect(sameServer({ host: "box", user: "dev", port: 22 }, "box")).toBe(true);
  expect(sameServer({ host: "box", user: "dev" }, "box:22")).toBe(true);
  expect(sameServer({ host: "box", user: "dev", port: 2222 }, "box:22")).toBe(false);
  expect(sameServer({ host: "box", user: "dev" }, "ops@box")).toBe(false);
  expect(linkHostOf({ host: "box", user: "dev", port: 2222 })).toBe("dev@box:2222");
  expect(linkHostOf({ host: "box", port: 22 })).toBe("box");
  expect(parseLinkHost("[::1]:2200")).toEqual({ user: null, host: "::1", port: 2200 });
});
