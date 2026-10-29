// Branch a Claude Code session: explore an alternative without losing the
// original thread. Pure (ui/test/claudeBranch.test.js); the wiring is the
// transcript header's "Branch in split" (editor.js) and the ⌘⇧P row for a
// terminal running claude (keys.js), both through terminals.js
// runInNewSplit / runInNewTab.
//
// A branch is a NEW process — `claude --resume <id> --fork-session`, which
// copies the session's history under a new session id (the flags as
// `claude --help` spells them) — started in a fresh shell, the way the ⌘⇧N
// new-agent dialog starts its own: a printed command line that is exactly
// what runs. It never types into, answers or stops the session it branches
// from (noAgentControl.test.js); that one carries on as it was.
import { shq } from "./shq.js";
import { sessionIdOf } from "./claudeLog.js";

export const BRANCH_LABEL = "Branch in split";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// The command that branches `sessionId`, run from `cwd` — the directory the
/// session ran in, which is where `claude --resume` looks for it:
/// `{ ok: true, argv, text }`, text being what the shell is given (cwd
/// quoted with the new-agent dialog's shq). `{ ok: false, why }` when there
/// is no session id (or something that isn't one) or no absolute directory.
export function branchCommand({ sessionId, cwd } = {}) {
  if (!sessionId || !UUID.test(String(sessionId))) {
    return { ok: false, why: "No session id to branch — Claude hasn't said which session this is." };
  }
  const dir = String(cwd ?? "");
  if (!dir.startsWith("/") && !dir.startsWith("~")) {
    return { ok: false, why: "The session's project directory isn't known, so there is nowhere to resume it." };
  }
  const argv = ["claude", "--resume", String(sessionId), "--fork-session"];
  return { ok: true, argv, text: `cd ${shq(dir)} && ${argv.join(" ")}` };
}

/// Where a branch goes: `want` ("split", the default, or "tab") — a split
/// needs a terminal tab to split, so without one it is a new tab; null when
/// the shell budget is spent (`full`).
export function branchTarget(want = "split", { hasTab = false, full = false } = {}) {
  if (full) return null;
  if (want === "tab") return "tab";
  return hasTab ? "split" : "tab";
}

/// A transcript's branch: the session named by the log's file (a subagent's
/// log names none) and the directory its records say it ran in.
export const branchSpecOfLog = (path, log) => ({ sessionId: sessionIdOf(path), cwd: log?.cwd ?? null });

/// The transcript header's "Branch in split" (a viewActions.js text
/// button): `run(command)` with branchCommand's result when there is one,
/// else dimmed, its tooltip the reason.
export function branchAction(spec, run) {
  const b = branchCommand(spec);
  return {
    id: "claude-branch",
    label: BRANCH_LABEL,
    title: b.ok ? `Start a new Claude session from this one, in a split: ${b.text}` : b.why,
    disabled: !b.ok,
    run: () => {
      if (b.ok) run(b);
    },
  };
}
