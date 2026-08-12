import { test, expect } from "bun:test";
import { xtversionReply } from "../src/xtversion.js";

const NAME = "xterm.js(6.0.0)";

test("CSI > 0 q is answered with a DCS > | name ST reply", () => {
  expect(xtversionReply([0], NAME)).toBe("\x1bP>|xterm.js(6.0.0)\x1b\\");
});

test("an omitted parameter is the default 0 and still gets answered", () => {
  expect(xtversionReply([], NAME)).toBe("\x1bP>|xterm.js(6.0.0)\x1b\\");
  expect(xtversionReply([undefined], NAME)).toBe("\x1bP>|xterm.js(6.0.0)\x1b\\");
});

test("the reply names the emulator, which is what a TUI adapts to", () => {
  // Claude Code 2.1.228 keys its xterm.js compatibility path off exactly this
  // prefix (notes §2) — a term.hut-branded reply would identify us as an
  // unknown terminal all over again.
  expect(xtversionReply([0], NAME).startsWith("\x1bP>|xterm.js")).toBe(true);
});

test("other Ps values belong to someone else and get no reply", () => {
  expect(xtversionReply([1], NAME)).toBeNull();
  expect(xtversionReply([2], NAME)).toBeNull();
});

test("sub-parameters are never a valid XTVERSION request", () => {
  expect(xtversionReply([[0, 1]], NAME)).toBeNull();
});

test("no name configured means no reply rather than an empty one", () => {
  expect(xtversionReply([0], "")).toBeNull();
});
