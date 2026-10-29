// Start a Claude branch (claudeBranch.js) in the terminal: the transcript
// header's "Branch in split" (editor.js, through preview.js) and the ⌘⇧P
// rows for a terminal running claude (keys.js) both land here. Loaded on
// first use — the editor and the keymap stay clear of the terminal graph.
//
// The branch runs in a shell started for it (terminals.js runInNewSplit /
// runInNewTab); the session it branches from is only read — its id off the
// Sessions view's cards — and never typed into (noAgentControl.test.js).
import { focusedShell, runInNewSplit, runInNewTab, shellRoom } from "./terminals.js";
import { claudeOfShell } from "./agentSessionsUi.js";
import { toast } from "./toast.js";
import { branchCommand, branchTarget } from "./claudeBranch.js";

/// Run a branch command (branchCommand's `{ ok, text }`) in a new split, or a
/// new tab when asked or when there is no terminal tab to split.
export async function launchBranch(b, want = "split") {
  if (!b?.ok) return false;
  const where = branchTarget(want, shellRoom());
  if (!where) {
    toast(`No free shell — run it yourself: ${b.text}`, "err");
    return false;
  }
  return where === "split" ? runInNewSplit(b.text) : runInNewTab(b.text);
}

/// Branch the session the focused terminal runs. Its id is known once the
/// Sessions view has matched the shell to Claude Code's own state; until
/// then (or for a claude this machine's state doesn't list) the toast says
/// why nothing started.
export async function branchFocusedShell(want = "split") {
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
  return launchBranch(b, want);
}
