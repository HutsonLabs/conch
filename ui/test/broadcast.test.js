import { test, expect } from "bun:test";
import {
  BROADCAST_IDLE_MS, programOf, isAgentPane, startCast, toggleTarget, syncPanes,
  excludeAgent, fanTargets, touch, idleLeft, castLabel,
} from "../src/broadcast.js";
import { hasFrame } from "../src/termTitle.js";

const panes = (...spec) => spec.map((s) => ({ id: s.replace("*", ""), agent: s.endsWith("*") }));

test("every pane starts selected except the agents", () => {
  const c = startCast(panes("a", "b", "c*", "d"), 0);
  expect([...c.targets].sort()).toEqual(["a", "b", "d"]);
  expect(castLabel(c, 4)).toBe("Broadcasting to 3 of 4 panes");
});

test("input fans out from a target to the other targets only", () => {
  const c = startCast(panes("a", "b", "c*"), 0);
  expect(fanTargets(c, "a")).toEqual(["b"]);
  // Typing in an excluded pane stays in that pane.
  expect(fanTargets(c, "c")).toEqual([]);
  expect(fanTargets(null, "a")).toEqual([]);
});

test("⌘-click flips a pane, and a hand-picked agent stays in", () => {
  let c = startCast(panes("a", "b", "c*"), 0);
  c = toggleTarget(c, "c");
  expect(c.targets.has("c")).toBe(true);
  // The user chose it: the agent rule no longer takes it out.
  expect(excludeAgent(c, "c")).toBe(c);
  c = toggleTarget(c, "a");
  expect(fanTargets(c, "b")).toEqual(["c"]);
  // An id the broadcast never saw is not a pane of this tab.
  expect(toggleTarget(c, "zz")).toBe(c);
});

test("a target that starts an agent drops out on its own", () => {
  const c = startCast(panes("a", "b"), 0);
  const next = excludeAgent(c, "b");
  expect(next).not.toBe(c);
  expect(fanTargets(next, "a")).toEqual([]);
  // Already out: nothing to change.
  expect(excludeAgent(next, "b")).toBe(next);
});

test("a new split joins, a closed one leaves, an unchanged tab is the same state", () => {
  const c = startCast(panes("a", "b"), 0);
  expect(syncPanes(c, panes("a", "b"))).toBe(c);
  const grown = syncPanes(c, panes("a", "b", "n", "g*"));
  expect([...grown.targets].sort()).toEqual(["a", "b", "n"]);
  expect(grown.known.has("g")).toBe(true);
  const shrunk = syncPanes(grown, panes("a", "n", "g*"));
  expect([...shrunk.targets].sort()).toEqual(["a", "n"]);
  // A pane excluded by hand stays excluded across a sync — it isn't new.
  const out = toggleTarget(shrunk, "n");
  expect(syncPanes(out, panes("a", "n", "g*")).targets.has("n")).toBe(false);
});

test("ten minutes without input and the broadcast has idled out", () => {
  let c = startCast(panes("a", "b"), 1000);
  expect(idleLeft(c, 1000)).toBe(BROADCAST_IDLE_MS);
  expect(idleLeft(c, 1000 + BROADCAST_IDLE_MS)).toBe(0);
  c = touch(c, 5000);
  expect(idleLeft(c, 1000 + BROADCAST_IDLE_MS)).toBe(4000);
  expect(BROADCAST_IDLE_MS).toBe(600_000);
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
