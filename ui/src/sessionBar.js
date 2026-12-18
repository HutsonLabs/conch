// The session screen's bottom bar, pure (design/iphone/session.html A, note
// 4; design/plans/iphone-redesign.md §3 "Session", Q9): the project's
// sessions in their order, the one on screen and the neighbour peeking in by
// name, a horizontal swipe on the bar → the next or the previous session (the
// way Safari's bottom bar swipes between tabs), and what VoiceOver reads for
// it as an adjustable ("2 of 3, claude · term.hut, waiting on you"; swipe up
// or down to change). The bar owns this gesture: a swipe on the terminal
// itself is the terminal's (scroll, select), and the left edge is Back's
// (mobileNav.js edgeStart).
//
// No DOM. mobileSession.js draws it and feeds it the project's terminal tabs
// (mobileTabs.js mergeTabs, in the strip's order) with their dots
// (mobileTabs.js tabDot over terminals.js tabStates). Nothing here answers,
// stops or removes an agent: it only says which session is next.
import { stateOf } from "./mobileStates.js";

/// The swipe's thresholds, in pt and pt/ms: past `distance`, or a flick
/// faster than `flick` that went at least `flickMin` the same way; and more
/// sideways than `slope` × up or down.
export const SWIPE = { distance: 56, flick: 0.35, flickMin: 16, slope: 1.2 };

/// The dots the bar draws at most; past that, a window around the current.
const MAX_DOTS = 7;

const RUNNING = { kind: "working", word: "Running", glyph: "working", tone: "working", label: "running" };

/// A session's state as shape + word (mobileStates.js), from its tab: the
/// server's while it isn't connected (states B, C); an agent waiting on you
/// (its tab's dot "wait"), working ("run") or between turns (done); a shell
/// running a command; null for a shell at its prompt (nothing to say).
/// `card`, when the shared read has this session's agent card, wins over the
/// dot.
export function sessionState({ agent = null, dot = "", serverState = null, card = null } = {}) {
  if (serverState && serverState.state && serverState.state !== "connected") return stateOf(serverState);
  if (card) return stateOf(card);
  if (agent) return stateOf({ status: dot === "wait" ? "waiting" : dot === "run" ? "working" : "done" });
  return dot === "run" ? { ...RUNNING } : null;
}

/// A time as the mockups print it beside a state: "now", "2m", "2h", "3d".
export function ago(ms, now = Date.now()) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const m = Math.floor(Math.max(0, now - ms) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/// "claude · term.hut": the session, then its project.
export const heading = (s) => (s?.project ? `${s.title} · ${s.project}` : s?.title ?? "");

/// The title capsule's second line: the state's word, and how long it's been
/// so when the session says ("Waiting on you · 2m"). Empty for no state.
export function stateLine(s) {
  if (!s?.state?.word) return "";
  return s.ago && s.state.kind === "waiting" ? `${s.state.word} · ${s.ago}` : s.state.word;
}

/// When the card's state began, in ms, as far as the cards know: its last
/// activity (seconds, as the cards carry it). Null without one.
const cardSince = (card) => (typeof card?.activity === "number" ? card.activity * 1000 : null);

/// The bar's model. `sessions`: the project's sessions in order, each
/// `{ ref, title, agent, dot, branch?, server?, activity?, serverState?, card? }`
/// (`card` the session's agent card: its state wins over the dot, "Ended ·
/// 21:27" included, and its activity is the time beside "Waiting on you");
/// `current`: the ref on screen; `project`: its name. Returns
/// `{ sessions, count, index, current, prev, next, peek, project }`, every
/// session dressed with its `state`, `sub` ("main · studio"), `heading` and
/// `ago`; `index` -1 (and no current) when `current` isn't among them.
export function barModel({ sessions = [], current = null, project = "", now = Date.now() } = {}) {
  const list = sessions.map((s) => {
    const state = sessionState(s);
    return {
      ref: s.ref,
      title: s.title ?? "",
      agent: s.agent ?? null,
      project,
      state,
      ago: ago(s.activity ?? cardSince(s.card), now),
      sub: [s.branch, s.server].filter(Boolean).join(" · "),
      heading: project ? `${s.title} · ${project}` : s.title ?? "",
    };
  });
  const index = list.findIndex((s) => s.ref === current);
  const at = (i) => (index >= 0 && i >= 0 && i < list.length ? list[i] : null);
  const prev = at(index - 1);
  const next = at(index + 1);
  const near = next ? { dir: "next", s: next } : prev ? { dir: "prev", s: prev } : null;
  return {
    sessions: list,
    count: list.length,
    index,
    current: at(index),
    prev,
    next,
    peek: near ? { dir: near.dir, ref: near.s.ref, title: near.s.title } : null,
    project,
  };
}

/// A swipe on the bar that ended `dx` pt sideways (and `dy` up or down) at
/// `velocity` pt/ms (signed, + rightward): "next" (leftward, the next
/// session slides in from the right), "prev", or "none" (it springs back).
export function swipe(dx, velocity = 0, { dy = 0 } = {}) {
  if (!Number.isFinite(dx) || dx === 0) return "none";
  if (Math.abs(dx) < SWIPE.slope * Math.abs(dy || 0)) return "none";
  const dir = dx < 0 ? "next" : "prev";
  if (Math.abs(dx) >= SWIPE.distance) return dir;
  const v = Number.isFinite(velocity) ? velocity : 0;
  if (Math.abs(dx) >= SWIPE.flickMin && Math.abs(v) >= SWIPE.flick && Math.sign(v) === Math.sign(dx)) return dir;
  return "none";
}

/// The ref `dir` ("next" | "prev") leads to from the current one, or null at
/// either end (the bar doesn't wrap) or for "none".
export function step(model, dir) {
  if (dir === "next") return model?.next?.ref ?? null;
  if (dir === "prev") return model?.prev?.ref ?? null;
  return null;
}

/// VoiceOver's adjustable: swipe up (increment) is the next session, down
/// (decrement) the previous.
export const increment = (model) => step(model, "next");
export const decrement = (model) => step(model, "prev");

/// What VoiceOver reads as the bar's value: "2 of 3, claude · term.hut,
/// waiting on you". Empty with no current session.
export function valueText(model) {
  const s = model?.current;
  if (!s) return "";
  return [`${model.index + 1} of ${model.count}`, s.heading, s.state?.label].filter(Boolean).join(", ");
}

/// The page dots, true for the current (drawn long): one per session, and
/// past seven a window of seven that keeps the current one in it.
export function dots(model) {
  const n = model?.count ?? 0;
  const i = Math.max(0, model?.index ?? 0);
  if (n <= MAX_DOTS) return Array.from({ length: n }, (_, k) => k === model.index);
  const start = Math.min(Math.max(0, i - Math.floor(MAX_DOTS / 2)), n - MAX_DOTS);
  return Array.from({ length: MAX_DOTS }, (_, k) => start + k === model.index);
}
