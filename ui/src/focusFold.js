// Focus view ("show only your prompts and Claude's responses" — protocol
// notes §1). The transcript is grouped into per-turn containers as it renders:
// every real user message closes the previous turn and the next appended
// element opens a new one (a fold row + a body holding everything up to the
// next user message). The structure is always built — folding itself is just
// the .focus class on the conversation root (see the .focus-turn rules in
// index.html), so flipping the toggle needs no DOM rebuild and covers turns
// completed before it flipped.
//
// A turn's default fold state is unchanged by everything below: turns land
// collapsed, and nothing here ever folds one up on its own. What is added is
// reach — a semantic summary on the collapsed row, ⌥-click / menu entries for
// the whole conversation, ⌃⌥ chords to walk the rows, and per-session memory
// of the folds the user opened.
//
// The summary-text, navigation and persistence helpers are pure and pinned by
// ui/test/focusFold.test.js; DOM construction is the second half of the file,
// mirroring shellBlock.js and resultFold.js.
import { div, el } from "./dom.js";
import { isShellTool } from "./shellBlock.js";
import { getUiState, saveUiState } from "./uistate.js";

// --- Semantic summaries ----------------------------------------------------
// "7 tool calls · 1 failed" is an honest count and a useless sentence: it says
// how much happened, never what. The collapsed row is the only thing a reader
// sees for a folded turn, so it should answer "what did this turn do to my
// repo" — and it has everything it needs to, because each tool call already
// carries its name and its most descriptive input field (stream.js toolHint,
// mirrored onto the row as data-tool / data-thint).
//
// Everything here is plain synchronous JS on purpose. The summary has to be
// identical during transcript replay and on an offline resume, where there is
// no model to ask and no network to ask over; a summary that only appears when
// a model is reachable is worse than none, because the row would change under
// the reader. Same reason it's pure: bugs in it are a unit test away, not a
// session away.

/// Which verb a tool belongs to. Names are matched exactly (the CLI's tool
/// names are stable); anything unrecognised — MCP tools, future built-ins —
/// lands in "other" and is still counted, never dropped.
export function toolBucket(name) {
  const n = String(name ?? "").trim();
  if (/^(Edit|MultiEdit|Write|NotebookEdit)$/.test(n)) return "edit";
  if (/^(Read|NotebookRead)$/.test(n)) return "read";
  if (/^(Grep|Glob|Search)$/.test(n)) return "search";
  if (isShellTool(n)) return "shell";
  if (/^Web(Fetch|Search)$/.test(n)) return "web";
  if (n === "Task") return "task";
  if (n === "TodoWrite") return "todo";
  return "other";
}

// A shell command that is recognisably a test run. Deliberately a closed list
// of runner invocations rather than a "test" keyword search: `grep test src/`
// is not a test run, and claiming it ran tests would be a lie the reader can't
// see through from a folded row.
const TEST_RE =
  /(^|[;&|]\s*)(npx\s+|bunx\s+)?(pytest|rspec|(npm|pnpm|yarn|bun)\s+(run\s+)?test|cargo\s+test|go\s+test|make\s+test|mix\s+test|dotnet\s+test|gradle\s+test|(jest|vitest|mocha|ava)\b)/i;

