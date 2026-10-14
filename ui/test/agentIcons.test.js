// Pins which foreground commands (tmux's #{pane_current_command}) give a
// terminal tab an agent's icon (ui/src/agentIcons.js).
import { test, expect } from "bun:test";
import { agentOf } from "../src/agentIcons.js";

test("Claude Code by name, by npm's node + title, and by macOS's versioned binary", () => {
  expect(agentOf("claude")).toBe("claude"); // Linux: the native binary renames itself
  expect(agentOf("node", "✳ Claude Code")).toBe("claude");
  expect(agentOf("2.1.296", "✳ iceberg")).toBe("claude"); // macOS: p_comm is versions/<v>
  expect(agentOf("2.1.299", "")).toBe("claude");
});

test("other programs", () => {
  expect(agentOf("zsh")).toBeNull();
  expect(agentOf("node", "vite")).toBeNull();
  expect(agentOf("python3.12")).toBeNull();
  expect(agentOf("2.1")).toBeNull();
  expect(agentOf("vim")).toBe("vim");
  expect(agentOf("")).toBeNull();
});
