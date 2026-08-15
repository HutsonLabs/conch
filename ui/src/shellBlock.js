// Shell blocks: a run of adjacent Bash calls renders as one disclosure.
//
// A turn that greps, builds, tests and inspects its way to an answer emits a
// dozen Bash tool_use blocks in a row, and each one used to claim a full
// .tool-run row — a wall of near-identical lines whose only distinguishing
// content (the command) is the part that gets ellipsised first. The signal a
// reader actually wants from that wall is "twelve commands ran, one failed";
// the individual commands are a drill-down.
//
// So consecutive shell calls collapse into a single block. The important
// design choice is that the collapse is purely a *reparent*: each command
// keeps the very same .tool-run element it was born as, so conv.toolRuns still
// points at it, attachToolResult still finds .trow/.tresult on it, the
// dataset.path/diff/rich contracts are untouched, and focusFold's
// ".tool-run, .tool-chip" counters (which query deep) keep counting the same
// things. Nothing downstream needs to know a block exists.
//
// A lone Bash call never sees any of this: the block only comes into being
// when a second adjacent shell call arrives, at which point the first run is
// adopted into it. That keeps the common case byte-for-byte what it was.
//
// The grouping decisions and the header wording are pure and pinned by
// ui/test/shellBlock.test.js, mirroring focusFold.js.
import { div, el, mkBtn } from "./dom.js";
import { asButton } from "./a11y.js";

/// The tools that read as "the model is at a shell". BashOutput and KillShell
/// are in because they only ever appear *about* a Bash that already ran —
/// splitting a block in half over a status poll would be arbitrary.
export function isShellTool(name) {
  return name === "Bash" || name === "BashOutput" || name === "KillShell";
}

/// What a freshly started tool run should do about the element that precedes
/// it in the same assistant message. `prevKind` is "block" (an open shell
/// block), "run" (a lone shell run, promotable), or anything else / null.
///
///   "join"    — append into the open block
///   "promote" — wrap the previous run and this one into a new block
///   "alone"   — render exactly as tool runs always have
export function shellJoinAction(name, prevKind) {
  if (!isShellTool(name)) return "alone";
  if (prevKind === "block") return "join";
  if (prevKind === "run") return "promote";
  return "alone";
}

/// Collapsed header text: "shell · 12 commands · 1 failed". Same shape as
/// focusFold's foldSummaryText — a base count, then only the counts worth
/// interrupting for. The live suffix comes last because it's the part that
/// disappears on its own.
export function shellBlockSummary({ commands = 0, failed = 0, running = 0 } = {}) {
  let s = `shell · ${commands} command${commands === 1 ? "" : "s"}`;
  if (failed > 0) s += ` · ${failed} failed`;
  if (running > 0) s += " · running…";
  return s;
}

/// The per-command status badge. "running" outranks "failed" for the same
/// reason foldLiveLabel puts the live state first: it's the state that's still
/// changing.
export function shellBadgeText({ running = false, error = false } = {}) {
  if (running) return "running";
  return error ? "failed" : "ok";
}

/// The line's leading glyph — what the eye scans down. Bash gets a prompt
/// because that's what it is; the two shell-inspecting tools get a mark that
/// reads as "about the shell above", since their input is a bash_id and there
/// is no command text to show.
export function shellPromptGlyph(name) {
  if (name === "BashOutput") return "⋯";
  if (name === "KillShell") return "✕";
  return "$";
}

/// Whether a settled block should fold itself away. The payoff of the whole
/// feature is the collapsed line, but taking the commands off screen the
/// instant they finish is only welcome when there's nothing to look at: a
/// failure is exactly what the reader opened the transcript for, and a block
/// the user has already touched is theirs, not ours.
export function shellBlockShouldFold({ running = 0, failed = 0, touched = false } = {}) {
  return running === 0 && failed === 0 && !touched;
}

// --- DOM -------------------------------------------------------------------

// What precedes `elm`'s insertion point, in the vocabulary shellJoinAction
// speaks. `dataset.shell` is set by whoever created the run/chip and holds the
// tool name, so it doubles as "this line is a shell line".
function prevKindOf(prev) {
  if (!prev) return null;
  if (prev.classList?.contains("shell-block")) return "block";
  if (prev.dataset?.shell) return "run";
  return "other";
}

function makeShellBlock() {
  const block = div("shell-block expanded");
  const head = div("shead");
  head.appendChild(el("span", "shcaret", "▸"));
  head.appendChild(el("span", "shlabel", ""));
  head.appendChild(el("span", "shdot"));
  const cmds = div("shcmds");
  block.append(head, cmds);
  head.addEventListener("click", () => {
    // A block the user has opened or closed stops auto-folding: from here on
    // its expansion is a decision, not a default.
    block.dataset.touched = "1";
    const open = block.classList.toggle("expanded");
    head.setAttribute("aria-expanded", String(open));
  });
  asButton(head, { expanded: true });
  return block;
}

