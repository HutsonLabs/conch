// Fence info-string → language-key normalization (ui/src/fenceLang.js).
// Pure string logic: the table the chat renderer and the vendored bundle's
// markdown codeLanguages both resolve ```lang tags through.
import { test, expect } from "bun:test";
import { fenceKey } from "../src/fenceLang.js";

test("spelled-out names alias to extension keys", () => {
  expect(fenceKey("python")).toBe("py");
  expect(fenceKey("javascript")).toBe("js");
  expect(fenceKey("typescript")).toBe("ts");
  expect(fenceKey("rust")).toBe("rs");
  expect(fenceKey("bash")).toBe("sh");
  expect(fenceKey("zsh")).toBe("sh");
  expect(fenceKey("console")).toBe("sh");
  expect(fenceKey("c++")).toBe("cpp");
  expect(fenceKey("golang")).toBe("go");
  expect(fenceKey("objective-c")).toBe("m");
});

test("extension-style tags pass through unchanged", () => {
  expect(fenceKey("js")).toBe("js");
  expect(fenceKey("py")).toBe("py");
  expect(fenceKey("toml")).toBe("toml");
  expect(fenceKey("dockerfile")).toBe("dockerfile");
});

test("case and surrounding whitespace are normalized", () => {
  expect(fenceKey("Python")).toBe("py");
  expect(fenceKey("  RUST  ")).toBe("rs");
});

test("only the first word names the language (info-string attributes)", () => {
  expect(fenceKey("js {highlight: [1,2]}")).toBe("js");
  expect(fenceKey("python title=example.py")).toBe("py");
});

test("empty / absent tags resolve to null (plain text)", () => {
  expect(fenceKey("")).toBe(null);
  expect(fenceKey("   ")).toBe(null);
  expect(fenceKey(null)).toBe(null);
  expect(fenceKey(undefined)).toBe(null);
});

test("unknown tags pass through for the language table to reject", () => {
  expect(fenceKey("notalanguage")).toBe("notalanguage");
});
