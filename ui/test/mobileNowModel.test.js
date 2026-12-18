// Pins ui/src/mobileNowModel.js: the iPhone's Now tab as data
// (design/iphone/now.html A, B; accessibility.html A, F, H;
// design/plans/iphone-redesign.md §3, the Now row). Every agent on every
// connected server grouped into Waiting on you / Working / Done recently
// (errors left out; an exited agent under Done recently as "Ended · 9:27";
// a server that can't be reached lists nothing, Q14), sorted as the mockup,
// the tab's badge, the times ("2m", and "2 min ago" at the accessibility
// sizes), the one sentence VoiceOver reads per row in accessibility H's
// order, the server strip as one adjustable (Q19) with 30pt chips and a 44pt
// hit (Q17), and the inline title's summary (now B).
import { test, expect } from "bun:test";
import {
  nowModel, relTime, spokenLine, stripModel, stepStrip, toggleFilter, filterMenu, summaryLine,
  CHIP_DRAWN, CHIP_HIT, RECENT_MS,
} from "../src/mobileNowModel.js";

// 9:41 local, as the mockups' clock.
const NOW = new Date(2026, 11, 18, 9, 41, 0).getTime();
const MIN = 60_000;
const at = (mins) => (NOW - mins * MIN) / 1000; // a card's activity, in seconds

const SERVERS = [
  { key: "hutson@studio:0", name: "studio", entry: { state: "connected" } },
  { key: "dev@box.tail3c1e.ts.net:0", name: "box", entry: { state: "connected" } },
  { key: "hutson@pi.tail3c1e.ts.net:0", name: "pi", entry: { state: "disconnected" } },
];
const [STUDIO, BOX, PI] = SERVERS.map((s) => s.key);

const card = (o) => ({ status: "idle", agent: "claude", activity: null, ended: false, endedAt: null, lastLine: null, ...o });

/// Now A's agents (iphoneWorld.js AGENTS), shuffled, plus what Now leaves out.
const CARDS = [
  card({ id: "vtparse-done", hostKey: BOX, project: "vtparse", status: "idle", activity: at(60), lastLine: "All 48 tests pass." }),
  card({ id: "termhut-work", hostKey: STUDIO, project: "term.hut", status: "working", activity: at(0), lastLine: "Reading ui/src/mobileNav.js", ref: "s/termhut/term:2" }),
  card({ id: "hutserver-wait", hostKey: BOX, project: "hut-server", status: "waiting", activity: at(6), lastLine: "Run cargo test -p hut-proto? (y/n)", background: true, ref: "b/hutserver/agent:x" }),
  card({ id: "hutserver-ended", hostKey: BOX, project: "hut-server", status: "error", ended: true, endedAt: new Date(2026, 11, 18, 9, 27).getTime(), activity: at(14), lastLine: "Opened PR #212: wake holders on SSH reconnect" }),
  card({ id: "vtparse-work", hostKey: BOX, project: "vtparse", agent: "codex", status: "working", activity: at(12), lastLine: "Rewriting Parser::advance as a table-driven state machine" }),
  card({ id: "termhut-wait", hostKey: STUDIO, project: "term.hut", status: "waiting", activity: at(2), lastLine: "Allow edit to src/lib.rs?", ref: "s/termhut/holder:hut_sh_termhutwait" }),
  card({ id: "termhut-done", hostKey: STUDIO, project: "term.hut", status: "done", activity: at(4), lastLine: "Fixed: the key row no longer jumps" }),
  // An agent whose screen read failed: the error state, never on Now.
  card({ id: "broken", hostKey: STUDIO, project: "term.hut", status: "error", activity: at(1), lastLine: "API Error" }),
  // pi can't be reached (Q14): nothing of it is listed, not even last-known rows.
  card({ id: "sensors-wait", hostKey: PI, project: "sensors", status: "waiting", activity: at(25), lastLine: "Retry MQTT with backoff? (y/n)" }),
];

