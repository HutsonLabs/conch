// The side-question panel: ask the conversation something without interrupting
// it. Opens over the composer (`/btw`, or `/btw <question>` to ask outright),
// sends a `side_question` control_request, and renders the answer in its own
// little thread — nothing here touches the transcript, because nothing here
// enters the session's history.
//
// Why it's worth a panel rather than a message: a side question is a one-off,
// tool-less model call against the live conversation's context. It costs the
// turn nothing and can be asked WHILE a turn runs — which is exactly when you
// want it ("what was that file again?" during a ten-minute refactor). The
// protocol shape and the CLI's own rules live in sideQuestionProto.js.
//
// Thread state is per-conversation and lives on `conv.sideQ`, so switching
// tabs keeps each conversation's side thread. It is deliberately NOT persisted:
// the CLI holds no side-question state either, and a detached agent's replay
// has nothing to replay — these exchanges never reach out.ndjson.
import { div, el, mkBtn } from "./dom.js";
import { getCurrent } from "./convs.js";
import { renderMarkdown } from "./markdown.js";
import { resizedHeight, clampPanelHeight, panelCeiling, MIN_PANEL_PX } from "./panelResize.js";
import { getUiState, saveUiState } from "./uistate.js";
import {
  sideQuestionRequest, sideQuestionAnswer, sideQuestionFailure, sideQuestionBlocked,
  SIDE_QUESTION_TIMEOUT_MS,
} from "./sideQuestionProto.js";

// { sendControl(conv, request, timeoutMs) -> { reqId, promise },
//   cancelControl(conv, reqId) } — injected by claude.js, which owns the
// control channel and the pending-request map.
let hooks = null;

export function initSideQuestion(h) {
  hooks = h;
}

const EMPTY = "Ask a quick side question without interrupting the conversation.";
const NO_ANSWER = "Claude didn't return an answer for this side question.";
const PENDING_GLYPH = "✻";

const pop = document.getElementById("sideq-pop");

/// Per-conversation state: the thread, and the question currently in flight.
const state = (conv) => (conv.sideQ ??= { thread: [], pending: null });

// --- the panel's own DOM, built once ---------------------------------------

const threadEl = div("sideq-thread");
const inputEl = document.createElement("textarea");
inputEl.className = "sideq-input";
inputEl.rows = 2;
inputEl.placeholder = "Ask a side question";
inputEl.setAttribute("aria-label", "Ask a side question");

const clearBtn = mkBtn("Clear", "sideq-clear", () => {
  const conv = getCurrent();
  if (!conv) return;
  clearSideQuestions(conv);
  inputEl.focus();
});
clearBtn.title = "Clear side questions";

const header = div("sideq-header");
header.appendChild(el("span", "sideq-spark", PENDING_GLYPH));
header.appendChild(el("span", "sideq-title", "Side question"));
header.appendChild(clearBtn);
header.appendChild(mkBtn("✕", "sideq-close", () => closeSideQuestions()));

const sendBtn = mkBtn("Ask", "sideq-send", () => submit());
const inputRow = div("sideq-input-row");
inputRow.appendChild(inputEl);
inputRow.appendChild(sendBtn);

// --- resize ----------------------------------------------------------------
// A thread of any length in a fixed 22rem box means scrolling to read an answer
// that would fit if the panel could grow. The grip is the panel's top edge, and
// the height it lands on is remembered — a user who wants a tall side panel
// wants it on the next question too. Geometry lives in panelResize.js.

const grip = div("sideq-grip");
grip.setAttribute("role", "separator");
grip.setAttribute("aria-orientation", "horizontal");
grip.setAttribute("aria-label", "Resize side question panel");

/// Room above the composer for the panel to grow into. The panel is absolutely
/// positioned against #chat-input-row, so its ceiling is everything from the
/// top of the chat body down to that row.
function roomAbove() {
  const body = document.getElementById("chat-body");
  const row = document.getElementById("chat-input-row");
  if (!body || !row) return NaN;
  return row.getBoundingClientRect().top - body.getBoundingClientRect().top;
}

function applyHeight(px) {
  // max-height is what the stylesheet uses to size the panel; overriding the
  // height alone would leave the CSS cap in charge and the drag would stop at
  // 22rem.
  pop.style.height = `${px}px`;
  pop.style.maxHeight = "none";
  announceHeight(px);
}

