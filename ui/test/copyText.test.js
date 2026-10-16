// Terminal copy helpers (ui/src/copyText.js): OSC 52 decoding — the path
// vim/tmux/Claude Code use to copy — and the summary toast that shows what a
// copy actually took.
import { test, expect } from "bun:test";
import { parseOsc52, copySummary } from "../src/copyText.js";

const b64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));

test("OSC 52 decodes UTF-8 text for any selection target", () => {
  expect(parseOsc52(`c;${b64("hello")}`)).toBe("hello");
  expect(parseOsc52(`;${b64("x")}`)).toBe("x");
  expect(parseOsc52(`pc;${b64("héllo — ✓\nline 2")}`)).toBe("héllo — ✓\nline 2");
});

test("OSC 52 refuses reads, empties, junk and oversize payloads", () => {
  expect(parseOsc52("c;?")).toBeNull();
  expect(parseOsc52("c;")).toBeNull();
  expect(parseOsc52("c")).toBeNull();
  expect(parseOsc52("c;***not base64***")).toBeNull();
  expect(parseOsc52(`c;${b64("abcdefgh")}`, 4)).toBeNull();
});

test("OSC 52 tolerates line-wrapped base64", () => {
  const enc = b64("a fairly long piece of text");
  expect(parseOsc52(`c;${enc.slice(0, 10)}\n${enc.slice(10)}`)).toBe("a fairly long piece of text");
});

test("one-line copies quote the text, clipped", () => {
  expect(copySummary("npm run build")).toBe("Copied “npm run build”");
  expect(copySummary("x".repeat(60), { width: 10 })).toBe("Copied “xxxxxxxxx…”");
  expect(copySummary("   ")).toBe("Copied 3 blank characters");
});

test("multi-line copies count lines and show first and last", () => {
  expect(copySummary("one\ntwo\nthree\n")).toBe("Copied 3 lines: “one” … “three”");
  expect(copySummary("\n  same  \n\n")).toBe("Copied 3 lines: “same”");
  expect(copySummary("a\r\nb", { from: "The program" })).toBe("The program copied 2 lines: “a” … “b”");
});
