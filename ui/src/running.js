// Live inventory of everything a conversation currently has in flight, and the
// popover that shows it.
//
// The transcript already marks each in-flight tool with a pulsing dot, but it
// scrolls away, and the status bar only ever names the tool that started *last*
// — so parallel calls hide each other. This module keeps the full set, which
// also covers the two things that were previously invisible:
//
//   - a subagent's own tool calls, nested under the Task that spawned them
//     (they arrive as complete assistant messages carrying parent_tool_use_id);
//   - background shells, which return their tool_result immediately and then
//     keep running with nothing on screen. Those outlive the turn, so they are
//     retired by a BashOutput status / KillShell rather than by their own result.
//   - background tasks (task_started/… system events — a background
//     /code-review, a context:fork skill), which likewise outlive the turn and
//     are retired by their task_notification (see controlProto.applyTaskEvent).
import { div, el, mkBtn } from "./dom.js";
import { getCurrent } from "./convs.js";
import { applyStatusBar } from "./chatStatus.js";
import { applyTaskEvent } from "./controlProto.js";
import { asButton } from "./a11y.js";
import { revealShellRun } from "./shellBlock.js";

const pop = document.getElementById("running-pop");

const runs = (conv) => (conv.running ??= new Map()); // tool_use_id -> entry

export const runCount = (conv) => (conv?.running?.size ?? 0);

/// Entries whose work outlives the turn that started them. Their presence is
/// why the status bar can read "running" while the conversation is idle.
const shells = (conv) =>
  [...runs(conv).values()].filter((e) => e.kind === "shell");

// Repaint whatever surfaces the registry, but only for the visible conv —
// background conversations already report through their anchor chip.
function changed(conv) {
  if (conv !== getCurrent()) return;
  applyStatusBar();
  if (!pop.hidden) render(conv);
}

export function startRun(conv, id, name, summary, parentId = null) {
  if (!id) return;
  runs(conv).set(id, {
    id,
    name: name ?? "tool",
    summary: summary ?? "",
    parentId,
    start: Date.now(),
    kind: "tool",
    shellId: null,
  });
  changed(conv);
}

/// Called as a tool's input streams in: the summary sharpens, and `Bash` only
/// reveals itself as a background shell once `run_in_background` has arrived.
export function updateRun(conv, id, summary, input) {
  const e = runs(conv).get(id);
  if (!e) return;
  e.summary = summary ?? e.summary;
  if (e.name === "Bash" && input?.run_in_background) e.background = true;
  // Remember what a shell-inspecting call is asking about, so its result can
  // retire the right shell.
  if (e.name === "BashOutput") e.watches = input?.bash_id ?? e.watches;
  if (e.name === "KillShell") e.watches = input?.shell_id ?? e.watches;
  changed(conv);
}

// "Command running in background with ID: bash_3" — the id is the only part of
// the wording we depend on.
const SHELL_ID = /\bbash_[0-9a-z]+\b/i;
// BashOutput reports the shell's state; anything but `running` means it's over.
const SHELL_STATUS = /<status>\s*([a-z]+)\s*<\/status>/i;

/// A tool_result landed. Usually that retires the entry — except for a
/// background Bash, which is only just getting started.
export function endRun(conv, id, text, isError) {
  const e = runs(conv).get(id);
  if (!e) return;
  if (e.background && !isError) {
    e.kind = "shell";
    e.background = false;
    e.shellId = text?.match(SHELL_ID)?.[0] ?? null;
    e.summary = e.summary || "background shell";
    changed(conv);
    return;
  }
  runs(conv).delete(id);
  // A BashOutput/KillShell that reports its target is finished retires the
  // shell too. Without an id to match on, a lone shell is unambiguous.
  if (e.watches || e.name === "KillShell") {
    const done =
      e.name === "KillShell" ? !isError : !/^running$/i.test(text?.match(SHELL_STATUS)?.[1] ?? "");
    if (done) {
      const live = shells(conv);
      const target =
        live.find((s) => s.shellId && s.shellId === e.watches) ??
        (live.length === 1 ? live[0] : null);
      if (target) runs(conv).delete(target.id);
    }
  }
  changed(conv);
}

/// The turn ended. Anything still listed as a tool never got a result — an
/// interrupt, an error, a stream cut short — so it isn't running any more.
/// Shells and background tasks are the exception: outliving the turn is the
/// whole point of them.
export function settleRuns(conv) {
  for (const [id, e] of runs(conv)) if (e.kind === "tool") runs(conv).delete(id);
  changed(conv);
}