const BRANCH = { "termhut-wait": "main", "hutserver-wait": "fix/attach-resize", "vtparse-work": "perf/table", "termhut-work": "ios-now", "hutserver-ended": "wake-reconnect", "termhut-done": "keyrow-dock" };
const model = (o = {}) => nowModel({
  cards: CARDS, servers: SERVERS, nowMs: NOW,
  nameOf: (c) => c.project, branchOf: (c) => BRANCH[c.id] ?? null,
  ...o,
});

test("three groups in the mockup's order, with the section heads it prints", () => {
  const m = model();
  expect(m.groups.map((g) => g.title)).toEqual(["Waiting on you", "Working", "Done recently"]);
  expect(m.groups.map((g) => g.id)).toEqual(["waiting", "working", "done"]);
  expect(m.groups.map((g) => g.count)).toEqual([2, 2, 2]);
  // VoiceOver: "Waiting on you, 2. Heading." (accessibility H, 4).
  expect(m.groups.map((g) => g.label)).toEqual(["Waiting on you, 2", "Working, 2", "Done recently, 2"]);
});

test("sorted as now A: waiting newest first, working longest-running first, done newest first", () => {
  const ids = model().groups.map((g) => g.rows.map((r) => r.id));
  expect(ids).toEqual([
    ["termhut-wait", "hutserver-wait"],
    ["vtparse-work", "termhut-work"],
    ["termhut-done", "hutserver-ended"],
  ]);
});

test("errors are hidden; an unreachable server lists nothing (Q14); quiet past ten minutes is not 'recently'", () => {
  const ids = model().groups.flatMap((g) => g.rows.map((r) => r.id));
  expect(ids).not.toContain("broken");
  expect(ids).not.toContain("sensors-wait");
  expect(ids).not.toContain("vtparse-done"); // idle: an hour ago
  expect(RECENT_MS).toBe(10 * MIN);
  // A "done" card the pass made 10 minutes or more before now is past the window too.
  const old = model({ cards: [card({ id: "d", hostKey: STUDIO, project: "x", status: "done", activity: at(11) })] });
  expect(old.groups.find((g) => g.id === "done").rows).toEqual([]);
  // A server reconnecting isn't reachable yet either.
  const servers = SERVERS.map((s) => (s.name === "box" ? { ...s, entry: { state: "reconnecting" } } : s));
  const r = model({ servers }).groups.flatMap((g) => g.rows.map((x) => x.id));
  expect(r).toEqual(["termhut-wait", "termhut-work", "termhut-done"]);
});

test("an exited agent reads Ended · 9:27 (24-hour) under Done recently, whenever it ended", () => {
  const done = model().groups.find((g) => g.id === "done");
  const ended = done.rows.find((r) => r.id === "hutserver-ended");
  expect(ended.state.kind).toBe("ended");
  expect(ended.state.glyph).toBe("done");
  expect(ended.trail).toBe("Ended · 9:27");
  const late = model({ cards: [card({ id: "e", hostKey: STUDIO, project: "x", status: "error", ended: true, endedAt: new Date(2026, 11, 17, 21, 27).getTime() })] });
  expect(late.groups[2].rows[0].trail).toBe("Ended · 21:27");
});

test("a row: the project, the agent's own words (a waiting one quoted), agent · branch · server, the time", () => {
  const [w] = model().groups[0].rows;
  expect(w).toMatchObject({
    id: "termhut-wait", ref: "s/termhut/holder:hut_sh_termhutwait", project: "term.hut", agent: "claude",
    line: "Allow edit to src/lib.rs?", quote: true, branch: "main", server: "studio", time: "2m", timeAx: "2 min ago", trail: "2m",
  });
  expect(w.state.kind).toBe("waiting");
  expect(w.state.glyph).toBe("waiting");
  const work = model().groups[1].rows;
  expect(work.map((r) => [r.time, r.quote, r.agent, r.server])).toEqual([["12m", false, "codex", "box"], ["now", false, "claude", "studio"]]);
  expect(work[1].timeAx).toBe("just now");
});

