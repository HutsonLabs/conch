// Pins ui/src/sessionBar.js: the session screen's bottom bar (design/iphone/
// session.html A, note 4; Q9): the project's sessions in order, the current
// one and the neighbour peeking in, a swipe on the bar → the next or the
// previous session, and what VoiceOver reads for it as an adjustable
// ("2 of 3, claude · term.hut, waiting on you"; swipe up or down to change).
import { test, expect } from "bun:test";
import {
  SWIPE, barModel, sessionState, swipe, step, increment, decrement, valueText, ago, stateLine, heading, dots,
} from "../src/sessionBar.js";

const NOW = Date.UTC(2026, 11, 18, 9, 41);
const S = (ref, title, extra = {}) => ({ ref, title, agent: null, dot: "", ...extra });
// Session A's project: claude waiting, a second claude working, a shell.
const sessions = [
  S("term:tab1", "claude", { agent: "claude", dot: "wait", branch: "main", server: "studio", activity: NOW - 2 * 60_000 }),
  S("term:tab2", "zsh", { branch: "main", server: "studio" }),
  S("term:tab3", "claude", { agent: "claude", dot: "run", branch: "ios-now", server: "studio" }),
];

test("the bar: the project's sessions in their order, the current one, its neighbours", () => {
  const m = barModel({ sessions, current: "term:tab2", project: "term.hut", now: NOW });
  expect(m.sessions.map((s) => s.ref)).toEqual(["term:tab1", "term:tab2", "term:tab3"]);
  expect([m.index, m.count]).toEqual([1, 3]);
  expect(m.current.ref).toBe("term:tab2");
  expect(m.prev.ref).toBe("term:tab1");
  expect(m.next.ref).toBe("term:tab3");
  // The subtitle under the name: its branch and its server ("main · studio").
  expect(m.sessions[0].sub).toBe("main · studio");
  expect(m.sessions[0].heading).toBe("claude · term.hut");
});

test("the neighbour that peeks in: the next one by name; at the end, the one before", () => {
  expect(barModel({ sessions, current: "term:tab1" }).peek).toEqual({ dir: "next", ref: "term:tab2", title: "zsh" });
  expect(barModel({ sessions, current: "term:tab2" }).peek).toEqual({ dir: "next", ref: "term:tab3", title: "claude" });
  expect(barModel({ sessions, current: "term:tab3" }).peek).toEqual({ dir: "prev", ref: "term:tab2", title: "zsh" });
  // One session: nothing to peek at, nothing to swipe to.
  const one = barModel({ sessions: sessions.slice(0, 1), current: "term:tab1" });
  expect([one.peek, one.prev, one.next]).toEqual([null, null, null]);
});

test("a session that isn't (yet) in the list: no current, nothing to step to", () => {
  const m = barModel({ sessions, current: "term:tab9" });
  expect([m.index, m.current, m.prev, m.next, m.peek]).toEqual([-1, null, null, null, null]);
  expect(barModel({ sessions: [], current: null }).count).toBe(0);
});

test("swipe: left is the next session, right the previous, past the distance or with a flick", () => {
  expect(SWIPE).toEqual({ distance: 56, flick: 0.35, flickMin: 16, slope: 1.2 });
  expect(swipe(-60, 0)).toBe("next");
  expect(swipe(60, 0)).toBe("prev");
  expect(swipe(-55, 0.1)).toBe("none"); // short and slow: it springs back
  // A flick: short but fast, in the direction it moved.
  expect(swipe(-20, -0.5)).toBe("next");
  expect(swipe(20, 0.5)).toBe("prev");
  expect(swipe(10, 0.9)).toBe("none"); // too short even for a flick
  expect(swipe(-30, 0.6)).toBe("none"); // flung against the way it moved
  // Mostly vertical is not a swipe between sessions.
  expect(swipe(-60, 0, { dy: 80 })).toBe("none");
  expect(swipe(-60, 0, { dy: 40 })).toBe("next");
  expect(swipe(NaN, 0)).toBe("none");
});

test("step: the ref a direction leads to, none past either end (no wrap)", () => {
  const first = barModel({ sessions, current: "term:tab1" });
  const last = barModel({ sessions, current: "term:tab3" });
  expect(step(first, "next")).toBe("term:tab2");
  expect(step(first, "prev")).toBe(null);
  expect(step(last, "next")).toBe(null);
  expect(step(last, "prev")).toBe("term:tab2");
  expect(step(first, "none")).toBe(null);
  // VoiceOver's adjustable: swipe up (increment) is the next, down the previous.
  expect(increment(first)).toBe("term:tab2");
  expect(decrement(first)).toBe(null);
  expect(decrement(last)).toBe("term:tab2");
});

test("what VoiceOver reads: the position, the session · project, its state", () => {
  expect(valueText(barModel({ sessions, current: "term:tab1", project: "term.hut", now: NOW })))
    .toBe("1 of 3, claude · term.hut, waiting on you");
  expect(valueText(barModel({ sessions, current: "term:tab3", project: "term.hut", now: NOW })))
    .toBe("3 of 3, claude · term.hut, working");
  // A shell at its prompt has no state to read.
  expect(valueText(barModel({ sessions, current: "term:tab2", project: "term.hut", now: NOW })))
    .toBe("2 of 3, zsh · term.hut");
  expect(valueText(barModel({ sessions, current: "term:tab9" }))).toBe("");
});