/// How many distinct things a bucket touched: identical hints (the same file
/// edited three times) count once, hint-less calls count individually. Never
/// below 1 — a bucket only exists because something is in it.
function distinctCount(calls) {
  const seen = new Set();
  let blank = 0;
  for (const c of calls) {
    const h = String(c?.hint ?? "").trim();
    if (h) seen.add(h);
    else blank++;
  }
  return Math.max(1, seen.size + blank);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// One-line quoting for a search pattern, clipped so a regex the length of a
// paragraph can't take the row over.
function quoted(hint) {
  const s = String(hint ?? "").replace(/\s+/g, " ").trim();
  return s.length > 24 ? `'${s.slice(0, 24)}…'` : `'${s}'`;
}

// The phrase for one bucket, lower-cased (the assembler capitalises the first).
function phraseFor(bucket, calls) {
  const n = calls.length;
  switch (bucket) {
    case "edit":
      return `edited ${plural(distinctCount(calls), "file")}`;
    case "read":
      return `read ${plural(distinctCount(calls), "file")}`;
    case "search":
      // A single search is worth quoting — it's usually the whole point of the
      // turn ("searched for 'useEffect'"); several are just a count.
      return n === 1 && String(calls[0]?.hint ?? "").trim()
        ? `searched for ${quoted(calls[0].hint)}`
        : `${n} searches`;
    case "shell":
      // Every command being a test runner is the one case where naming the
      // activity beats counting it.
      return calls.every((c) => TEST_RE.test(String(c?.hint ?? "")))
        ? "ran tests"
        : `ran ${plural(n, "command")}`;
    case "web":
      return plural(n, "web lookup");
    case "task":
      return `ran ${plural(n, "subagent")}`;
    case "todo":
      return "updated the todo list";
    default:
      return plural(n, "other call");
  }
}

// Reading order: what the turn changed, then what it ran, then what it looked
// at. Edits come first because they're the part with consequences.
const BUCKET_ORDER = ["edit", "shell", "read", "search", "web", "task", "todo", "other"];

/// Length budget for the verb phrases (the failure count is appended after and
/// is never budgeted away — see below). Roughly the width of the fold row at
/// the default scale; phrases past it are dropped rather than ellipsised, so a
/// 40-tool turn still reads as a sentence instead of a runaway line.
export const SUMMARY_MAX = 68;

/// The semantic line for a turn: `calls` is [{name, hint, error}] in the order
/// they ran. Returns null when there's nothing to describe, so the caller can
/// fall back to the count-based wording.
export function summarizeTurn({ calls = [], errors = 0 } = {}) {
  const groups = new Map();
  for (const c of calls) {
    const b = toolBucket(c?.name);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(c);
  }
  if (!groups.size) return null;
  const phrases = [];
  let len = 0;
  for (const b of BUCKET_ORDER) {
    const g = groups.get(b);
    if (!g) continue;
    const p = phraseFor(b, g);
    const cost = phrases.length ? p.length + 3 : p.length;
    // The first phrase always goes in (a summary of nothing helps no one);
    // later ones only while they fit.
    if (phrases.length && len + cost > SUMMARY_MAX) continue;
    phrases.push(p);
    len += cost;
  }
  let s = phrases.join(" · ");
  s = s.charAt(0).toUpperCase() + s.slice(1);
  // The failure count is the most important token on the row and is never
  // budgeted away — a reader scanning a folded transcript is scanning for it.
  if (errors > 0) s += ` · ${errors} failed`;
  return s;
}

/// Collapsed row text. With per-call detail (`calls`) it describes what the
/// turn did; without it — a turn whose rows carry no tool metadata, e.g. an
/// old replay — it falls back to the original "${n} tool call(s)" (+ " · N
/// failed"), and a turn with no tools at all keeps "${n} hidden step(s)".
export function foldSummaryText({ toolCalls = 0, errors = 0, hidden = 0, calls = null } = {}) {
  if (calls?.length) {
    const semantic = summarizeTurn({ calls, errors });
    if (semantic) return semantic;
  }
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

// --- Per-session fold state ------------------------------------------------
// Expansion used to be deliberately ephemeral. It can't be: a re-attach or a
// resume clears the log and rebuilds every turn from the transcript, so the
// three folds the user had opened to follow along closed themselves behind
// their back — the one moment the state mattered is the moment it was lost.
//
// So expansions are remembered under uistate's "chatFolds", keyed
// conversation-key → turn-key → true. Session-scoped in the editorOpen sense:
// clearFoldState() wipes it at launch (claude.js), so a restart starts folded
// exactly as before and only a re-attach/resume inside the running app
// restores.
//
// The turn key is the uuid of the user message that opened the turn
// (decorateUserBubble, stream.js/rewind.js) — the one identifier that survives
// replay, because the CLI hands back the same uuid for the same prompt. Index
// or text would both be wrong after a rewind or a fork. A turn with no uuid
// yet (a live prompt whose --replay-user-messages echo hasn't landed) simply
// isn't persisted: forgetting one fold is recoverable, restoring the wrong
// turn's state is not.

/// Cap on remembered turns per conversation. A day-long session has hundreds
/// of turns and the user has opened a handful; the oldest entries are the ones
/// they've scrolled past.
export const FOLD_CAP = 200;

/// A conversation's expanded-turn map from the persisted store. Always an
/// object, never null — callers index it directly.
export function savedFolds(folds, convKey) {
  const v = (folds ?? {})[convKey];
  return v && typeof v === "object" ? v : {};
}

/// The store with one turn's expansion recorded. Pure: returns a new object,
/// never mutates the input. Collapsing deletes rather than storing `false` —
/// collapsed is the default, so absence already means it. A missing turn key
/// returns the store untouched (see "not persisted" above).
export function withFoldExpanded(folds, convKey, turnKey, expanded, cap = FOLD_CAP) {
  if (!convKey || !turnKey) return folds ?? {};
  const conv = { ...savedFolds(folds, convKey) };
  if (expanded) conv[turnKey] = true;
  else delete conv[turnKey];
  // Insertion order is oldest-first for string keys, so the overflow drops the
  // turns furthest up the scrollback.
  const keys = Object.keys(conv);
  for (const k of keys.slice(0, Math.max(0, keys.length - cap))) delete conv[k];
  const next = { ...(folds ?? {}) };
  if (Object.keys(conv).length) next[convKey] = conv;
  else delete next[convKey];
  return next;
}

/// Drop every remembered expansion (launch, so a restart starts folded).
export function clearFoldState() {
  saveUiState({ chatFolds: {} });
}

// The stable key for a turn: the uuid of the user message right above it.
// Read fresh every time — the uuid is attached asynchronously when the echo
// confirms a live prompt, so a turn that had no key when it was built can grow
// one a moment later.
function turnKeyOf(turn) {
  const prev = turn.previousElementSibling;
  return (prev?.classList?.contains("msg") && prev.dataset.uuid) || null;
}

// Write one turn's expansion through to uistate. Only user gestures call this
// — the pending-permission auto-expand is ours, not theirs, and persisting it
// would leave a fold open forever because the permission was answered once.
function persistFold(conv, turn, open) {
  const key = turnKeyOf(turn);
  if (!conv?.key || !key) return;
  saveUiState({ chatFolds: withFoldExpanded(getUiState().chatFolds, conv.key, key, open) });
}

/// A real user message starts a new turn (queued rows included — they become
/// the sent bubble in place when the queue drains).
export const isTurnBoundary = (elm) =>
  !!elm.classList && elm.classList.contains("msg") && elm.classList.contains("user");

/// Set one turn's expansion and keep the row's aria + the stored state in
/// sync. `persist` is false for our own automatic expansions.
export function setTurnExpanded(conv, turn, open, persist = true) {
  const row = turn.querySelector(":scope > .focusFoldRow");
  turn.classList.toggle("expanded", open);
  row?.setAttribute("aria-expanded", String(open));
  if (persist) {
    // From here the fold is the user's decision: the restore pass must stop
    // second-guessing it for the rest of this attach.
    turn.dataset.foldUser = "1";
    persistFold(conv, turn, open);
  }
}

/// Expand or collapse every turn in a conversation (⌥-click on a fold row, and
/// the composer "+"-menu entries). Persisted like any other user gesture.
export function setAllFolds(conv, open) {
  // Folded through one store rather than one save per turn: a long session has
  // hundreds of turns, and saveUiState stringifies the whole ui state each
  // time it's called.
  let store = getUiState().chatFolds;
  for (const turn of conv.logEl.querySelectorAll(":scope > .focus-turn")) {
    setTurnExpanded(conv, turn, open, false);
    turn.dataset.foldUser = "1"; // a deliberate choice, same as a single toggle
    store = withFoldExpanded(store, conv.key, turnKeyOf(turn), open);
  }
  saveUiState({ chatFolds: store });
}

function makeTurn(conv) {
  const turn = div("focus-turn");
  const row = div("focusFoldRow timelineMessage dotProgress");
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  row.setAttribute("aria-expanded", "false");
  row.appendChild(el("span", "fchevron", "▸"));
  row.appendChild(el("span", "flabel", ""));
  row.appendChild(el("span", "flive", ""));
  const body = div("turn-body");
  const toggle = () => setTurnExpanded(conv, turn, !turn.classList.contains("expanded"));
  row.addEventListener("click", (ev) => {
    // ⌥-click acts on the whole conversation, in the direction this row was
    // about to go — the same "modifier widens the gesture" convention the tree
    // uses for ⇧/⌘-click. ⌥ (not ⌘) because ⌘-click is the app's "jump to"
    // modifier elsewhere and a fold row is not a jump.
    if (ev.altKey) {
      setAllFolds(conv, !turn.classList.contains("expanded"));
      return;
    }
    toggle();
  });
  row.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (ev.altKey) setAllFolds(conv, !turn.classList.contains("expanded"));
      else toggle();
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
    const { turn, body } = makeTurn(conv);
    conv.logEl.appendChild(turn);
    conv.turnEl = turn;
    conv.turnBody = body;
    conv.turnPending = false;
  }
  return conv.turnBody;
}

/// What each tool row in a turn was: its name and its most descriptive input
/// field, both stamped on the element by stream.js (data-tool / data-thint) so
/// the summary never has to re-parse rendered text. Falls back to the visible
/// name for rows that predate the datasets — the summary degrades to counts
/// rather than lying.
///
/// Exported for turnRail.js: the chapter rail labels its markers with
/// summarizeTurn over exactly these calls, so a marker and the fold row inside
/// the turn it points at can never describe that turn differently.
export function turnCalls(body) {
  return [...body.querySelectorAll(".tool-run, .tool-chip")].map((e) => ({
    name: e.dataset.tool || e.querySelector(".tname")?.textContent?.replace(/^↳\s*/, "") || "",
    hint: e.dataset.thint || "",
    error: e.classList.contains("error"),
  }));
}

// Re-apply the remembered expansion for a turn, at most once per turn key.
// Runs on every refresh because the key (the user message's uuid) can arrive
// after the turn is built, and stands down the moment the user touches the
// fold themselves.
function restoreFold(conv, turn) {
  if (turn.dataset.foldUser) return;
  const key = turnKeyOf(turn);
  if (!key || !conv?.key || turn.dataset.foldKey === key) return;
  turn.dataset.foldKey = key;
  if (savedFolds(getUiState().chatFolds, conv.key)[key]) setTurnExpanded(conv, turn, true, false);
}

// Recompute one turn's fold: final-message marking, summary text, live label,
// dot state, the pending-permission auto-expand, and the remembered expansion.
function refreshTurn(conv, turn) {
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
  row.querySelector(".flabel").textContent = foldSummaryText({
    toolCalls,
    errors,
    hidden,
    calls: turnCalls(body),
  });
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
    setTurnExpanded(conv, turn, true, false); // ours, not the user's — not stored
  }
  restoreFold(conv, turn);
}

