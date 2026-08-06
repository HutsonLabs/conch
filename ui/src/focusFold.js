// Focus view ("show only your prompts and Claude's responses" — protocol
// notes §1). The transcript is grouped into per-turn containers as it renders:
// every real user message closes the previous turn and the next appended
// element opens a new one (a fold row + a body holding everything up to the
// next user message). The structure is always built — folding itself is just
// the .focus class on the conversation root (see the .focus-turn rules in
// index.html), so flipping the toggle needs no DOM rebuild and covers turns
// completed before it flipped.
//
// The summary-text builders are pure and pinned by ui/test/focusFold.test.js.
import { div, el } from "./dom.js";

/// Collapsed row text: "${n} tool call(s)" (+ " · N failed") when the turn ran
/// tools, else "${n} hidden step(s)" (min 1).
export function foldSummaryText({ toolCalls = 0, errors = 0, hidden = 0 } = {}) {
  if (toolCalls > 0) {
    const base = `${toolCalls} tool call${toolCalls === 1 ? "" : "s"}`;
    return errors > 0 ? `${base} · ${errors} failed` : base;
  }
  const n = Math.max(1, hidden);
  return `${n} hidden step${n === 1 ? "" : "s"}`;
}

/// The pulsing in-progress label, or null when the turn is settled. A pending
/// permission outranks a running tool — the user is the one being waited on.
export function foldLiveLabel({ waitingPerm = false, runningTool = null } = {}) {
  if (waitingPerm) return "Waiting for permission…";
  if (runningTool) return `Running ${runningTool}…`;
  return null;
}

/// A real user message starts a new turn (queued rows included — they become
/// the sent bubble in place when the queue drains).
export const isTurnBoundary = (elm) =>
  !!elm.classList && elm.classList.contains("msg") && elm.classList.contains("user");

function makeTurn() {
  const turn = div("focus-turn");
  const row = div("focusFoldRow timelineMessage dotProgress");
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  row.setAttribute("aria-expanded", "false");
  row.appendChild(el("span", "fchevron", "▸"));
  row.appendChild(el("span", "flabel", ""));
  row.appendChild(el("span", "flive", ""));
  const body = div("turn-body");
  // Expansion is ephemeral per-fold state (never persisted).
  const toggle = () => {
    const open = turn.classList.toggle("expanded");
    row.setAttribute("aria-expanded", String(open));
  };
  row.addEventListener("click", toggle);
  row.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggle();
    }
  });
  turn.append(row, body);
  return { turn, body };
}

/// Where convs.append should put `elm`: the log root for pre-turn content and
/// user messages (which also close the current turn), else the current turn's
/// body — created on demand for the first element after a user message.
export function turnTarget(conv, elm) {
  // Self-healing after a log clear (re-attach, resume, reset): the old body no
  // longer lives under this conversation's log, so drop the stale handles.
  if (conv.turnBody && !conv.logEl.contains(conv.turnBody)) {
    conv.turnEl = conv.turnBody = null;
    conv.turnPending = false;
  }
  if (isTurnBoundary(elm)) {
    conv.turnEl = conv.turnBody = null;
    conv.turnPending = true; // the next append opens this turn's fold
    return conv.logEl;
  }
  if (!conv.turnBody) {
    if (!conv.turnPending) return conv.logEl; // session lines, welcome, resume card
    const { turn, body } = makeTurn();
    conv.logEl.appendChild(turn);
    conv.turnEl = turn;
    conv.turnBody = body;
    conv.turnPending = false;
  }
  return conv.turnBody;
}

// Recompute one turn's fold: final-message marking, summary text, live label,
// dot state, and the pending-permission auto-expand.
function refreshTurn(turn) {
  const row = turn.querySelector(":scope > .focusFoldRow");
  const body = turn.querySelector(":scope > .turn-body");
  if (!row || !body) return;
  const kids = [...body.children];
  // Kept visible when collapsed: the final assistant text message — the last
  // one carrying a non-empty text block.
  let final = null;
  for (const k of kids) {
    if (
      k.classList.contains("msg") &&
      k.classList.contains("assistant") &&
      [...k.querySelectorAll(".text-block")].some((t) => t.textContent.trim())
    ) {
      final = k;
    }
  }
  for (const k of kids) k.classList.toggle("turn-final", k === final);
  const toolCalls = body.querySelectorAll(".tool-run, .tool-chip").length;
  const errors = body.querySelectorAll(".tool-run.error").length;
  const hidden = kids.filter((k) => k !== final).length;
  row.querySelector(".flabel").textContent = foldSummaryText({ toolCalls, errors, hidden });
  const pendingPerm = body.querySelector(".perm-card:not(.resolved):not(.q-card)");
  const runningName = body.querySelector(".tool-run.running .tname");
  const live = foldLiveLabel({
    waitingPerm: !!pendingPerm,
    runningTool: runningName?.textContent || null,
  });
  row.querySelector(".flive").textContent = live ?? "";
  row.classList.toggle("live", !!live);
  const failed = errors > 0 || !!body.querySelector(":scope > .err-line");
  row.classList.toggle("dotProgress", !!live);
  row.classList.toggle("dotFailure", !live && failed);
  row.classList.toggle("dotSuccess", !live && !failed);
  // A fold holding a pending permission card auto-expands, once, so the prompt
  // is answerable — AskUserQuestion excepted (notes §1; its card renders
  // through the fold's always-visible rules instead).
  if (pendingPerm && !turn.dataset.autoExp) {
    turn.dataset.autoExp = "1";
    turn.classList.add("expanded");
    row.setAttribute("aria-expanded", "true");
  }
}

/// Refresh the turn currently receiving output. Gated on the .focus class:
/// with the view off nothing reads the fold, and refreshAllFolds recomputes
/// everything when the toggle flips on.
export function refreshFold(conv) {
  if (!conv.logEl.classList.contains("focus")) return;
  let turn = conv.turnEl && conv.logEl.contains(conv.turnEl) ? conv.turnEl : null;
  if (!turn) {
    const turns = conv.logEl.querySelectorAll(":scope > .focus-turn");
    turn = turns[turns.length - 1] ?? null;
  }
  if (turn) refreshTurn(turn);
}

/// Recompute every fold in the conversation (the toggle flipping on, replayed
/// transcripts, turns completed before the flip).
export function refreshAllFolds(conv) {
  for (const turn of conv.logEl.querySelectorAll(":scope > .focus-turn")) refreshTurn(turn);
}
