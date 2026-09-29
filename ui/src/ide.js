// Answers IDE MCP tool calls forwarded from the Rust WebSocket server
// (ide://tool_call). A `claude` running in the terminal pane sees these as
// mcp__ide__* tools.
import { invoke, listen, ownLabel } from "./tauri.js";
import { revealFile, refreshTree } from "./tree.js";
import { activeTermId } from "./terminals.js";

function terminalContents(term, lines) {
  const buf = term.buffer.active;
  const total = buf.length;
  const start = Math.max(0, total - (lines || 200));
  const out = [];
  for (let i = start; i < total; i++) {
    out.push(buf.getLine(i)?.translateToString(true) ?? "");
  }
  return out.join("\n").replace(/\n+$/, "");
}

/// `getTerm` returns the xterm of the terminal tab in front — a `claude`
/// running in one tab reads that tab's screen, not another's.
export function initIde(getTerm) {
  listen("ide://tool_call", async (e) => {
    const { id, name, args, window: target } = e.payload;
    // Addressed to the GUI window in front (ide.rs): every other window, and
    // every browser page, stays out of it. Unaddressed (no GUI window open),
    // browser pages answer as they always have.
    if (target && target !== ownLabel) return;
    const term = getTerm();
    let result;
    try {
      switch (name) {
        case "getCurrentSelection":
          result = { text: term?.getSelection() || "" };
          break;
        case "getTerminalContents":
          result = { text: term ? terminalContents(term, args?.lines) : "" };
          break;
        case "getWorkspaceFolders": {
          const [cwd] = await invoke("session_info", { termId: activeTermId() });
          result = { folders: cwd ? [cwd] : [] };
          break;
        }
        case "openFile": {
          // Mirror the toolbar toggle: opening the panel is what roots the
          // tree, and revealFile can't expand a tree that was never listed.
          const wasOn = document.body.dataset.files === "on";
          document.body.dataset.files = "on";
          document.getElementById("files-toggle").classList.add("active");
          if (!wasOn) await refreshTree();
          const found = await revealFile(args?.filePath);
          result = { revealed: found, filePath: args?.filePath };
          break;
        }
        default:
          result = { error: `unknown tool: ${name}` };
      }
    } catch (err) {
      result = { error: String(err) };
    }
    await invoke("ide_tool_result", { id, result });
  });
}