// --- Keyboard navigation ---------------------------------------------------

/// Which fold row ⌃⌥↑ / ⌃⌥↓ moves to: `dir` is +1/-1, `current` the focused
/// row's index (-1 for "focus is elsewhere"). Clamped rather than wrapped —
/// walking off the end of a transcript and landing back at the top reads as a
/// jump, not a step. Returns -1 when there is nothing to move to.
export function nextFoldIndex(count, current, dir) {
  if (count <= 0) return -1;
  if (current < 0) return dir > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, current + (dir > 0 ? 1 : -1)));
}

/// The conversation's fold rows, in document order. Empty when Focus view is
/// off — the rows are `display: none` then, and focusing an invisible row is
/// how keyboard traps get made.
export function foldRows(conv) {
  if (!conv?.logEl?.classList.contains("focus")) return [];
  // Also nothing while the chat pane is off screen (or this conversation is a
  // background one, rendering into its own detached log): focusing a row the
  // user cannot see would move the caret somewhere invisible and swallow the
  // chord that did it.
  if (!conv.logEl.isConnected || document.body.dataset.claude !== "on") return [];
  return [...conv.logEl.querySelectorAll(":scope > .focus-turn > .focusFoldRow")];
}

/// Move focus to the previous/next fold row. Returns false when there is
/// nowhere to go, so the key handler can decline and leave the chord alone.
export function moveFoldFocus(conv, dir) {
  const rows = foldRows(conv);
  const at = rows.indexOf(document.activeElement?.closest?.(".focusFoldRow"));
  const next = nextFoldIndex(rows.length, at, dir);
  if (next < 0 || rows[next] === rows[at]) return false;
  rows[next].focus();
  rows[next].scrollIntoView({ block: "nearest" });
  return true;
}

/// Toggle the fold row that has focus; with focus elsewhere in the app, the
/// last one (the turn being read) — so the chord always does something visible
/// rather than silently depending on where the caret happens to be.
export function toggleFocusedFold(conv) {
  const rows = foldRows(conv);
  if (!rows.length) return false;
  const row = document.activeElement?.closest?.(".focusFoldRow");
  const target = rows.includes(row) ? row : rows[rows.length - 1];
  const turn = target.parentElement;
  setTurnExpanded(conv, turn, !turn.classList.contains("expanded"));
  target.focus();
  return true;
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
  if (turn) refreshTurn(conv, turn);
}

/// Recompute every fold in the conversation (the toggle flipping on, replayed
/// transcripts, turns completed before the flip).
export function refreshAllFolds(conv) {
  for (const turn of conv.logEl.querySelectorAll(":scope > .focus-turn")) refreshTurn(conv, turn);
}
