// Pins ui/src/mobileAnnounce.js's pure parts (design/iphone/accessibility.html
// H, note 5: "When a row moves to Waiting, VoiceOver says 'term.hut is
// waiting on you' once (a polite announcement), without moving your focus"):
// the phrases, what counts as news (an agent that starts waiting, a server's
// link dropping and coming back), and the queue that says each once, polite
// by default, one at a time.
import { test, expect } from "bun:test";
import {
  waitingPhrase, finishedPhrase, stoppedPhrase, droppedPhrase, backPhrase, createAgentWatch, createServerWatch, createAnnouncer,
  ANNOUNCE_DELAY_MS, ANNOUNCE_GAP_MS, DEDUPE_MS,
} from "../src/mobileAnnounce.js";

test("the phrases: accessibility H's waiting sentence, one sentence for several, the link's drop and return", () => {
  expect(waitingPhrase(["term.hut"])).toBe("term.hut is waiting on you");
  expect(waitingPhrase(["term.hut", "vtparse"])).toBe("term.hut and vtparse are waiting on you");
  expect(waitingPhrase(["term.hut", "vtparse", "conch-server"])).toBe("term.hut, vtparse and conch-server are waiting on you");
  expect(waitingPhrase([])).toBe("");
  expect(finishedPhrase(["vtparse"])).toBe("vtparse finished");
  expect(stoppedPhrase(["homelab", "sensors"])).toBe("homelab and sensors stopped with an error");
  expect(finishedPhrase([])).toBe("");
  expect(droppedPhrase("studio")).toBe("Reconnecting to studio");
  expect(backPhrase("studio")).toBe("Connected to studio again");
});

test("agent news: one that starts waiting, once; never the first read, nor a host's first; one name per project", () => {
  const w = createAgentWatch();
  const card = (id, status, project, host = "studio") => ({ id, status, project, host });
  const name = (c) => c.project;
  const waiting = (cards, nameOf = name) => w.pass(cards, nameOf).waiting;
  // The first pass is what was already so: nothing is news.
  expect(w.pass([card("a", "waiting", "term.hut"), card("b", "working", "vtparse", "box")], name)).toEqual({ waiting: [], done: [], error: [] });
  // Still waiting: not news again.
  expect(waiting([card("a", "waiting", "term.hut"), card("b", "working", "vtparse", "box")])).toEqual([]);
  // b starts waiting; c, new on a host already read, arrives waiting in the same project.
  expect(waiting([
    card("a", "waiting", "term.hut"), card("b", "waiting", "vtparse", "box"), card("c", "waiting", "vtparse", "box"),
  ])).toEqual(["vtparse"]);
  // pi connects and brings a waiting agent: how it was, not news.
  expect(waiting([card("a", "waiting", "term.hut"), card("s", "waiting", "sensors", "pi")])).toEqual([]);
  // a answered (working), then waits again: news again.
  expect(waiting([card("a", "working", "term.hut")])).toEqual([]);
  expect(waiting([card("a", "waiting", "term.hut")])).toEqual(["term.hut"]);
  // A card with no name is still news, as its agent's.
  expect(waiting([card("a", "waiting", "term.hut"), { id: "d", status: "waiting", agent: "codex", host: "studio" }], () => "")).toEqual(["codex"]);
});

test("agent news: finished and stopped, for an agent already known; a finished one turning up isn't news", () => {
  const w = createAgentWatch();
  const card = (id, status, project) => ({ id, status, project, host: "box" });
  const name = (c) => c.project;
  w.pass([card("v", "working", "vtparse"), card("h", "working", "homelab")], name);
  expect(w.pass([card("v", "done", "vtparse"), card("h", "error", "homelab"), card("x", "done", "old")], name))
    .toEqual({ waiting: [], done: ["vtparse"], error: ["homelab"] });
  expect(w.pass([card("v", "done", "vtparse"), card("h", "error", "homelab")], name))
    .toEqual({ waiting: [], done: [], error: [] });
});

test("server news: a connected link that starts reconnecting dropped; it's back only after a drop", () => {
  const s = createServerWatch();
  // Boot: connecting then connected is not news.
  expect(s.change("studio", "connecting")).toBeNull();
  expect(s.change("studio", "connected")).toBeNull();
  // Same state again: nothing.
  expect(s.change("studio", "connected")).toBeNull();
  expect(s.change("studio", "reconnecting")).toBe("dropped");
  expect(s.change("studio", "reconnecting")).toBeNull();
  expect(s.change("studio", "connected")).toBe("back");
  // Gave up after a drop (a11y.js already says "Lost connection" then), then
  // a person's retry connects: back.
  expect(s.change("studio", "reconnecting")).toBe("dropped");
  expect(s.change("studio", "disconnected")).toBeNull();
  expect(s.change("studio", "connecting")).toBeNull();
  expect(s.change("studio", "connected")).toBe("back");
  // A server that was down at boot and connects later: not a return.
  expect(s.change("pi", "disconnected")).toBeNull();
  expect(s.change("pi", "connected")).toBeNull();
});

/// A clock and timers the test moves by hand.
function fakeClock() {
  let t = 0;
  const timers = [];
  return {
    now: () => t,
    setTimer: (fn, ms) => timers.push({ at: t + ms, fn }),
    advance(ms) {
      const until = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > until) break;
        timers.shift();
        t = next.at;
        next.fn();
      }
      t = until;
    },
  };
}

test("the queue: polite by default, after a short delay, one at a time, each said once", () => {
  expect(ANNOUNCE_DELAY_MS).toBe(250);
  expect(ANNOUNCE_GAP_MS).toBe(1500);
  expect(DEDUPE_MS).toBe(10_000);
  const clock = fakeClock();
  const said = [];
  const a = createAnnouncer({ speak: (text, politeness) => said.push([clock.now(), text, politeness]), ...clock });
  a.say("term.hut is waiting on you");
  a.say("term.hut is waiting on you"); // a duplicate: dropped
  a.say("Reconnecting to studio");
  expect(said).toEqual([]);
  clock.advance(ANNOUNCE_DELAY_MS);
  expect(said).toEqual([[250, "term.hut is waiting on you", "polite"]]);
  clock.advance(ANNOUNCE_GAP_MS);
  expect(said.at(-1)).toEqual([1750, "Reconnecting to studio", "polite"]);
  // Inside the dedupe window: still once.
  a.say("term.hut is waiting on you");
  clock.advance(5000);
  expect(said).toHaveLength(2);
  // After it: news again.
  clock.advance(DEDUPE_MS);
  a.say("term.hut is waiting on you");
  clock.advance(ANNOUNCE_DELAY_MS);
  expect(said).toHaveLength(3);
});

test("the queue: assertive goes first; an item whose skip() holds at its turn isn't said; empty text is nothing", () => {
  const clock = fakeClock();
  const said = [];
  const a = createAnnouncer({ speak: (text, politeness) => said.push([text, politeness]), ...clock });
  let onScreen = true;
  a.say("");
  a.say("one");
  a.say("Reconnecting to studio", { skip: () => onScreen });
  a.say("now", { politeness: "assertive" });
  clock.advance(10_000);
  expect(said).toEqual([["now", "assertive"], ["one", "polite"]]);
  // Skipped isn't said, so isn't deduped: the next drop off that screen is heard.
  onScreen = false;
  a.say("Reconnecting to studio", { skip: () => onScreen });
  clock.advance(10_000);
  expect(said.at(-1)).toEqual(["Reconnecting to studio", "polite"]);
});
