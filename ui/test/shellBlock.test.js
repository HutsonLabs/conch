// Pins the shell-block grouping decisions and header wording
// (ui/src/shellBlock.js): which tools coalesce, what a new run does about the
// element before it, "shell · N commands · N failed", the per-command badge,
// and the "fold it away once it's settled and clean" rule.
import { test, expect } from "bun:test";
import {
  isShellTool,
  shellJoinAction,
  shellBlockSummary,
  shellBadgeText,
  shellPromptGlyph,
  shellBlockShouldFold,
} from "../src/shellBlock.js";

test("only the shell tools group", () => {
  expect(isShellTool("Bash")).toBe(true);
  expect(isShellTool("BashOutput")).toBe(true);
  expect(isShellTool("KillShell")).toBe(true);
  expect(isShellTool("Read")).toBe(false);
  expect(isShellTool("Task")).toBe(false);
  expect(isShellTool(undefined)).toBe(false);
});

test("a lone shell call renders exactly as before", () => {
  expect(shellJoinAction("Bash", null)).toBe("alone");
  expect(shellJoinAction("Bash", "other")).toBe("alone");
});

test("a second adjacent shell call promotes the pair into a block", () => {
  expect(shellJoinAction("Bash", "run")).toBe("promote");
  expect(shellJoinAction("BashOutput", "run")).toBe("promote");
});

test("further shell calls join the open block", () => {
  expect(shellJoinAction("Bash", "block")).toBe("join");
  expect(shellJoinAction("KillShell", "block")).toBe("join");
});

test("a non-shell tool never groups, whatever precedes it", () => {
  expect(shellJoinAction("Read", "block")).toBe("alone");
  expect(shellJoinAction("Read", "run")).toBe("alone");
  expect(shellJoinAction("Task", "block")).toBe("alone");
});

test("the header counts commands, singular/plural", () => {
  expect(shellBlockSummary({ commands: 1 })).toBe("shell · 1 command");
  expect(shellBlockSummary({ commands: 12 })).toBe("shell · 12 commands");
  expect(shellBlockSummary()).toBe("shell · 0 commands");
});

test("failures and liveness append, failures first", () => {
  expect(shellBlockSummary({ commands: 12, failed: 1 })).toBe("shell · 12 commands · 1 failed");
  expect(shellBlockSummary({ commands: 3, running: 1 })).toBe("shell · 3 commands · running…");
  expect(shellBlockSummary({ commands: 5, failed: 2, running: 1 }))
    .toBe("shell · 5 commands · 2 failed · running…");
});

test("running outranks failed in a command's badge", () => {
  expect(shellBadgeText({ running: true, error: true })).toBe("running");
  expect(shellBadgeText({ error: true })).toBe("failed");
  expect(shellBadgeText({})).toBe("ok");
  expect(shellBadgeText()).toBe("ok");
});

test("the leading glyph names what the line is", () => {
  expect(shellPromptGlyph("Bash")).toBe("$");
  expect(shellPromptGlyph("BashOutput")).toBe("⋯");
  expect(shellPromptGlyph("KillShell")).toBe("✕");
});

test("a block folds itself only when settled, clean and untouched", () => {
  expect(shellBlockShouldFold({ running: 0, failed: 0 })).toBe(true);
  expect(shellBlockShouldFold({ running: 1, failed: 0 })).toBe(false);
  expect(shellBlockShouldFold({ running: 0, failed: 1 })).toBe(false);
  expect(shellBlockShouldFold({ running: 0, failed: 0, touched: true })).toBe(false);
  expect(shellBlockShouldFold()).toBe(true);
});