/// A focusable `role="separator"` is a window splitter, and a splitter with no
/// value is a slider a screen reader can't read out: the arrow keys move it and
/// nothing says where it landed. Report the height and the range it moves in —
/// the ceiling only when the room above the composer was actually measurable,
/// since clampPanelHeight applies no maximum when it wasn't.
function announceHeight(px) {
  grip.setAttribute("aria-valuenow", String(Math.round(px)));
  grip.setAttribute("aria-valuemin", String(MIN_PANEL_PX));
  const ceiling = panelCeiling(roomAbove());
  if (Number.isFinite(ceiling)) grip.setAttribute("aria-valuemax", String(Math.round(ceiling)));
  else grip.removeAttribute("aria-valuemax");
}

/// Restore the remembered height, re-clamped: the window may be shorter now
/// than it was when the height was chosen.
function restoreHeight() {
  const saved = getUiState().sideqHeight;
  // Never resized: the stylesheet decides the height, and the grip reports
  // whatever that turned out to be rather than going silent.
  if (!Number.isFinite(saved)) return announceHeight(pop.getBoundingClientRect().height);
  applyHeight(clampPanelHeight(saved, { available: roomAbove() }));
}

grip.addEventListener("pointerdown", (ev) => {
  if (ev.button !== 0) return;
  ev.preventDefault(); // don't start a text selection in the thread
  const startY = ev.clientY;
  const startHeight = pop.getBoundingClientRect().height;
  const available = roomAbove();
  grip.setPointerCapture(ev.pointerId);
  grip.classList.add("dragging");
  let height = startHeight;

  const move = (e) => {
    height = resizedHeight({ startHeight, startY, clientY: e.clientY, available });
    applyHeight(height);
  };
  const done = () => {
    grip.removeEventListener("pointermove", move);
    grip.classList.remove("dragging");
    saveUiState({ sideqHeight: height });
  };
  grip.addEventListener("pointermove", move);
  grip.addEventListener("pointerup", done, { once: true });
  grip.addEventListener("pointercancel", done, { once: true });
});

// Double-click the grip to hand the panel back to the stylesheet's default.
grip.addEventListener("dblclick", () => {
  pop.style.height = "";
  pop.style.maxHeight = "";
  saveUiState({ sideqHeight: null });
  announceHeight(pop.getBoundingClientRect().height);
});

// Keyboard-reachable resize: the grip is a real focus stop, so a panel that
// can only be sized by dragging isn't the only way through.
grip.tabIndex = 0;
grip.addEventListener("keydown", (ev) => {
  const step = ev.shiftKey ? 64 : 16;
  const dir = ev.key === "ArrowUp" ? 1 : ev.key === "ArrowDown" ? -1 : 0;
  if (!dir) return;
  ev.preventDefault();
  const height = clampPanelHeight(pop.getBoundingClientRect().height + dir * step, {
    available: roomAbove(),
  });
  applyHeight(height);
  saveUiState({ sideqHeight: height });
});

pop.appendChild(grip);
pop.appendChild(header);
pop.appendChild(threadEl);
pop.appendChild(inputRow);

inputEl.addEventListener("input", () => {
  sendBtn.disabled = !inputEl.value.trim();
});
inputEl.addEventListener("keydown", (ev) => {
  // Enter sends, Shift+Enter breaks the line — the composer's convention.
  // isComposing guards an IME candidate window (Enter commits the candidate).
  if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
    ev.preventDefault();
    submit();
    return;
  }
  if (ev.key === "Escape") {
    ev.preventDefault();
    closeSideQuestions();
  }
});

// --- open / close ----------------------------------------------------------

/// Open the panel, optionally with a question to ask straight away — `/btw`
/// with arguments shouldn't make the user press Enter twice.
export function openSideQuestions(question = "") {
  const conv = getCurrent();
  if (!conv) return;
  pop.hidden = false;
  restoreHeight(); // measured on open: a hidden container measures as zero
  render(conv);
  const q = String(question ?? "").trim();
  if (q) {
    inputEl.value = q;
    submit();
  }
  sendBtn.disabled = !inputEl.value.trim();
  inputEl.focus();
}

/// Hide the panel. A question already in flight is deliberately left running:
/// closing (often just Escape) shouldn't throw away a model call that's
/// seconds from landing — the answer joins the thread and is waiting when the
/// panel comes back. Withdrawing is for the cases where the answer genuinely
/// can't matter any more: superseded by a newer question, or cleared.
function closeSideQuestions() {
  pop.hidden = true;
}

