// Start a Claude branch (claudeBranch.js) in the terminal: the transcript
// header's "Branch in new tab" (editor.js, through preview.js) and the ⌘⇧P
// row for a terminal running claude (keys.js) both land here. Loaded on
// first use — the editor and the keymap stay clear of the terminal graph.
//
// The branch runs in a shell started for it (terminals.js runInNewTab), in
// the focused panel; the session it branches from is only read — its id off
// the shared agent read (shellAgents.js) — and never typed into (noAgentControl.test.js).
import { focusedShell, runInNewTab, shellRoom } from "./terminals.js";
import { claudeOfShell } from "./shellAgents.js";
import { toast } from "./toast.js";
import { branchCommand } from "./claudeBranch.js";

/// Run a branch command (branchCommand's `{ ok, text }`) in a new tab.
export async function launchBranch(b) {
  if (!b?.ok) return false;
  if (shellRoom().full) {
    toast(`No free shell — run it yourself: ${b.text}`, "err");
    return false;
  }
  return runInNewTab(b.text);
}

/// Branch the session the focused terminal runs. Its id is known once the
/// agent read has matched the shell to Claude Code's own state; until
/// then (or for a claude this machine's state doesn't list) the toast says
/// why nothing started.
export async function branchFocusedShell() {
  const shell = focusedShell();
  if (shell?.agent !== "claude") {
    toast("The focused terminal isn't running claude.", "info");
    return false;
  }
  const known = claudeOfShell(shell.termId);
  const b = branchCommand({ sessionId: known?.sessionId, cwd: known?.cwd ?? shell.cwd });
  if (!b.ok) {
    toast(b.why, "err");
    return false;
  }
  return launchBranch(b);
}
