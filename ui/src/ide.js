// Answers IDE MCP tool calls forwarded from the Rust WebSocket server
// (ide://tool_call). A `claude` running in the terminal pane sees these as
// mcp__ide__* tools.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { revealFile } from "./tree.js";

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

export function initIde(term) {
  listen("ide://tool_call", async (e) => {
    const { id, name, args } = e.payload;
    let result;
    try {
      switch (name) {
        case "getCurrentSelection":
          result = { text: term.getSelection() || "" };
          break;
        case "getTerminalContents":
          result = { text: terminalContents(term, args?.lines) };
          break;
        case "getWorkspaceFolders": {
          const [cwd] = await invoke("session_info");
          result = { folders: cwd ? [cwd] : [] };
          break;
        }
        case "openFile": {
          document.body.dataset.files = "on";
          document.getElementById("files-toggle").classList.add("active");
          const found = revealFile(args?.filePath);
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
