// ⌥⌘T (and ⌘T's "agent" option — the cheat sheet's "New shell / file /
// agent", the panel +'s menu): a new terminal tab running the agent's own
// TUI, in the active project's directory, on its host. The TUI is the agent
// (PRODUCT.md: interactive work goes to the CLI's own TUI); the tab is an
// ordinary shell, so the agent shows in Sessions like any other, keeps its
// holder across a restart, and ⌘⇧Y reviews it.
//
// Claude Code by default. On this machine the binary is the one the
// login-PATH resolver finds (claude.rs find_claude) — the shell the tab
// starts may not have the PATH the user's rc file sets; on an SSH host the
// host's own shell resolves `claude`.
import { invoke } from "./tauri.js";
import { activeAnchor } from "./anchors.js";
import { runInNewTab } from "./terminals.js";
import { hasLocalMachine } from "./platform.js";
import { agentCommand } from "./agentModel.js";

export async function newAgentTab() {
  const remote = !!activeAnchor()?.connection;
  const bin = !remote && hasLocalMachine ? await invoke("claude_path").catch(() => null) : null;
  return runInNewTab(agentCommand(bin));
}
