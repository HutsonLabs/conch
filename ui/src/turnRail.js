// The chapter rail (#5): a thin column beside the chat log with one marker per
// turn, so a session that has run for an hour has a table of contents instead
// of a scrollbar.
//
// The markers are labelled by focusFold's `summarizeTurn` — the same semantic
// line the collapsed fold row shows ("Edited 3 files · ran tests"), read off
// the same data (the per-call datasets stream.js stamps on every tool row).
// That reuse is the point: two summary paths would drift, and the rail would
// start describing a turn differently from the fold sitting inside it. Where a
// turn ran no tools at all there is nothing to summarize, so the label falls
// back to the user's own prompt — which is a better chapter title anyway, and
// is carried as the marker's tooltip either way.
//
// Layout: the rail is a real flex sibling of #chat-log inside #chat-log-wrap,
// never an absolute overlay. The pane is resizable and lives in a split
// (panelResize.js, layout.js), and an overlay would have had to re-measure on
// every drag; a flex child just gets narrower, and its own container query
// drops the labels when there is no room for them, leaving the ticks.
//
// The marker model, the label rules and the "which turn am I looking at"
// arithmetic are pure and pinned by ui/test/turnRail.test.js; DOM is below.
import { el } from "./dom.js";
import { summarizeTurn, turnCalls } from "./focusFold.js";
import { isChromeOpen, setChromeOpen } from "./chatChrome.js";
import { setPressed } from "./a11y.js";

// --- Pure model ------------------------------------------------------------

/// How many turns a conversation needs before the rail is offered. Under this
/// the whole conversation fits in a screen or two of scrollback and a table of
/// contents for it is furniture, not navigation.
export const RAIL_MIN_TURNS = 8;

/// Markers kept, newest-last. A day-long session has hundreds of turns; the
/// rail is for finding your way back to something recent, and 200 buttons is
/// already more than a reader will scan. Older turns stay reachable by
/// scrolling — the rail is an index, not the only door.
export const RAIL_CAP = 200;

/// Label budget. Shorter than SUMMARY_MAX because the rail is a column, not a
/// row: the full line lives in the tooltip.
export const RAIL_LABEL_MAX = 44;

const clip = (s, max) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

/// One turn's chapter title. Order matters: what the turn *did* beats what it
/// was asked to do, because by the time you are scanning the rail you already
/// know roughly what you asked. A turn with no tool calls has no "did", so its
/// prompt stands in; a turn with neither is numbered, never blank — an unlabelled
/// marker is a target you can't aim at.
export function railLabel({ calls = [], errors = 0, prompt = "", index = 0 } = {}) {
  const semantic = summarizeTurn({ calls, errors });
  if (semantic) return clip(semantic, RAIL_LABEL_MAX);
  const p = clip(prompt, RAIL_LABEL_MAX);
  return p || `Turn ${index + 1}`;
}

/// The rail's model: `turns` is [{calls, errors, prompt, live}] in transcript
/// order. Each marker keeps its true turn index, so capping the list never
/// renumbers the ones that survive.
export function railMarkers(turns = [], cap = RAIL_CAP) {
  const start = Math.max(0, turns.length - cap);
  return turns.slice(start).map((t, i) => {
    const index = start + i;
    return {
      index,
      label: railLabel({ ...t, index }),
      title: clip(t?.prompt, 200) || railLabel({ ...t, index }),
      failed: (t?.errors ?? 0) > 0,
      live: !!t?.live,
    };
  });
}

/// Whether the rail is worth offering at all.
export const railAvailable = (turnCount) => turnCount >= RAIL_MIN_TURNS;

/// Which marker is "the turn you are reading": the last one whose top has
/// passed a probe line a quarter of the way down the viewport. A quarter, not
/// the top edge, because the turn you are reading is the one whose text fills
/// the screen — using the very top edge flips the highlight to the next turn
/// the instant its first pixel appears, which reads as a twitch.
///
/// Sitting at the bottom always means the last turn: the final turn of a
/// session is usually short, and would otherwise never light up.
export function activeTurnIndex(tops = [], scrollTop = 0, viewportH = 0, scrollHeight = 0) {
  if (!tops.length) return -1;
  if (scrollHeight && scrollTop + viewportH >= scrollHeight - 4) return tops.length - 1;
  const probe = scrollTop + viewportH * 0.25;
  let at = 0;
  for (let i = 0; i < tops.length; i++) {
    if (tops[i] <= probe) at = i;
    else break;
  }
  return at;
}

// --- DOM -------------------------------------------------------------------
// Looked up lazily: the pure half above is imported by ui/test, where there is
// no document.

let railEl = null;
let btnEl = null;
let logEl = null;
const rail = () => (railEl ??= document.getElementById("chat-rail"));
const btn = () => (btnEl ??= document.getElementById("chat-rail-btn"));
const chatLog = () => (logEl ??= document.getElementById("chat-log"));

// What is on screen, so a repaint that would change nothing does nothing —
// the same trick stickyUi.js uses, and for the same reason: this refreshes
// from the streaming path.
let painted = "";
// Scroll targets parallel to the painted markers, plus their cached offsets.
// Offsets are only re-measured when the log's height has actually changed,
// which keeps a scroll event from turning into N getBoundingClientRect calls.
let targets = [];
let tops = [];
let topsHeight = -1;
let active = -1;
let frame = 0;
let pending = null; // the conversation the booked frame will paint
let shown = null; // the conversation the rail is painting

// The scroll target for a turn: the user message that opened it, so a jump
// lands on the prompt rather than mid-answer. Turns with no prompt above them
// (pre-turn content, a replayed transcript missing its echo) point at
// themselves.
function targetFor(turn) {
  const prev = turn.previousElementSibling;
  return prev?.classList?.contains("msg") && prev.classList.contains("user") ? prev : turn;
}