test("relative time: now, 2m, 1h, 1d; at the AX sizes without the abbreviation", () => {
  expect([0, 0.5, 2, 59, 60, 150, 24 * 60, 50 * 60].map((m) => relTime(NOW - m * MIN, NOW))).toEqual(["now", "now", "2m", "59m", "1h", "2h", "1d", "2d"]);
  expect([0, 1, 2, 25, 60, 120, 24 * 60, 50 * 60].map((m) => relTime(NOW - m * MIN, NOW, { ax: true }))).toEqual([
    "just now", "1 min ago", "2 min ago", "25 min ago", "1 hr ago", "2 hr ago", "1 day ago", "2 days ago",
  ]);
  expect(relTime(null, NOW)).toBe("");
  expect(relTime(NOW + 5 * MIN, NOW)).toBe("now"); // a clock a little ahead
});

test("VoiceOver: one sentence per row in accessibility H's order — agent, project, state, the ask, when", () => {
  const rows = model().groups.flatMap((g) => g.rows);
  const by = (id) => rows.find((r) => r.id === id);
  expect(by("termhut-wait").label).toBe("claude, term.hut, Waiting on you: Allow edit to src/lib.rs? 2 minutes ago.");
  expect(by("hutserver-wait").label).toBe("claude, hut-server, Waiting on you: Run cargo test -p hut-proto? y or n. 6 minutes ago.");
  expect(by("vtparse-work").label).toBe("codex, vtparse, Working: Rewriting Parser advance as a table-driven state machine. 12 minutes ago.");
  expect(by("termhut-work").label).toBe("claude, term.hut, Working: Reading ui/src/mobileNav.js. just now.");
  expect(by("hutserver-ended").label).toBe("claude, hut-server, Ended at 9:27: Opened PR #212: wake holders on SSH reconnect. 14 minutes ago.");
  // Branch and server are VoiceOver's more content, not the label (H, note 2).
  expect(by("termhut-wait").description).toBe("Branch main. Server studio.");
  expect(by("termhut-wait").hint).toBe("Opens the session");
});

test("spoken lines: the separators a screen reader trips on become words", () => {
  expect(spokenLine("Run cargo test -p hut-proto? (y/n)")).toBe("Run cargo test -p hut-proto? y or n");
  expect(spokenLine("Rewriting Parser::advance as a table-driven state machine")).toBe("Rewriting Parser advance as a table-driven state machine");
  expect(spokenLine("  Proceed? [Y/n] ")).toBe("Proceed? y or n");
  expect(spokenLine(null)).toBe("");
});

test("no line and no time: the label stops at the state", () => {
  const m = model({ cards: [card({ id: "q", hostKey: STUDIO, project: "x", status: "working", activity: null })] });
  expect(m.groups[1].rows[0].label).toBe("claude, x, Working.");
  expect(m.groups[1].rows[0].line).toBe(null);
  expect(m.groups[1].rows[0].trail).toBe("");
});

test("the badge counts every agent waiting on you, whatever the filter", () => {
  expect(model().badge).toBe(2);
  expect(model({ filter: STUDIO }).badge).toBe(2);
  expect(model({ cards: [] }).badge).toBe(0);
});

test("the server filter narrows the rows to one server; the summary follows what's shown", () => {
  const m = model({ filter: BOX });
  expect(m.groups.flatMap((g) => g.rows.map((r) => r.server))).toEqual(["box", "box", "box"]);
  expect(m.summary).toBe("1 waiting · 1 working");
  // A filter on a server that's been forgotten is no filter.
  expect(model({ filter: "gone@nowhere:0" }).filter).toBe(null);
  expect(model({ filter: "gone@nowhere:0" }).summary).toBe("2 waiting · 2 working");
});