// Turn a tool run (or a replayed chip) into a line inside a block. Only the
// chrome differs from a standalone run — the element, its classes, its
// datasets and its own disclosure are all the ones it already had.
function decorate(line, name) {
  line.classList.add("shell-cmd");
  const row = line.querySelector(":scope > .trow");
  if (!row) return; // a replay chip: already a single line, nothing to add
  row.insertBefore(el("span", "tprompt", shellPromptGlyph(name)), row.querySelector(".tname"));
  const caret = row.querySelector(".tcaret");
  row.insertBefore(el("span", "tbadge", ""), caret);
  if (name !== "Bash") return;
  // "Run it yourself": the command text verbatim, in a new shell tab. Hidden
  // until the streamed input has actually produced a command — a button that
  // does nothing is worse than no button — and stopPropagation'd so it doesn't
  // also toggle the row's disclosure.
  const btn = mkBtn("▶", "shrun", async (ev) => {
    ev.stopPropagation();
    const cmd = line.dataset.cmd;
    if (!cmd) return;
    // Imported lazily: terminals.js owns live panes and touches the DOM at
    // module load, which would make this module untestable and drag the whole
    // terminal graph into the chat's import chain.
    const { runInNewTab } = await import("./terminals.js");
    runInNewTab(cmd).catch(() => {});
  });
  btn.title = "Run this command in a new shell tab";
  btn.hidden = !line.dataset.cmd;
  row.insertBefore(btn, caret);
}

function adopt(block, line, name) {
  block.querySelector(":scope > .shcmds").appendChild(line);
  decorate(line, name ?? line.dataset.shell ?? "Bash");
}

/// Recompute a block's header, its per-command badges, and its live/failed
/// state. Cheap enough to call on every command start and every tool result.
export function refreshShellBlock(block) {
  if (!block) return;
  const cmds = block.querySelector(":scope > .shcmds");
  const lines = [...cmds.children];
  let failed = 0;
  let running = 0;
  for (const line of lines) {
    const badge = line.querySelector(":scope > .trow > .tbadge");
    if (!badge) continue; // replay chip — it has no result and no state
    const state = {
      running: line.classList.contains("running"),
      error: line.classList.contains("error"),
    };
    if (state.running) running++;
    else if (state.error) failed++;
    badge.textContent = shellBadgeText(state);
  }
  block.querySelector(":scope > .shead > .shlabel").textContent = shellBlockSummary({
    commands: lines.length,
    failed,
    running,
  });
  block.classList.toggle("running", running > 0);
  block.classList.toggle("failed", failed > 0);
  if (shellBlockShouldFold({ running, failed, touched: !!block.dataset.touched })) {
    block.classList.remove("expanded");
    block.querySelector(":scope > .shead").setAttribute("aria-expanded", "false");
  }
}

/// Put a freshly created tool run into `parent`, coalescing it with whatever
/// shell work immediately precedes it. Drop-in for `parent.appendChild(run)`;
/// a non-shell tool (or a shell tool with nothing shell-shaped before it)
/// takes exactly that path.
export function placeShellRun(parent, run, name) {
  if (isShellTool(name)) run.dataset.shell = name;
  const prev = parent.lastElementChild;
  const action = shellJoinAction(name, prevKindOf(prev));
  if (action === "alone") {
    parent.appendChild(run);
    return null;
  }
  let block = prev;
  if (action === "promote") {
    block = makeShellBlock();
    // In front of the run being adopted, so the block lands where the first
    // command already was and the turn's reading order doesn't shuffle.
    parent.insertBefore(block, prev);
    adopt(block, prev);
  }
  adopt(block, run, name);
  refreshShellBlock(block);
  return block;
}

/// Same, for the one-line chips replay and subagent turns render (no result,
/// no state). Returns the block the chip landed in, if any.
export function placeShellChip(parent, chip, name) {
  if (isShellTool(name)) chip.dataset.shell = name;
  const prev = parent.lastElementChild;
  const action = shellJoinAction(name, prevKindOf(prev));
  if (action === "alone") {
    parent.appendChild(chip);
    return null;
  }
  let block = prev;
  if (action === "promote") {
    block = makeShellBlock();
    parent.insertBefore(block, prev);
    adopt(block, prev);
  }
  adopt(block, chip, name);
  // Nothing in a replayed block is live or failed, so this settles it closed —
  // which is the whole point on a resume of a session that ran 200 commands.
  refreshShellBlock(block);
  return block;
}

/// Remember a shell run's full command as its input streams in, and reveal the
/// "run it" button once there is something to run. The dataset copy exists
/// because the visible summary is clipped to 120 characters and handing a
/// truncated command to a shell would be worse than offering nothing.
export function noteShellCommand(run, input) {
  if (!run?.dataset.shell) return;
  if (typeof input?.command !== "string" || !input.command) return;
  run.dataset.cmd = input.command;
  const btn = run.querySelector(":scope > .trow > .shrun");
  if (btn) btn.hidden = false;
}

/// The block a run lives in, or null. Used by attachToolResult to re-summarize
/// after a command settles, and by the running popover so a jump to a command
/// inside a folded block actually lands on something visible.
export function shellBlockOf(run) {
  return run?.closest?.(".shell-block") ?? null;
}

/// Open the block holding `run` (if any) so the run can be scrolled to. The
/// user is being taken here, so it counts as touching it — it must not fold
/// itself back up on the next tool result.
export function revealShellRun(run) {
  const block = shellBlockOf(run);
  if (!block) return;
  block.dataset.touched = "1";
  block.classList.add("expanded");
  block.querySelector(":scope > .shead")?.setAttribute("aria-expanded", "true");
}