// What the user actually typed in a bubble. NOT textContent: rewind.js hangs
// a "Rewind code / Fork and rewind" action box inside every decorated bubble,
// and textContent would splice those button labels onto the end of the prompt
// — so the fallback label for a tool-less turn would read "add a chapter
// railRewind codeFork and rewind".
function promptText(msg) {
  let s = "";
  for (const n of msg.childNodes) {
    if (n.nodeType === 3) s += n.nodeValue;
    else if (n.nodeType === 1 && !n.classList.contains("rw-actions")) s += n.textContent;
  }
  return s;
}

// Everything the model needs about one turn, read straight off the DOM the
// same way focusFold's refreshTurn does — the rail must work with Focus view
// off, and refreshFold does not run then, so the fold row's own label cannot
// be trusted to exist.
function readTurn(turn) {
  const body = turn.querySelector(":scope > .turn-body");
  const prev = turn.previousElementSibling;
  const user = prev?.classList?.contains("msg") && prev.classList.contains("user") ? prev : null;
  return {
    calls: body ? turnCalls(body) : [],
    errors: body ? body.querySelectorAll(".tool-run.error").length : 0,
    live: !!body?.querySelector(".tool-run.running"),
    prompt: user ? promptText(user) : "",
  };
}

function measure() {
  const log = chatLog();
  if (!log) return;
  const base = log.getBoundingClientRect().top - log.scrollTop;
  tops = targets.map((t) => t.getBoundingClientRect().top - base);
  topsHeight = log.scrollHeight;
}

function paintActive() {
  const log = chatLog();
  const el0 = rail();
  if (!log || !el0 || el0.hidden || !targets.length) return;
  // Pinned to the bottom is the streaming case and needs no measurement at
  // all — which is exactly when measuring would be most expensive, since the
  // log grows on every frame.
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  let at;
  if (atBottom) {
    at = targets.length - 1;
  } else {
    if (topsHeight !== log.scrollHeight) measure();
    at = activeTurnIndex(tops, log.scrollTop, log.clientHeight, log.scrollHeight);
  }
  if (at === active) return;
  active = at;
  const marks = el0.children;
  for (let i = 0; i < marks.length; i++) marks[i].classList.toggle("active", i === at);
  // A 200-marker rail scrolls on its own; keeping the highlighted marker in
  // view is what makes it a position indicator rather than a decoration.
  // "nearest" so a marker already on screen moves nothing at all — including
  // any ancestor scroller.
  if (el0.scrollHeight > el0.clientHeight) marks[at]?.scrollIntoView({ block: "nearest" });
}

function markEl(m, target) {
  const b = document.createElement("button");
  b.className = "rail-mark" + (m.failed ? " failed" : "") + (m.live ? " live" : "");
  b.type = "button";
  b.title = m.title;
  b.appendChild(el("span", "rail-tick"));
  b.appendChild(el("span", "rail-label", m.label));
  b.addEventListener("click", () => {
    target.scrollIntoView({ block: "start", behavior: "smooth" });
  });
  return b;
}

/// Repaint the rail for `conv`. A no-op for a conversation that isn't mounted
/// — a background agent finishing a turn must not renumber the visible rail.
export function refreshRail(conv) {
  const el0 = rail();
  const b = btn();
  if (!el0 || !b) return;
  if (!conv || !conv.logEl?.isConnected) return;
  shown = conv;
  const turns = [...conv.logEl.querySelectorAll(":scope > .focus-turn")];
  const avail = railAvailable(turns.length);
  b.hidden = !avail;
  const open = avail && isChromeOpen(conv, "rail");
  setPressed(b, open);
  b.title = open ? "Hide the turn rail" : "Show the turn rail";
  b.setAttribute("aria-label", b.title);
  el0.hidden = !open;
  if (!open) {
    // Drop the model so a re-open re-measures rather than trusting offsets
    // taken against a layout that has since changed.
    painted = "";
    targets = [];
    tops = [];
    active = -1;
    el0.textContent = "";
    return;
  }
  const markers = railMarkers(turns.map(readTurn));
  const sig = markers
    .map((m) => `${m.index}|${m.label}|${m.failed ? "!" : ""}${m.live ? "~" : ""}`)
    .join(",");
  if (sig !== painted) {
    painted = sig;
    targets = markers.map((m) => targetFor(turns[m.index]));
    el0.replaceChildren(...markers.map((m, i) => markEl(m, targets[i])));
    topsHeight = -1; // offsets are stale by construction
    active = -1;
  }
  paintActive();
}

/// Coalesce refreshes onto a frame. Every append and every settling tool call
/// wants the rail current, and a streaming turn produces hundreds of both.
///
/// Background conversations are dropped here rather than inside the frame: a
/// background agent appending into its own detached log must not be the thing
/// that owns the pending frame, or a busy worker would starve the visible
/// conversation's rail of refreshes.
export function scheduleRail(conv) {
  if (!conv?.logEl?.isConnected) return;
  pending = conv;
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    refreshRail(pending);
  });
}

/// Wire the context-row toggle and the scroll tracking. Called once from
/// initClaudePanel.
export function initTurnRail() {
  const b = btn();
  const log = chatLog();
  b?.addEventListener("click", () => {
    if (!shown) return;
    setChromeOpen(shown, "rail", !isChromeOpen(shown, "rail"));
    refreshRail(shown);
  });
  // Passive, and coalesced onto a frame: the highlight is a reading aid, not
  // something that may cost the scroll its smoothness.
  let pending = 0;
  log?.addEventListener(
    "scroll",
    () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        paintActive();
      });
    },
    { passive: true }
  );
}