test("the inline title's summary (now B): the counts that stay in view", () => {
  expect(model().summary).toBe("2 waiting · 2 working");
  expect(summaryLine({ waiting: 0, working: 3 })).toBe("3 working");
  expect(summaryLine({ waiting: 1, working: 0 })).toBe("1 waiting");
  expect(summaryLine({ waiting: 0, working: 0 })).toBe("");
});

test("the server strip: a chip per server, health as shape + word, the down one says why", () => {
  const s = stripModel(SERVERS);
  expect(s.chips.map((c) => c.text)).toEqual(["studio", "box", "pi · Disconnected"]);
  expect(s.chips.map((c) => c.glyph)).toEqual(["ok", "ok", "error"]);
  expect(s.chips.map((c) => c.tone)).toEqual(["done", "done", "error"]);
  expect(s.chips.map((c) => c.selected)).toEqual([false, false, false]);
  // 30pt drawn, 44pt to the finger (Q17).
  expect([CHIP_DRAWN, CHIP_HIT]).toEqual([30, 44]);
  // An empty ring for a server not known yet (no word).
  const unknown = stripModel([{ key: "k", name: "mini", entry: null }]);
  expect(unknown.chips[0]).toMatchObject({ text: "mini", glyph: "pending" });
});

test("the strip is one adjustable for VoiceOver (Q19): role slider, a value per server", () => {
  const s = stripModel(SERVERS);
  expect(s).toMatchObject({ role: "slider", label: "Servers", min: 0, max: 2, value: 0, valueText: "studio, connected" });
  expect(s.hint).toBe("Swipe up or down to choose a server, double-tap to filter.");
  expect(stripModel(SERVERS, { cursor: 2 }).valueText).toBe("pi, disconnected");
  // Filtered: the value is the filtered server, and says so.
  const f = stripModel(SERVERS, { filter: BOX });
  expect(f.value).toBe(1);
  expect(f.valueText).toBe("box, connected, filtered");
  expect(f.chips.map((c) => c.selected)).toEqual([false, true, false]);
});

test("stepping the adjustable stays in range; double-tap toggles the filter", () => {
  expect(stepStrip(0, 1, 3)).toBe(1);
  expect(stepStrip(2, 1, 3)).toBe(2);
  expect(stepStrip(0, -1, 3)).toBe(0);
  expect(stepStrip(5, -1, 3)).toBe(1); // out of range (a server forgotten): back in, then the step
  expect(toggleFilter(null, BOX)).toBe(BOX);
  expect(toggleFilter(BOX, BOX)).toBe(null);
  expect(toggleFilter(BOX, STUDIO)).toBe(STUDIO);
});

test("Filter by server: All servers, then each server, the current one checked", () => {
  expect(filterMenu(SERVERS, BOX)).toEqual([
    { id: null, label: "All servers", checked: false },
    "-",
    { id: STUDIO, label: "studio", checked: false },
    { id: BOX, label: "box", checked: true },
    { id: PI, label: "pi", sub: "Disconnected", checked: false },
  ]);
  expect(filterMenu(SERVERS, null)[0].checked).toBe(true);
});

test("no servers: the model says so (the first-run state is NOW2's)", () => {
  const m = nowModel({ cards: [], servers: [], nowMs: NOW });
  expect(m.noServers).toBe(true);
  expect(m.groups.every((g) => g.rows.length === 0)).toBe(true);
});

test("a card's project name and branch come from the callers; else its folder", () => {
  const m = nowModel({ cards: [card({ id: "z", hostKey: STUDIO, project: "my-app", status: "waiting", activity: at(3) })], servers: SERVERS, nowMs: NOW });
  expect(m.groups[0].rows[0]).toMatchObject({ project: "my-app", branch: null, server: "studio" });
  expect(m.groups[0].rows[0].description).toBe("Server studio.");
});
