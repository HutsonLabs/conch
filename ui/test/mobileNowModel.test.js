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
  CHIP_DRAWN, CHIP_HIT, RECENT_MS, DAY_MS, FIRST_RUN, HOW_IT_CONNECTS, orList,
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
  card({ id: "hutserver-wait", hostKey: BOX, project: "conch-server", status: "waiting", activity: at(6), lastLine: "Run cargo test -p hut-proto? (y/n)", background: true, ref: "b/hutserver/agent:x" }),
  card({ id: "hutserver-ended", hostKey: BOX, project: "conch-server", status: "error", ended: true, endedAt: new Date(2026, 11, 18, 9, 33).getTime(), activity: at(8), lastLine: "Opened PR #212: wake holders on SSH reconnect" }),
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

test("an exited agent reads Ended · 9:33 (24-hour) under Done recently, and ages out on the same ten minutes", () => {
  const done = model().groups.find((g) => g.id === "done");
  const ended = done.rows.find((r) => r.id === "hutserver-ended");
  expect(ended.state.kind).toBe("ended");
  expect(ended.state.glyph).toBe("done");
  expect(ended.trail).toBe("Ended · 9:33");
  const endedAt = (h, m) => model({ cards: [card({ id: "e", hostKey: STUDIO, project: "x", status: "error", ended: true, endedAt: new Date(2026, 11, 18, h, m).getTime() })] });
  // 9:32 is nine minutes before 9:41: still recent. 9:31 is ten: gone, as a done one is.
  expect(endedAt(9, 32).groups[2].rows.map((r) => r.trail)).toEqual(["Ended · 9:32"]);
  expect(endedAt(9, 31).groups[2].rows).toEqual([]);
  expect(endedAt(9, 27).groups[2].rows).toEqual([]);
  // Last night's, whenever it ended: not recent.
  const late = model({ cards: [card({ id: "e", hostKey: STUDIO, project: "x", status: "error", ended: true, endedAt: new Date(2026, 11, 17, 21, 27).getTime() })] });
  expect(late.groups[2].rows).toEqual([]);
  // An ended agent with no time at all can't be dated: not listed.
  expect(model({ cards: [card({ id: "e", hostKey: STUDIO, project: "x", status: "error", ended: true })] }).groups[2].rows).toEqual([]);
  // 24-hour for an evening one.
  const eve = new Date(2026, 11, 18, 21, 27).getTime();
  const pm = nowModel({ cards: [card({ id: "e", hostKey: STUDIO, project: "x", status: "error", ended: true, endedAt: eve })], servers: SERVERS, nowMs: eve + 2 * MIN });
  expect(pm.groups[2].rows[0].trail).toBe("Ended · 21:27");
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
  expect(by("hutserver-wait").label).toBe("claude, conch-server, Waiting on you: Run cargo test -p hut-proto? y or n. 6 minutes ago.");
  expect(by("vtparse-work").label).toBe("codex, vtparse, Working: Rewriting Parser advance as a table-driven state machine. 12 minutes ago.");
  expect(by("termhut-work").label).toBe("claude, term.hut, Working: Reading ui/src/mobileNav.js. just now.");
  expect(by("hutserver-ended").label).toBe("claude, conch-server, Ended at 9:33: Opened PR #212: wake holders on SSH reconnect. 8 minutes ago.");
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

test("no servers: first run (states A), the app's model in one sentence and one next step", () => {
  const m = nowModel({ cards: [], servers: [], nowMs: NOW });
  expect(m.noServers).toBe(true);
  expect(m.kind).toBe("firstRun");
  expect(m.groups.every((g) => g.rows.length === 0)).toBe(true);
  expect(m.strip.chips).toEqual([]);
  expect(FIRST_RUN.title).toBe("Your projects, on your own servers");
  expect(FIRST_RUN.say).toEqual([
    "Add a server you can sign in to.",
    "Each project there is a folder anchored to its branch, with its own agents and terminals, and they keep running when you put the phone down.",
  ]);
  // The worked example: server › project › an agent and a terminal.
  expect(FIRST_RUN.tree.map((n) => [n.level, n.icon, n.name, n.sub])).toEqual([
    [0, "server", "studio", "a server · your Mac, a VM, a Pi"],
    [1, "projects", "conch", "a project"],
    [2, "sparkle", "claude", "an agent"],
    [2, "terminal", "zsh", "a terminal"],
  ]);
  expect(FIRST_RUN.tree[1].branch).toBe("main");
  // A picture: VoiceOver reads it as one sentence (states A, note 2).
  expect(FIRST_RUN.label).toBe("For example: the server studio has the project conch on branch main, with a claude session and a zsh terminal");
  expect(FIRST_RUN.cta).toBe("Add server");
  expect(FIRST_RUN.help).toBe("How Conch connects");
  // Signing in is the first step; the rest is conch-server's. The word SSH
  // stays with the connect stage (remoteNaming.test.js).
  expect(HOW_IT_CONNECTS.join(" ")).toMatch(/signs in .* conch-server/);
  expect([...FIRST_RUN.say, ...HOW_IT_CONNECTS].join(" ")).not.toMatch(/\bSSH\b/);
});

test("a card's project name and branch come from the callers; else its folder", () => {
  const m = nowModel({ cards: [card({ id: "z", hostKey: STUDIO, project: "my-app", status: "waiting", activity: at(3) })], servers: SERVERS, nowMs: NOW });
  expect(m.groups[0].rows[0]).toMatchObject({ project: "my-app", branch: null, server: "studio" });
  expect(m.groups[0].rows[0].description).toBe("Server studio.");
});

// --- NOW2: Now's states (now C; states A, D, E; accessibility A) ---------------------

const UP = SERVERS.map((s) => ({ ...s, entry: { state: "connected" } }));
const PI_DOWN = SERVERS.map((s) => (s.name === "pi"
  ? { ...s, conn: { host: "pi.tail3c1e.ts.net", user: "hutson" }, entry: { state: "disconnected", error: { stage: "connect", kind: "transient", detail: "pi.tail3c1e.ts.net:22 timed out after 10 s" } } }
  : s));
const finished = (id, mins, o = {}) => card({ id, hostKey: STUDIO, project: id, status: "idle", activity: at(mins), ...o });

test("orList: the servers named as a sentence says them", () => {
  expect(orList([])).toBe("");
  expect(orList(["studio"])).toBe("studio");
  expect(orList(["studio", "pi"])).toBe("studio or pi");
  expect(orList(["studio", "box", "pi"])).toBe("studio, box or pi");
});

test("the list: something waits or works, so the kind is the list", () => {
  expect(model().kind).toBe("list");
  expect(model().quiet).toBe(null);
  expect(model().offline).toBe(null);
});

test("now C: nothing waiting or working — a designed state naming the servers, what finished, one next step", () => {
  const cards = [finished("a", 30), finished("b", 3 * 60), finished("c", 20 * 60), finished("d", 5, { status: "done" }),
    // more than a day ago: not counted
    finished("old", 25 * 60),
    // an ended one this morning counts as finished
    card({ id: "e", hostKey: BOX, project: "e", status: "error", ended: true, endedAt: NOW - 50 * MIN })];
  const m = model({ servers: UP, cards });
  expect(m.kind).toBe("quiet");
  expect(m.quiet).toEqual({
    title: "Nothing needs you",
    text: "No agent on studio, box or pi is waiting or working. 5 finished in the last day.",
    cta: "Start an agent",
    more: "Show what finished",
    finished: 5,
  });
  // What finished in the last day, newest first, behind "Show what finished".
  expect(m.finished.title).toBe("Finished in the last day");
  expect(m.finished.rows.map((r) => r.id)).toEqual(["d", "a", "e", "b", "c"]);
  expect(m.finished.label).toBe("Finished in the last day, 5");
  expect(DAY_MS).toBe(24 * 60 * MIN);
  // Nothing finished either: no count and no link.
  const none = model({ servers: UP, cards: [] });
  expect(none.quiet.text).toBe("No agent on studio, box or pi is waiting or working.");
  expect(none.quiet.more).toBe(null);
  // One server: its name. Filtered to box: box alone.
  expect(model({ servers: UP.slice(0, 1), cards: [] }).quiet.text).toBe("No agent on studio is waiting or working.");
  expect(model({ servers: UP, cards: [], filter: BOX }).quiet.text).toBe("No agent on box is waiting or working.");
  // Filtered to box, studio's waiting agent isn't box's: box is quiet.
  expect(model({ servers: UP, cards: CARDS.filter((c) => c.hostKey === STUDIO), filter: BOX }).kind).toBe("quiet");
});

test("now C names only the servers it can see; a down one is reported apart (states D), never as quiet", () => {
  const m = model({ servers: PI_DOWN, cards: [] });
  expect(m.kind).toBe("quiet");
  expect(m.quiet.text).toBe("No agent on studio or box is waiting or working.");
  // Every server down, or still connecting: nothing to say "nothing" about.
  const allDown = PI_DOWN.map((s) => ({ ...s, entry: { state: "disconnected" } }));
  expect(model({ servers: allDown, cards: [] }).quiet).toBe(null);
  const connecting = UP.map((s) => ({ ...s, entry: { state: "connecting" } }));
  const c = model({ servers: connecting, cards: [] });
  expect(c.kind).toBe("quiet");
  expect(c.quiet).toBe(null);
  expect(c.pending).toBe("Waiting to hear from studio, box or pi.");
  expect(model({ servers: UP, cards: [] }).pending).toBe(null);
});

test("states D under Q14: an unreachable server is a section of its own — its head and the inline error row, no rows", () => {
  const m = model({ servers: PI_DOWN });
  expect(m.kind).toBe("list");
  expect(m.down).toEqual([{
    key: PI, name: "pi", conn: { host: "pi.tail3c1e.ts.net", user: "hutson" },
    title: "On pi",
    error: { title: "Can't reach pi", why: "pi.tail3c1e.ts.net:22 timed out after 10 s", hint: "Is Tailscale on?", action: "Reconnect" },
    label: "On pi, can't reach pi",
  }]);
  // Nothing last-known of pi's anywhere (sensors waits there), and not in the badge.
  expect(m.groups.flatMap((g) => g.rows.map((r) => r.id))).not.toContain("sensors-wait");
  expect(m.badge).toBe(2);
  // Coming back from the background (reconnecting) or connecting isn't "can't reach".
  const back = PI_DOWN.map((s) => (s.name === "pi" ? { ...s, entry: { state: "reconnecting" } } : s));
  expect(model({ servers: back }).down).toEqual([]);
  // Filtered to another server, pi's section goes; filtered to pi, it's all there is.
  expect(model({ servers: PI_DOWN, filter: STUDIO }).down).toEqual([]);
  const onlyPi = model({ servers: PI_DOWN, filter: PI });
  expect(onlyPi.down.map((d) => d.name)).toEqual(["pi"]);
  expect(onlyPi.groups.every((g) => g.rows.length === 0)).toBe(true);
  expect(onlyPi.quiet).toBe(null);
});

test("states E: the phone offline — one message for one cause, every server unknown, nothing listed (Q14), no badge", () => {
  const m = model({ offline: true });
  expect(m.kind).toBe("offline");
  expect(m.offline).toEqual({
    title: "You're offline",
    text: "Conch reaches your servers over the network. Now fills in again by itself when you're back.",
    action: "Try again",
  });
  // Empty rings: unknown, not down; no word on the chips, and no error sections.
  expect(m.strip.chips.map((c) => [c.text, c.glyph, c.tone])).toEqual([
    ["studio", "pending", "muted"], ["box", "pending", "muted"], ["pi", "pending", "muted"],
  ]);
  expect(m.strip.stale).toBe(true);
  expect(m.strip.valueText).toBe("studio, status unknown");
  expect(m.down).toEqual([]);
  expect(m.groups.every((g) => g.rows.length === 0)).toBe(true);
  expect([m.badge, m.summary, m.quiet]).toEqual([0, "", null]);
  // Online, the strip isn't stale.
  expect(model().strip.stale).toBe(false);
  // No servers wins over offline: first run.
  expect(nowModel({ servers: [], offline: true, nowMs: NOW }).kind).toBe("firstRun");
});

test("at the accessibility sizes the inline title is only \"Now\" (accessibility A): no summary", () => {
  expect(model({ ax: true }).summary).toBe("");
  expect(model({ ax: false }).summary).toBe("2 waiting · 2 working");
});
