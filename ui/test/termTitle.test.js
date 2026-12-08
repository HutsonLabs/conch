import { test, expect } from "bun:test";
import { cleanTitle, hasFrame, isAgentPane, programOf } from "../src/termTitle.js";

test("the 2.1.228+ half-circle spinner frames strip to the same label", () => {
  // Both frames of the same animation must land on one string, or the tab
  // strip re-renders on every swap — which is the whole point.
  expect(cleanTitle("◐ term.hut")).toBe("term.hut");
  expect(cleanTitle("◑ term.hut")).toBe("term.hut");
});

test("the pre-2.1.228 braille frames strip too", () => {
  // An older CLI is still a supported CLI (CLI_VERIFIED is 2.1.226).
  expect(cleanTitle("⠂ term.hut")).toBe("term.hut");
  expect(cleanTitle("⠐ term.hut")).toBe("term.hut");
});

test("the idle prefix strips as well, so busy and idle agree on the label", () => {
  expect(cleanTitle("✳ term.hut")).toBe("term.hut");
});

test("an ordinary title is untouched", () => {
  expect(cleanTitle("zsh")).toBe("zsh");
  expect(cleanTitle("~/repos/term.hut")).toBe("~/repos/term.hut");
});

test("a title that merely starts with the glyph as a character is left alone", () => {
  // No separating whitespace means it isn't a frame — it's someone's name.
  expect(cleanTitle("✳✳✳ deploy")).toBe("✳✳✳ deploy");
  expect(cleanTitle("◐◑ phases")).toBe("◐◑ phases");
});

test("only one frame is stripped", () => {
  // Repeating the strip would eat a real title that begins with a glyph.
  expect(cleanTitle("◐ ✳ nested")).toBe("✳ nested");
});

test("surrounding whitespace goes, and a frame-only title empties out", () => {
  expect(cleanTitle("  ◐   build  ")).toBe("build");
  // "" is the caller's cue to use its own `Shell N` placeholder.
  expect(cleanTitle("◐ ")).toBe("");
  expect(cleanTitle("   ")).toBe("");
});

test("nothing at all is empty, not a crash", () => {
  expect(cleanTitle(null)).toBe("");
  expect(cleanTitle(undefined)).toBe("");
});

test("the agent title convention and agent names mark a pane", () => {
  expect(hasFrame("✳ Fix the flaky test")).toBe(true);
  expect(hasFrame("zsh")).toBe(false);
  expect(isAgentPane({ title: "◐ term.hut" })).toBe(true);
  expect(isAgentPane({ title: "✳ Claude Code" })).toBe(true);
  expect(isAgentPane({ title: "Claude Code" })).toBe(true);
  expect(isAgentPane({ title: "codex: ~/repo" })).toBe(true);
  expect(isAgentPane({ title: "~/repos/term.hut" })).toBe(false);
  expect(isAgentPane({ title: "claudette.txt — vim" })).toBe(false);
  expect(isAgentPane({})).toBe(false);
});

test("the running command marks a pane, through launchers and paths", () => {
  expect(programOf("claude --resume")).toBe("claude");
  expect(programOf("FOO=1 npx -y @anthropic-ai/claude-code@latest")).toBe("claude-code");
  expect(programOf("/opt/homebrew/bin/aider --model x")).toBe("aider");
  expect(programOf("env exec gemini")).toBe("gemini");
  expect(programOf("")).toBe("");
  expect(isAgentPane({ title: "zsh", command: "npx @anthropic-ai/claude-code" })).toBe(true);
  expect(isAgentPane({ title: "zsh", command: "ls -la" })).toBe(false);
});