/// One background-task lifecycle event (system task_* /
/// background_tasks_changed). The registry reduction is pure
/// (controlProto.applyTaskEvent); this wires it to the popover repaint and
/// hands the caller the transcript line, if the event earned one.
export function taskEvent(conv, m) {
  const r = applyTaskEvent(runs(conv), m);
  if (r.changed) changed(conv);
  return r.line;
}

/// Session boundaries (new session, attach, exit) invalidate every entry —
/// including background shells, whose host process is gone with the CLI.
export function clearRuns(conv) {
  conv.running?.clear();
  changed(conv);
}

// --- Popover ---------------------------------------------------------------

const age = (start) => `${Math.max(0, Math.round((Date.now() - start) / 1000))}s`;

// Parents first, each followed by its own subtree, so a Task and the tools it
// is running read as one group — recursively, since a forwarded subagent can
// run Tasks of its own (depth-2+ nests under the right chip).
function ordered(conv) {
  const all = [...runs(conv).values()];
  const out = [];
  const push = (e) => {
    out.push(e);
    for (const c of all) if (c.parentId === e.id) push(c);
  };
  for (const e of all) {
    if (e.parentId && runs(conv).has(e.parentId)) continue;
    push(e);
  }
  return out;
}

function render(conv) {
  pop.textContent = "";
  for (const e of ordered(conv)) {
    const nested = e.parentId && runs(conv).has(e.parentId);
    const kindCls = e.kind === "shell" ? " shell" : e.kind === "bgtask" ? " task" : "";
    const item = div("run-item" + (nested ? " child" : "") + kindCls);
    item.appendChild(div("run-dot" + kindCls));
    item.appendChild(el("span", "run-name", e.name));
    // A task's live progress (last tool, token spend) rides in the summary.
    item.appendChild(el("span", "run-sum", e.detail ? `${e.summary} · ${e.detail}` : e.summary));
    item.appendChild(el("span", "run-age", age(e.start)));

    // A shell has no result coming to clear it, so it needs a manual out.
    if (e.kind === "shell") {
      const x = mkBtn("×", "run-drop", (ev) => {
        ev.stopPropagation();
        runs(conv).delete(e.id);
        if (!runCount(conv)) closeRunningPop();
        changed(conv);
      });
      x.title = "Stop tracking this shell (doesn't kill it)";
      item.appendChild(x);
    }

    // Subagent tools render as flat chips with no element of their own, so
    // only the runs we can actually scroll to advertise themselves as links.
    const block = conv.toolRuns?.get(e.id);
    if (block) {
      item.classList.add("linked");
      item.addEventListener("click", () => {
        // A command inside a folded shell block is display:none — scrolling to
        // it would land on nothing, so open its block first.
        revealShellRun(block);
        block.scrollIntoView({ block: "center" });
        block.classList.add("flash");
        setTimeout(() => block.classList.remove("flash"), 900);
        closeRunningPop();
      });
      asButton(item, { label: `Jump to ${e.name}` });
    }
    pop.appendChild(item);
  }
}

export function closeRunningPop() {
  pop.hidden = true;
}

export function toggleRunningPop() {
  const conv = getCurrent();
  if (!conv || !runCount(conv)) return closeRunningPop();
  pop.hidden = !pop.hidden;
  if (!pop.hidden) render(conv);
}

/// Called on the 1s tick so elapsed times advance while it's open.
export function tickRunningPop() {
  const conv = getCurrent();
  if (!pop.hidden && conv) render(conv);
}

// Clicking anywhere else dismisses it; the status bar toggles it itself, so it
// must not double-handle its own click.
document.addEventListener("click", (e) => {
  if (pop.hidden) return;
  if (pop.contains(e.target) || document.getElementById("chat-status")?.contains(e.target)) return;
  closeRunningPop();
});

/// Status-bar text for the current set: the single running tool's name, or a
/// count once there's more than one thing to name.
export function runSummary(conv) {
  const n = runCount(conv);
  if (n > 1) return `${n} running`;
  const only = runs(conv).values().next().value;
  return only ? only.name : null;
}

/// What the bar says when the conversation is idle but shells are still alive.
export function shellSummary(conv) {
  const live = shells(conv);
  if (!live.length) return null;
  const oldest = live.reduce((a, b) => (a.start < b.start ? a : b));
  return `${live.length} background shell${live.length > 1 ? "s" : ""} · ${age(oldest.start)}`;
}

/// Same, for background tasks — they too keep working after the turn ends.
export function taskSummary(conv) {
  const live = [...runs(conv).values()].filter((e) => e.kind === "bgtask");
  if (!live.length) return null;
  const oldest = live.reduce((a, b) => (a.start < b.start ? a : b));
  return `${live.length} background task${live.length > 1 ? "s" : ""} · ${age(oldest.start)}`;
}