/// The visible conversation changed — repaint the panel from its thread.
export function refreshSideQuestions() {
  if (pop.hidden) return;
  const conv = getCurrent();
  if (conv) render(conv);
}

/// Drop a conversation's side thread (the Clear button, and session reset —
/// the new session shares no context with these answers).
export function clearSideQuestions(conv) {
  if (!conv) return;
  withdraw(conv);
  state(conv).thread = [];
  render(conv);
}

// --- asking ----------------------------------------------------------------

function submit() {
  const conv = getCurrent();
  if (!conv) return;
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = "";
  sendBtn.disabled = true;
  ask(conv, text);
}

/// Withdraw whatever is in flight: tell the CLI to stop (it has a real
/// client→CLI `control_cancel_request` for this) and leave a cancelled row so
/// the question doesn't just vanish from the thread.
function withdraw(conv) {
  const s = state(conv);
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  p.superseded = true;
  hooks?.cancelControl?.(conv, p.reqId);
  s.thread.push(sideQuestionFailure(p.question, null, true));
}

async function ask(conv, question) {
  if (!hooks?.sendControl) return; // never initialized; nothing can be sent
  const blocked = sideQuestionBlocked(conv);
  const s = state(conv);
  if (blocked) {
    s.thread.push(sideQuestionFailure(question, blocked));
    render(conv);
    return;
  }
  // One at a time per conversation: a newer question supersedes the older,
  // matching how the CLI's other consumers treat them.
  withdraw(conv);

  const request = sideQuestionRequest(question, s.thread);
  if (!request) return;
  const { reqId, promise } = hooks.sendControl(conv, request, SIDE_QUESTION_TIMEOUT_MS);
  const inflight = { question, reqId, superseded: false };
  s.pending = inflight;
  render(conv);

  try {
    const res = await promise;
    if (inflight.superseded) return; // its cancelled row is already in the thread
    s.pending = null;
    s.thread.push(sideQuestionAnswer(question, res));
  } catch (err) {
    if (inflight.superseded) return;
    s.pending = null;
    s.thread.push(sideQuestionFailure(question, err));
  }
  render(conv);
}

// --- rendering -------------------------------------------------------------

function exchange(item) {
  const wrap = div("sideq-exchange");
  const q = div("sideq-question", item.question);
  q.title = item.question;
  wrap.appendChild(q);
  switch (item.kind) {
    case "answer": {
      const a = div("sideq-answer");
      if (item.fallbackNotice) a.appendChild(div("sideq-note", `⚠ ${item.fallbackNotice}`));
      const body = div("text-block");
      renderMarkdown(body, item.response);
      a.appendChild(body);
      wrap.appendChild(a);
      break;
    }
    case "synthetic":
      wrap.appendChild(div("sideq-note", item.notice));
      break;
    case "no-answer":
      wrap.appendChild(div("sideq-note", NO_ANSWER));
      break;
    case "error":
      wrap.appendChild(div("sideq-note err", `Failed to get an answer: ${item.message}`));
      break;
    case "cancelled":
      wrap.appendChild(div("sideq-note", "Cancelled."));
      break;
  }
  return wrap;
}

function render(conv) {
  // The panel is one element shared by every conversation: an answer arriving
  // for a background one updates its thread and nothing else.
  if (conv !== getCurrent()) return;
  const s = state(conv);
  threadEl.textContent = "";
  if (!s.thread.length && !s.pending) {
    threadEl.appendChild(div("sideq-note", EMPTY));
  } else {
    for (const item of s.thread) threadEl.appendChild(exchange(item));
    if (s.pending) {
      const wrap = div("sideq-exchange");
      const q = div("sideq-question", s.pending.question);
      q.title = s.pending.question;
      wrap.appendChild(q);
      const line = div("sideq-note");
      const glyph = el("span", "sideq-pending", PENDING_GLYPH);
      glyph.setAttribute("aria-hidden", "true");
      line.appendChild(glyph);
      line.appendChild(document.createTextNode(" Answering…"));
      wrap.appendChild(line);
      threadEl.appendChild(wrap);
    }
  }
  clearBtn.disabled = !s.thread.length && !s.pending;
  threadEl.scrollTop = threadEl.scrollHeight;
}
