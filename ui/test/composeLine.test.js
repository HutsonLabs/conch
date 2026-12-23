// Pins ui/src/composeLine.js: when the phone's compose line shows, what
// Return sends, and its history (docs/mobile.md "Typing").
import { test, expect } from "bun:test";
import { composeVisible, composeSubmit, createComposeHistory, agentInputOpen } from "../src/composeLine.js";

test("the compose line shows only at a prompt the shell announced, idle, not full screen", () => {
  expect(composeVisible({ integrated: true })).toBe(true);
  expect(composeVisible({ integrated: false })).toBe(false);
  expect(composeVisible({ integrated: true, running: true })).toBe(false);
  expect(composeVisible({ integrated: true, fullScreen: true })).toBe(false);
  expect(composeVisible()).toBe(false);
});

test("Return sends the line on one row, trailing space trimmed, then Enter", () => {
  expect(composeSubmit("git status  ")).toEqual({ line: "git status", enter: true });
  expect(composeSubmit("a\nb")).toEqual({ line: "a b", enter: true });
  expect(composeSubmit("")).toEqual({ line: "", enter: true });
  expect(composeSubmit(null)).toEqual({ line: "", enter: true });
});

test("history steps back newest first and returns to the draft", () => {
  const h = createComposeHistory(3);
  h.add("ls");
  h.add("git status");
  h.add("git status"); // no duplicate in a row
  expect(h.size).toBe(2);
  expect(h.up("draft")).toBe("git status");
  expect(h.up("git status")).toBe("ls");
  expect(h.up("ls")).toBe("ls"); // oldest: stays
  expect(h.down("ls")).toBe("git status");
  expect(h.down("git status")).toBe("draft");
  expect(h.down("draft")).toBe("draft");
  h.add("a");
  h.add("b");
  h.add("c");
  expect(h.size).toBe(3);
});

// Q5: the compose line at an agent's own input box too, never at a
// permission or choice prompt (agentSessions.js reads those).
const RULE = "─".repeat(40);
const CLAUDE_INPUT = [
  "⏺ Update(crates/conch-server/src/attach.rs)",
  "  ⎿  User rejected update to attach.rs",
  "",
  "⏺ What should I do instead?",
  "",
  RULE,
  "❯ drop stale claims in claim()",
  RULE,
  "  ⏵⏵ accept edits on (shift+tab to cycle)",
].join("\n");
const PERMISSION = [
  "⏺ Update(crates/conch-server/src/attach.rs)",
  RULE,
  " Edit file",
  " crates/conch-server/src/attach.rs",
  "",
  " Do you want to make this edit to attach.rs?",
  " ❯ 1. Yes",
  "   2. Yes, allow all edits during this session (shift+tab)",
  "   3. No, and tell Claude what to do differently (esc)",
].join("\n");
const CHOICE = [
  "⏺ Which reconnect policy should I use?",
  "",
  " ❯ 1. Exponential backoff",
  "   2. Fixed 5s",
  "   3. Type something.",
  "",
  " Enter to select · ↑/↓ to navigate · Esc to cancel",
].join("\n");

test("an agent's input box: its prompt line near the bottom, with the footer under it", () => {
  expect(agentInputOpen(CLAUDE_INPUT, { agent: true })).toBe(true);
  // The older boxed input, and the bare idle prompt.
  expect(agentInputOpen("⏺ Done.\n\n╭────────╮\n│ > hello │\n╰────────╯\n  ? for shortcuts", { agent: true })).toBe(true);
  expect(agentInputOpen("⏺ Done.\n\n> ", { agent: true })).toBe(true);
  // Only for an agent: a shell's own `>` continuation prompt isn't one.
  expect(agentInputOpen(CLAUDE_INPUT, { agent: false })).toBe(false);
  expect(agentInputOpen(CLAUDE_INPUT)).toBe(false);
});

test("never at a permission prompt or a choice, and not for a prompt line scrolled up into the transcript", () => {
  expect(agentInputOpen(PERMISSION, { agent: true })).toBe(false);
  expect(agentInputOpen(CHOICE, { agent: true })).toBe(false);
  // The user's own earlier message, quoted at the top, with the agent at work below.
  const quoted = ["> fix the resize race", "", ...Array.from({ length: 10 }, (_, i) => `⏺ step ${i}`), "", "✶ Working… (esc to interrupt)"].join("\n");
  expect(agentInputOpen(quoted, { agent: true })).toBe(false);
  expect(agentInputOpen("", { agent: true })).toBe(false);
  expect(agentInputOpen(null, { agent: true })).toBe(false);
});

test("the compose line shows at an agent's input even though the agent is a running, full-screen program", () => {
  expect(composeVisible({ agentInput: true })).toBe(true);
  expect(composeVisible({ integrated: true, running: true, fullScreen: true, agentInput: true })).toBe(true);
  expect(composeVisible({ integrated: true, running: true, agentInput: false })).toBe(false);
});