test("a session's state: shape + word, from its tab's dot, or the server's when it isn't connected", () => {
  expect(sessionState({ agent: "claude", dot: "wait" })).toMatchObject({ kind: "waiting", word: "Waiting on you", glyph: "waiting" });
  expect(sessionState({ agent: "claude", dot: "run" })).toMatchObject({ kind: "working", word: "Working", glyph: "working" });
  // An agent with neither dot is between turns: done.
  expect(sessionState({ agent: "claude", dot: "" })).toMatchObject({ kind: "done", word: "Done" });
  // A shell running a command; a shell at its prompt says nothing.
  expect(sessionState({ agent: null, dot: "run" })).toMatchObject({ kind: "working", word: "Running", label: "running" });
  expect(sessionState({ agent: null, dot: "" })).toBe(null);
  // The server's state wins until it is connected (states B, C).
  expect(sessionState({ agent: "claude", dot: "wait", serverState: { state: "connecting" } })).toMatchObject({ word: "Connecting" });
  expect(sessionState({ agent: null, dot: "", serverState: { state: "disconnected" } })).toMatchObject({ kind: "error", word: "Disconnected" });
  expect(sessionState({ agent: "claude", dot: "wait", serverState: { state: "connected" } }).kind).toBe("waiting");
});

test("the title capsule: session · project over the state's word and how long ago", () => {
  const m = barModel({ sessions, current: "term:tab1", project: "term.hut", now: NOW });
  expect(heading(m.current)).toBe("claude · term.hut");
  expect(stateLine(m.current)).toBe("Waiting on you · 2m");
  expect(stateLine(m.next)).toBe(""); // the idle shell
  expect(stateLine(barModel({ sessions, current: "term:tab3", now: NOW }).current)).toBe("Working");
  // No project known: the session's own name.
  expect(heading({ title: "zsh", project: "" })).toBe("zsh");
});

test("ago: the mockups' short relative times", () => {
  expect(ago(NOW - 20_000, NOW)).toBe("now");
  expect(ago(NOW - 2 * 60_000, NOW)).toBe("2m");
  expect(ago(NOW - 59 * 60_000, NOW)).toBe("59m");
  expect(ago(NOW - 2 * 3600_000, NOW)).toBe("2h");
  expect(ago(NOW - 3 * 86400_000, NOW)).toBe("3d");
  expect(ago(null, NOW)).toBe("");
  expect(ago(NOW + 5000, NOW)).toBe("now");
});

test("the dots: one per session, the current one long; past seven, a window around it", () => {
  expect(dots(barModel({ sessions, current: "term:tab2" }))).toEqual([false, true, false]);
  const many = Array.from({ length: 12 }, (_, i) => S(`term:tab${i + 1}`, `zsh ${i + 1}`));
  expect(dots(barModel({ sessions: many, current: "term:tab1" }))).toEqual([true, false, false, false, false, false, false]);
  expect(dots(barModel({ sessions: many, current: "term:tab7" }))).toEqual([false, false, false, true, false, false, false]);
  expect(dots(barModel({ sessions: many, current: "term:tab12" }))).toEqual([false, false, false, false, false, false, true]);
});

test("the session's agent card, when known, says the state: waiting with the time since it began, ended with when", () => {
  const local = (h, m) => new Date(2026, 11, 18, h, m).getTime();
  const card = (extra) => ({ id: "c1", agent: "claude", status: "waiting", activity: (NOW - 2 * 60_000) / 1000, ...extra });
  // Waiting, by the card (its tab's dot says nothing yet): the time since it began.
  const waiting = barModel({ sessions: [S("term:tab1", "claude", { agent: "claude", card: card() })], current: "term:tab1", project: "term.hut", now: NOW });
  expect(waiting.current.state).toMatchObject({ kind: "waiting", word: "Waiting on you", glyph: "waiting" });
  expect(stateLine(waiting.current)).toBe("Waiting on you · 2m");
  expect(valueText(waiting)).toBe("1 of 1, claude · term.hut, waiting on you");
  // The card wins over the tab's dot.
  const byDot = barModel({ sessions: [S("term:tab1", "claude", { agent: "claude", dot: "run", card: card() })], current: "term:tab1", now: NOW });
  expect(byDot.current.state.kind).toBe("waiting");
  // Ended: Done's check, "Ended · 21:27" when its end is on record, else "Ended".
  const ended = barModel({ sessions: [S("term:tab1", "claude", { agent: "claude", card: card({ status: "done", ended: true, endedAt: local(21, 27) }) })], current: "term:tab1", now: NOW });
  expect(ended.current.state).toMatchObject({ kind: "ended", glyph: "done", word: "Ended · 21:27", label: "ended at 21:27" });
  expect(stateLine(ended.current)).toBe("Ended · 21:27");
  const noTime = barModel({ sessions: [S("term:tab1", "claude", { agent: "claude", card: card({ status: "ended", activity: null }) })], current: "term:tab1", now: NOW });
  expect(stateLine(noTime.current)).toBe("Ended");
  // Working by its card: no time beside it.
  const working = barModel({ sessions: [S("term:tab1", "claude", { agent: "claude", card: card({ status: "working" }) })], current: "term:tab1", now: NOW });
  expect(stateLine(working.current)).toBe("Working");
});
