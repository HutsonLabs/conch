// Pins ui/src/mobileStates.js: the iPhone's one state vocabulary
// (design/plans/iphone-redesign.md §3, "States across screens"; F3). Shape +
// word + colour, never colour alone, with the words the mockups print
// (design/iphone/kit.css "state", now.html, states.html, add-server.html) and
// the labels VoiceOver reads (accessibility.html H).
import { test, expect } from "bun:test";
import { GROUPS, NOT_CONNECTED, groupOf, stateOf, endedTime } from "../src/mobileStates.js";

const card = (status, extra = {}) => ({ id: `c|${status}`, name: "claude · term.hut", status, ...extra });

test("an agent card reads in the brief's words: shape, word, colour, and what VoiceOver says", () => {
  expect(stateOf(card("waiting"))).toEqual({
    kind: "waiting", word: "Waiting on you", glyph: "waiting", tone: "waiting", label: "waiting on you",
  });
  expect(stateOf(card("working"))).toEqual({
    kind: "working", word: "Working", glyph: "working", tone: "working", label: "working",
  });
  expect(stateOf(card("done"))).toEqual({
    kind: "done", word: "Done", glyph: "done", tone: "done", label: "done",
  });
  expect(stateOf(card("error"))).toEqual({
    kind: "error", word: "Disconnected", glyph: "error", tone: "error", label: "disconnected",
  });
});

test("an idle agent (quiet past recent) is done: the brief has no fifth agent state", () => {
  expect(stateOf(card("idle")).kind).toBe("done");
  expect(stateOf(card("idle")).word).toBe("Done");
});

test("a status the phone doesn't know is unknown: an empty ring, no word on screen, \"status unknown\" to VoiceOver", () => {
  for (const x of [card("warp"), {}, null, undefined]) {
    expect(stateOf(x)).toEqual({ kind: "unknown", word: "", glyph: "pending", tone: "muted", label: "status unknown" });
  }
});

// 9:27 and 21:27 local, on any day.
const at927 = new Date(2026, 11, 18, 9, 27, 41).getTime();
const at2127 = new Date(2026, 11, 18, 21, 27, 5).getTime();

test("an agent whose process exited reads Ended at its time, not Disconnected (Q20)", () => {
  // agentSessions.js keeps status "error" for the desktop and marks the card ended.
  const s = stateOf(card("error", { ended: true, endedAt: at2127 }));
  expect(s).toEqual({ kind: "ended", word: "Ended · 21:27", glyph: "done", tone: "done", label: "ended at 21:27" });
  expect(groupOf(s.kind)).toBe("done");
});

test("Q20: ended is Done's check with its own word and time, \"Ended · 9:27\"", () => {
  const s = stateOf(card("ended", { endedAt: at927 }));
  expect(s).toEqual({ kind: "ended", word: "Ended · 9:27", glyph: "done", tone: "done", label: "ended at 9:27" });
});

test("ended without a known time says only Ended", () => {
  expect(stateOf(card("ended")).word).toBe("Ended");
  expect(stateOf(card("ended")).label).toBe("ended");
});

test("a detached agent whose process is gone has ended, at its last activity (seconds)", () => {
  const c = card("done", { detached: true, activity: at927 / 1000, row: { id: "a1", live: false } });
  expect(stateOf(c).kind).toBe("ended");
  expect(stateOf(c).word).toBe("Ended · 9:27");
  // Still running between turns: done, not ended.
  const live = card("done", { detached: true, activity: at927 / 1000, row: { id: "a1", live: true } });
  expect(stateOf(live).kind).toBe("done");
});

test("the end time reads as the clock does in the mockups: hours without a leading zero, two-digit minutes", () => {
  expect(endedTime(new Date(2026, 0, 1, 9, 5).getTime())).toBe("9:05");
  expect(endedTime(new Date(2026, 0, 1, 21, 40).getTime())).toBe("21:40");
  // Always 24-hour, whatever the locale: never "9:27 PM", never "09:27".
  expect(endedTime(at2127)).toBe("21:27");
  expect(endedTime(at927)).toBe("9:27");
  expect(endedTime(new Date(2026, 0, 1, 0, 3).getTime())).toBe("0:03");
  expect(endedTime(null)).toBe(null);
});

test("a server reads as its health: connected, connecting, disconnected, unknown", () => {
  // The connection is conch-server's (SSH was only how it started): the word
  // is plain "Connected", and VoiceOver hears what it's connected to.
  expect(stateOf({ state: "connected" })).toEqual({
    kind: "done", word: "Connected", glyph: "ok", tone: "done", label: "connected to conch-server",
  });
  expect(stateOf({ state: "connecting", status: "authenticating" })).toEqual({
    kind: "working", word: "Connecting", glyph: "working", tone: "working", label: "connecting",
  });
  expect(stateOf({ state: "disconnected", error: { detail: "timed out" } })).toEqual({
    kind: "error", word: "Disconnected", glyph: "error", tone: "error", label: "disconnected",
  });
  expect(stateOf({ state: "warp" }).kind).toBe("unknown");
});

test("states C: a server that dropped and is reconnecting reads Disconnected; the banner says it's reconnecting", () => {
  expect(stateOf({ state: "reconnecting" }).kind).toBe("error");
  expect(stateOf({ state: "reconnecting" }).word).toBe("Disconnected");
});

test("states B/C: a session's title takes its server's state until the server is connected", () => {
  const c = card("working");
  expect(stateOf(c, { server: { state: "connecting" } }).word).toBe("Connecting");
  expect(stateOf(c, { server: { state: "reconnecting" } }).word).toBe("Disconnected");
  expect(stateOf(c, { server: { state: "connected" } }).word).toBe("Working");
  expect(stateOf(c, { server: null }).word).toBe("Working");
});

test("states E: offline, every server is unknown (an empty ring), not down", () => {
  expect(stateOf({ state: "disconnected" }, { offline: true }).kind).toBe("unknown");
  expect(stateOf({ state: "connected" }, { offline: true }).glyph).toBe("pending");
  expect(stateOf({ state: "connected" }, { offline: true }).word).toBe("");
  expect(stateOf({ state: "connected" }, { offline: true }).label).toBe("status unknown");
});

test("add-server: a server never connected reads Not connected, an empty ring", () => {
  expect(NOT_CONNECTED).toEqual({
    kind: "unknown", word: "Not connected", glyph: "pending", tone: "muted", label: "not connected",
  });
});

test("no server or session word says SSH: the connection is conch-server's", () => {
  const words = [
    ...["connected", "connecting", "reconnecting", "disconnected", "warp"].map((state) => stateOf({ state })),
    ...["waiting", "working", "done", "idle", "error", "ended"].map((s) => stateOf(card(s))),
    NOT_CONNECTED,
  ].flatMap((s) => [s.word, s.label]);
  expect(words.filter((w) => /ssh/i.test(w))).toEqual([]);
});

test("Now's groups, in order, with the section heads the mockups print", () => {
  expect(GROUPS).toEqual([
    { id: "waiting", title: "Waiting on you" },
    { id: "working", title: "Working" },
    { id: "done", title: "Done recently" },
  ]);
});

test("groupOf: ended goes under Done recently (Q20); error agents are hidden from Now, as is unknown", () => {
  expect(groupOf("waiting")).toBe("waiting");
  expect(groupOf("working")).toBe("working");
  expect(groupOf("done")).toBe("done");
  expect(groupOf("ended")).toBe("done");
  expect(groupOf("error")).toBe(null);
  expect(groupOf("unknown")).toBe(null);
  expect(groupOf(stateOf(card("ended")).kind)).toBe("done");
  expect(groupOf(stateOf(card("error")).kind)).toBe(null);
});

test("every state is shape + word: no kind without a glyph and a word (unknown: a label only)", () => {
  const all = ["waiting", "working", "done", "idle", "error", "ended", "?"].map((s) => stateOf(card(s)));
  for (const s of all) {
    expect(s.glyph).toBeTruthy();
    if (s.kind !== "unknown") expect(s.word).toBeTruthy();
    expect(s.label).toBeTruthy();
    expect(s.label).toBe(s.label.toLowerCase());
  }
});
