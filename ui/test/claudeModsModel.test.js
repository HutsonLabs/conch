// The Claude button and its cards (claudeModsModel.js): what shows, for
// which pane and host, and what each card holds, from the reports a pane's
// mods send (pty://mods; the shapes from the design site's demo backend,
// design/app/demo.ts) and its host's claude_mods_list answer.
import { describe, expect, test } from "bun:test";
import {
  CARD_IDS, MOD, ago, baseOrder, capAction, capState, countdown, dropModReports, elapsed, enabledOf, followTab, hiddenCards, modReportsOf,
  agentsView, modsPresent, modsView, paneViewOf, placedNow, reorder, reportingPanes, setModReports, setPaneView, shownMods, switchesStale, editWaits,
} from "../src/claudeModsModel.js";
import { idleReports, MODS } from "../../design/app/mods.ts";

const NOW = 1_800_000_000_000;
const ALL = MODS.map((m) => m.id);

/// A host's claude_mods_list answer with `on` enabled.
const hostState = (on = ALL, installed = true) => ({
  claude: { installed, path: installed ? "/usr/local/bin/claude" : null, version: installed ? "2.1.353" : null },
  mods: ALL.map((name) => ({ name, title: name, enabled: on.includes(name) })),
});
const reports = (mods) => ({ conn: null, mods, skew: 0 });
const idle = (on = ALL) => reports(idleReports((id) => on.includes(id), NOW));

describe("gating: nothing new unless something reports Claude Code and its mods", () => {
  test("no reports, no button", () => {
    expect(modsPresent(hostState(), null)).toBe(false);
    expect(modsPresent(hostState(), reports([]))).toBe(false);
    expect(modsView({ state: hostState(), reports: null })).toBeNull();
  });
  test("a host without Claude Code shows nothing, whatever a pane says", () => {
    expect(modsView({ state: hostState(ALL, false), reports: idle(), now: NOW })).toBeNull();
  });
  test("a host not asked yet shows nothing", () => {
    expect(modsView({ state: null, reports: idle(), now: NOW })).toBeNull();
  });
  test("Claude Code on the host and a report: the button and its cards", () => {
    const v = modsView({ state: hostState(), reports: idle(), now: NOW });
    expect(v).not.toBeNull();
    expect(v.tone).toBe("idle");
    // At rest: a pin waits, a release can be cut, and nothing else has a card.
    expect(v.cards.map((c) => c.id)).toEqual(["needs", "claude", "ship"]);
  });
});

describe("Settings › Claude mods' switches", () => {
  test("an off mod has no card and no part in the button, whatever it last reported", () => {
    const off = ALL.filter((id) => id !== MOD.desk && id !== MOD.bridge);
    const v = modsView({ state: hostState(off), reports: idle(), now: NOW });
    expect(v.cards.map((c) => c.id)).toEqual(["claude"]);
    // Without status bridge the button has no state of its own.
    expect(v.tone).toBe("on");
    expect(v.cards[0].data.bridge).toBe(false);
  });
  test("every mod off: the button stays (Claude Code is there) and says so", () => {
    const v = modsView({ state: hostState([]), reports: idle(), now: NOW });
    expect(v.allOff).toBe(true);
    expect(v.cards.map((c) => c.id)).toEqual(["claude"]);
  });
  test("a report from a mod the switches call off means they're stale", () => {
    expect(switchesStale(hostState(ALL.filter((id) => id !== MOD.touch)), idle())).toBe(true);
    expect(switchesStale(hostState(), idle())).toBe(false);
    expect(switchesStale(null, idle())).toBe(false);
    expect(enabledOf(hostState([MOD.touch]))).toEqual(new Set([MOD.touch]));
  });
});

/// The idle reports with some mods' fields replaced.
const live = (patch, on = ALL) => reports(idle(on).mods.map((r) => (patch[r.id] ? { ...r, ...patch[r.id] } : r)));
const viewOf = (patch = {}, ui = {}, on = ALL) => modsView({ state: hostState(on), reports: live(patch, on), now: NOW, host: "This Mac", ui });
const cardOf = (id, patch, ui, on) => viewOf(patch, ui, on).cards.find((c) => c.id === id);
const ids = (v) => v.cards.map((c) => c.id);
const NO_PINS = { [MOD.desk]: { pins: [] } };
const pending = (extra = {}) => ({ path: "ui/src/minimap.js", by: "Tidy minimap scroll", session: "9d03", tool: "Edit", mins: 4, stat: "+1 −1", diff: ["+ x"], inTerminal: false, ...extra });
const proc = (over = {}) => ({ id: "dev", cmd: "bun run dev", port: 5173, pid: 4, status: "ready", since: NOW - 754_000, exitCode: null, signal: null, endedAt: null, isHandled: false, ...over });
const agent = (id, over = {}) => ({ id, description: `job ${id}`, type: "Explore", status: "running", startedAt: NOW - 65_000, tokens: 12_400, steps: [{ at: NOW - 5000, label: "Read: a.js" }], calls: 1, files: [], lastAt: NOW - 5000, ...over });
const file = (path, kinds, at = NOW) => ({ path, kinds, at, note: "", count: 1 });

describe("Session", () => {
  test("status bridge's state, how long, the step, what the mods behind it say", () => {
    const v = viewOf({
      [MOD.bridge]: { state: "working", since: NOW - 125_000, tool: "Bash: bun test", title: "Fix the minimap" },
      [MOD.quiet]: { line: "~/code main" }, [MOD.mentions]: { problem: "no pane named x" },
    });
    expect(v.tone).toBe("working");
    expect(v.label).toBe("Claude Code — Working · 2m 05s");
    expect(v.cards.find((c) => c.id === "claude").data).toMatchObject({
      state: "working", step: "Bash: bun test", title: "Fix the minimap", host: "This Mac", statusLine: "~/code main", pane: "no pane named x", shield: null,
    });
  });
  test("the meters: a ring each (cache, context, 5-hour, weekly), any other window as a bar", () => {
    const H = 3_600_000;
    const { usage } = cardOf("claude", { [MOD.cache]: {
      ctx: { usedK: 124, windowK: 200 },
      limits: [
        { kind: "five_hour", label: "5-hour", pct: 41, at: NOW + 2 * H + 14 * 60_000 },
        { kind: "seven_day", label: "Weekly", pct: 27, resets: "Fri 9:00", at: NOW + 86 * H },
        { kind: "seven_day_opus", label: "Weekly Opus", pct: 9, resets: "Fri 9:00", at: NOW + 86 * H },
      ],
      cache: { coldAt: NOW + 252_000, ttl: 300 },
    } }).data;
    expect(usage.rings).toEqual([
      { m: "cache", cap: "Cache", val: "4:12", sub: "warm · 5m TTL", now: 252, max: 300, pct: 84, text: "4:12 left of 5m" },
      { m: "ctx", cap: "Context", val: "62%", sub: "124k / 200k", now: 62, max: 100, pct: 62, text: "62% · 124k of 200k tokens" },
      { m: "h5", cap: "5-hour", val: "41%", sub: "resets in 2h 14m", now: 41, max: 100, pct: 41, text: "41% used · resets in 2h 14m" },
      { m: "wk", cap: "Weekly", val: "27%", sub: "3d 14h left", now: 27, max: 100, pct: 27, text: "27% used · resets Fri 9:00, in 3d 14h" },
    ]);
    expect(usage.bars).toEqual([
      { m: "other", label: "Weekly Opus", pct: 9, resets: "Fri 9:00", in: "3d 14h", text: "9% used · resets Fri 9:00, in 3d 14h" },
    ]);
  });
  test("the meters degrade: a window not reported is left out, never a zero; no request yet is cold; the 1h cache cools in its last five minutes", () => {
    const { usage } = cardOf("claude", { [MOD.cache]: { ctx: { usedK: 38, windowK: 200 }, limits: [{ label: "Weekly", pct: 50, resets: "Fri" }], cache: null } }).data;
    expect(usage.rings.map((x) => x.m)).toEqual(["cache", "ctx", "wk"]);
    expect(usage.rings[0]).toMatchObject({ val: "—", sub: "no request yet", text: "cold, no request yet" });
    expect(usage.rings[2]).toMatchObject({ val: "50%", sub: "", text: "50% used · resets Fri" });
    expect(usage.bars).toEqual([]);
    const at = (left, limits = []) => cardOf("claude", { [MOD.cache]: { ctx: { usedK: 124, windowK: 200 }, limits, cache: { coldAt: NOW + left, ttl: 3600 } } }).data.usage.rings;
    expect(at(252_000)[0]).toMatchObject({ val: "4:12", sub: "cooling · 1h TTL", pct: 7 });
    expect(at(1_800_000)[0]).toMatchObject({ val: "30m", sub: "warm · 1h TTL", pct: 50 });
    expect(at(-5_000)[0]).toMatchObject({ val: "0:00", sub: "cold · 1h TTL", now: 0, text: "cold" });
    expect(at(252_000, [{ label: "5h", pct: 12, resets: "14:00" }])[2]).toMatchObject({ m: "h5", sub: "resets 14:00", text: "12% used · resets 14:00" });
  });
  test("the shield is a line only once it caught something, and opens to what", () => {
    const caught = { [MOD.shield]: { blocked: 1, masked: 2, events: [{ kind: "blocked", text: "Blocked a read", tool: "Bash", at: NOW - 60_000 }] } };
    expect(cardOf("claude", caught).data.shield).toMatchObject({ text: "1 blocked · 2 masked", open: false });
    const { shield } = cardOf("claude", caught, { lines: new Set(["shield"]) }).data;
    expect(shield.open).toBe(true);
    expect(shield.events[0].meta).toBe("Bash · 1m");
  });
  test("handoff: off until asked for, lit when it is due, nothing more to press for while one is made", () => {
    const h = (over) => cardOf("claude", { [MOD.handoff]: { isOff: false, ...over } }).data.handoff;
    expect(cardOf("claude").data.handoff).toMatchObject({ phase: "off", auto: "on", due: false, canStart: true });
    expect(h({ usedK: 88 })).toMatchObject({ head: "Watching", used: "88k / 200k", pct: 44, band: { left: 60, width: 15 }, auto: "off", steps: [], due: false });
    expect(h({ usedK: 124 }).due).toBe(true);
    expect(h({ blocked: "no terminal" })).toMatchObject({ line: "no terminal", auto: "on" });
    expect(h({ phase: "draining", held: 1 })).toMatchObject({ due: true, canStart: true, held: "1 new subagent held for the fresh chat." });
    expect(h({ phase: "draining", putOff: "stopped" }).line).toBe("Put off: stopped. It tries again when the next turn ends.");
    const s = h({ phase: "swapping" });
    expect(s.steps.map((x) => x.state)).toEqual(["done", "working"]);
    expect(s).toMatchObject({ auto: null, canStart: false });
  });
  test("detach: ready, starting, and the agent that has the work", () => {
    expect(cardOf("claude").data.detach).toEqual({ agent: null, isStarting: false, problem: null });
    expect(cardOf("claude", { [MOD.detach]: { isStarting: true } }).data.detach.isStarting).toBe(true);
    expect(cardOf("claude", { [MOD.detach]: { agent: { id: "ag-1", status: "working" } } }).data.detach.agent.id).toBe("ag-1");
    expect(cardOf("claude", {}, {}, ALL.filter((id) => id !== MOD.detach)).data.detach).toBeNull();
  });
});

describe("Needs you", () => {
  test("there only while something waits: the held edit, failed jobs, crashed processes, new pins, in that order", () => {
    expect(cardOf("needs", NO_PINS)).toBeUndefined();
    const v = viewOf({
      [MOD.collision]: { pending: pending() },
      [MOD.desk]: {
        failed: [{ id: "push:1", kind: "push", name: "", note: "rejected", at: NOW - 60_000 }],
        pins: [{ id: "old", page: "/", text: "x", at: NOW, isNew: false }, { id: "new", page: "/app/", target: "Editor", text: "", at: NOW, isNew: true }],
      },
      [MOD.dock]: { procs: [proc({ status: "exited", exitCode: 1, endedAt: NOW - 45_000 })] },
    });
    const c = v.cards[0];
    expect(c.id).toBe("needs");
    expect(v.needs).toBe(4);
    expect(c.count).toEqual({ n: 4, tone: "r" });
    expect(c.data.items.map((i) => [i.kind, i.mod, i.id])).toEqual([
      ["edit", MOD.collision, "edit"], ["job", MOD.desk, "push:1"], ["proc", MOD.dock, "dev"], ["pin", MOD.desk, "new"],
    ]);
    expect(c.data.items.slice(1).map((i) => [i.title, i.text, i.ago])).toEqual([
      ["Push failed", "rejected", "1m"], ["dev exited with code 1", "bun run dev", "45s"], ["Pin on /app/", "(no text)", "now"],
    ]);
  });
  test("a process that ended well, by hand or already dealt with doesn't wait on anyone; one ended by a signal does", () => {
    const needs = (over) => !!cardOf("needs", { ...NO_PINS, [MOD.dock]: { procs: [proc(over)] } });
    expect(needs({ status: "exited", exitCode: 0 })).toBe(false);
    expect(needs({ status: "stopped" })).toBe(false);
    expect(needs({ status: "exited", exitCode: 1, isHandled: true })).toBe(false);
    expect(needs({ status: "exited", exitCode: null, signal: "SIGKILL" })).toBe(true);
  });
  test("no more than eight at once, and how many more", () => {
    const pins = Array.from({ length: 11 }, (_, i) => ({ id: `${i}`, page: "/", text: "x", at: NOW, isNew: true }));
    const c = cardOf("needs", { [MOD.desk]: { pins } });
    expect([c.data.items.length, c.data.more, c.count.n, c.sum]).toEqual([8, 3, 11, "11 new pins"]);
  });
});

describe("Subagents", () => {
  const card = (agents, over = {}, ui) => cardOf("agents", { [MOD.agents]: { agents, ...over } }, ui);
  const flags = (...agents) => card(agents).data.rows.map((a) => a.flags.map((f) => f.text));

  test("none, no card; each under the one that started it, a circle of parents said flat", () => {
    expect(card([])).toBeUndefined();
    const c = card([agent("a"), agent("b"), agent("a1", { parent: "a" }), agent("a2", { parent: "a1" }), agent("lost", { parent: "gone" })]);
    expect(c.data.rows.map((a) => [a.id, a.depth])).toEqual([["a", 0], ["a1", 1], ["a2", 2], ["b", 0], ["lost", 0]]);
    expect(card([agent("x", { parent: "y" }), agent("y", { parent: "x" })]).data.rows.map((a) => a.id).sort()).toEqual(["x", "y"]);
  });
  test("a live one says its step, an ended one its result; the count is the live ones", () => {
    const c = card([agent("a"), agent("b", { status: "completed", answer: "All clear.", endedAt: NOW - 5000 })]);
    expect(c).toMatchObject({ count: { n: 1, tone: null }, sum: "1 working", data: { ended: 1 } });
    expect(c.data.rows[0]).toMatchObject({ live: true, state: "working", line: "Read: a.js", took: "1m 05s", meta: "1 call · 12k tokens" });
    expect(c.data.rows[1]).toMatchObject({ live: false, state: "done", word: "done", line: "All clear.", took: "1m 00s" });
    expect(card([agent("b", { status: "completed" })])).toMatchObject({ count: null, sum: "1 finished" });
  });
  test("what is worth a look: failed, waiting, quiet, in circles, on a file another edits", () => {
    expect(flags(agent("a"))).toEqual([[]]);
    expect(flags(agent("a", { status: "failed" }))).toEqual([["failed"]]);
    expect(flags(agent("a", { status: "waiting" }))).toEqual([["waits for an answer in the terminal"]]);
    expect(flags(agent("a", { lastAt: NOW - 200_000 }))).toEqual([["quiet for 3m"]]);
    const same = (n) => Array.from({ length: n }, () => ({ at: NOW, label: "Bash: bun test" }));
    expect(flags(agent("a", { steps: same(2) }))).toEqual([[]]);
    expect(flags(agent("a", { steps: [{ at: NOW, label: "Read: b.js" }, ...same(4)] }))).toEqual([["the same step 4 times"]]);
    expect(flags(agent("a", { files: ["/r/x.js"] }), agent("b", { files: ["/r/x.js"] }))).toEqual([["x.js is also edited by job b"], ["x.js is also edited by job a"]]);
    // One that has ended is in nobody's way.
    expect(flags(agent("a", { files: ["/r/x.js"] }), agent("b", { files: ["/r/x.js"], status: "completed" }))).toEqual([[], []]);
    expect(card([agent("a", { status: "waiting" })]).count.tone).toBe("y");
  });
  test("opened, and the transcript of the one it is for", () => {
    const c = card([agent("a"), agent("b")], { transcript: { id: "b", rows: [{ who: "you", text: "go", tools: [] }] } }, { lines: new Set(["agent:a"]) });
    expect(c.data.rows.map((a) => [a.open, a.transcript?.length ?? null])).toEqual([[true, null], [false, 1]]);
  });
});

describe("Ship, Running and Changes: there only with something in them", () => {
  const job = (over) => ({ kind: "merge", name: "agent-a", state: "running", note: "rebasing onto main", startedAt: NOW - 65_000, finishedAt: null, ...over });
  test("Ship: the buttons that apply, what waits, and what kit is doing", () => {
    const c = cardOf("ship", { [MOD.desk]: { actions: ["release", "push", "merge"], isUnlanded: true, unpushed: 2 } });
    expect(c.data.acts.map((a) => a.label)).toEqual(["Merge", "Push", "Release"]);
    expect(c).toMatchObject({ sum: "work to land · 2 to push", data: { canReview: true } });
    expect(cardOf("ship", { [MOD.desk]: { actions: [], jobs: [] } })).toBeUndefined();
    const busy = cardOf("ship", { [MOD.desk]: { actions: [], jobs: [job(), job({ kind: "run", name: "x", state: "failed", note: "exit 3", finishedAt: NOW - 60_000 }), job({ state: "lost" }), job({ name: "older" })] } });
    expect(busy.sum).toBe("Landing agent-a");
    expect(busy.data.jobs).toEqual([
      { state: "working", label: "Landing agent-a", note: "rebasing onto main", took: "1m 05s" },
      { state: "error", label: "Run x", note: "exit 3", took: "5s" },
      { state: "error", label: "Landing agent-a", note: "stopped without a word", took: "1m 05s" },
    ]);
  });
  test("Running: what each process can do now, and the log of the one opened", () => {
    expect(cardOf("running")).toBeUndefined();
    const c = cardOf("running", { [MOD.dock]: { procs: [proc(), proc({ id: "w", port: null, status: "exited", exitCode: 2 }), proc({ id: "s", status: "stopped" })], log: { id: "w", lines: ["boom"] } } });
    expect(c).toMatchObject({ count: { n: 1 }, sum: "1 running" });
    expect(c.data.procs[0]).toMatchObject({ port: ":5173", word: "running", up: "up 12m", url: "http://localhost:5173/", live: true, canFix: false, log: null });
    expect(c.data.procs[1]).toMatchObject({ word: "exited with code 2", url: null, live: false, canFix: true, log: ["boom"] });
    expect(c.data.procs[2]).toMatchObject({ word: "stopped", canFix: false });
  });
  test("Changes: edited and created files, the latest first, each with the path to open; a file only read isn't one", () => {
    expect(cardOf("changes", { [MOD.touch]: { files: [file("a.js", ["read"])] } })).toBeUndefined();
    const c = cardOf("changes", { [MOD.touch]: { base: "/r/", files: [file("ui/a.js", ["read", "edited"], NOW - 60_000), file("/etc/b", ["created"])] } });
    expect(c.sum).toBe("1 edited · 1 created");
    expect(c.data.files.map((f) => [f.kind, f.dir, f.file, f.path])).toEqual([["C", "/etc/", "b", "/etc/b"], ["E", "ui/", "a.js", "/r/ui/a.js"]]);
    // With no folder to go by, there is nothing to open.
    expect(cardOf("changes", { [MOD.touch]: { base: null, files: [file("a.js", ["edited"])] } }).data.files[0].path).toBeNull();
  });
  test("Changes lists eight until asked for all", () => {
    const patch = { [MOD.touch]: { base: "/r", total: 40, files: Array.from({ length: 11 }, (_, i) => file(`${i}.js`, ["edited"], NOW - i)) } };
    const c = cardOf("changes", patch);
    expect([c.data.files.length, c.data.more, c.count.n]).toEqual([8, 3, 40]);
    expect(cardOf("changes", patch, { lines: new Set(["changes"]) }).data).toMatchObject({ more: 0, all: true });
  });
});

/// Every card on screen: an edit held, an agent, a process and a change.
const FULL = {
  [MOD.collision]: { pending: pending() }, [MOD.agents]: { agents: [agent("a")] }, [MOD.dock]: { procs: [proc()] },
  [MOD.touch]: { base: "/r", files: [file("a.js", ["edited"])] },
};

describe("the person's order", () => {
  test("no order kept: the default one", () => {
    expect(baseOrder([])).toEqual(CARD_IDS);
    expect(baseOrder(null)).toEqual(CARD_IDS);
    expect(ids(viewOf(FULL))).toEqual(CARD_IDS);
  });
  test("a kept order wins; a card it doesn't name yet goes after the one it follows by default; the old cards' ids drop", () => {
    expect(baseOrder(["usage", "running", "claude", "kit", "activity"])).toEqual(["needs", "running", "changes", "claude", "agents", "ship"]);
    const o = baseOrder(["changes", "claude"]);
    expect([o.length, new Set(o)]).toEqual([CARD_IDS.length, new Set(CARD_IDS)]);
  });
  test("a new order of the shown cards keeps the hidden ones where they were", () => {
    const shown = ["changes", "claude", "agents", "running"];
    const next = reorder(CARD_IDS, shown);
    expect(next.indexOf("ship")).toBe(CARD_IDS.indexOf("ship"));
    expect(next.filter((id) => shown.includes(id))).toEqual(shown);
  });
  test("Needs you rises to the top, until the person places it", () => {
    const order = ["changes", ...CARD_IDS.filter((id) => id !== "changes")];
    const v = viewOf(FULL, { order });
    expect(ids(v).slice(0, 3)).toEqual(["needs", "changes", "claude"]);
    expect(v.risenIds).toEqual(["needs"]);
    // Placed by hand (a drag or ⌥↓): it stays where it was put.
    const placed = placedNow(new Set(), v.risenIds, v.risenIds);
    const order2 = reorder(order, [...ids(v).filter((id) => id !== "needs"), "needs"]);
    expect(ids(viewOf(FULL, { order: order2, placed })).at(-1)).toBe("needs");
    // Answered, it is no longer placed: the next wait rises again.
    expect(placedNow(placed, viewOf(NO_PINS, { order: order2, placed }).risenIds)).toEqual(new Set());
  });
});

describe("hidden cards (the mod keeps running)", () => {
  test("a hidden card isn't shown, and is listed to bring back", () => {
    const v = viewOf(FULL, { hidden: new Set(["claude", "changes"]) });
    expect(ids(v)).toEqual(["needs", "agents", "ship", "running"]);
    expect(v.closed).toEqual(["claude", "changes"]);
    // The mod is still on: the button's state still comes from status bridge.
    expect(v.tone).toBe("idle");
    expect(hiddenCards([], new Set(["claude", "changes", "usage"]))).toEqual([{ id: "claude", title: "Session" }, { id: "changes", title: "Changes" }]);
  });
  test("Needs you, hidden or folded, shows open while an edit waits on it, and can't be closed; for less it stays hidden", () => {
    const ui = { hidden: new Set(["needs"]), folded: new Set(["needs", "claude"]) };
    const v = viewOf(FULL, ui);
    expect(v.cards[0]).toMatchObject({ id: "needs", urgent: true, closable: false, folded: false });
    expect(v.cards[1]).toMatchObject({ id: "claude", closable: true, folded: true });
    expect(ids(viewOf({}, ui))).not.toContain("needs");
    expect(viewOf().cards[0]).toMatchObject({ id: "needs", urgent: false, closable: true });
    // The terminal asks about it already.
    expect(ids(viewOf({ [MOD.collision]: { pending: pending({ inTerminal: true }) } }, ui))).not.toContain("needs");
  });
  test("every card hidden: no cards, and the view says so", () => {
    const v = viewOf({}, { hidden: new Set(CARD_IDS) });
    expect(v.cards).toEqual([]);
    expect(v.closed.length).toBeGreaterThan(0);
    expect(v.tone).toBe("idle");
  });
});

describe("following the focused tab", () => {
  const claude = new Set(["tA", "tB"]);
  const isClaude = (id) => claude.has(id);
  test("a Claude tab: its session, the sidebar as the person left it", () => {
    const f = followTab({ focus: { termId: "tA", conn: null }, isClaude, last: null });
    expect(f).toEqual({ session: { termId: "tA", conn: null }, onClaude: true, last: { termId: "tA", conn: null } });
    expect(capAction(f)).toBe("toggle");
  });
  test("another Claude tab: that session's cards", () => {
    const f = followTab({ focus: { termId: "tB", conn: null }, isClaude, last: { termId: "tA", conn: null } });
    expect(f.session.termId).toBe("tB");
    expect(f.last.termId).toBe("tB");
  });
  test("a shell or a file: the sidebar closes, the button keeps the last session and goes back to it", () => {
    const last = { termId: "tA", conn: null };
    const shell = followTab({ focus: { termId: "tZsh", conn: null }, isClaude, last });
    expect(shell).toEqual({ session: last, onClaude: false, last });
    expect(capAction(shell)).toBe("return");
    const file = followTab({ focus: null, isClaude, last });
    expect(file.onClaude).toBe(false);
    expect(file.session).toBe(last);
  });
  test("no Claude tab yet, or the last one gone: nothing to follow", () => {
    expect(followTab({ focus: { termId: "tZsh", conn: null }, isClaude, last: null })).toEqual({ session: null, onClaude: false, last: null });
    expect(followTab({ focus: null, isClaude, last: { termId: "gone", conn: null } }).session).toBeNull();
    expect(capAction({ session: null, onClaude: false })).toBeNull();
  });
  test("the button is on (pressed in, aria-pressed) only while the sidebar shows on a Claude tab", () => {
    const tA = { termId: "tA", conn: null };
    const onTab = followTab({ focus: tA, isClaude, last: null });
    expect(capState(onTab, true)).toEqual({ on: true });
    expect(capState(onTab, false)).toEqual({ on: false });
    // on a shell the sidebar is closed whatever the person left it as
    const shell = followTab({ focus: { termId: "tZsh", conn: null }, isClaude, last: tA });
    expect(capState(shell, true)).toEqual({ on: false });
    expect(capState(shell, false)).toEqual({ on: false });
    // no session, no button
    expect(capState({ session: null, onClaude: false, last: null }, true)).toBeNull();
  });
});

describe("the report store", () => {
  test("keeps each pane's last set, its host, and how far its clock runs ahead", () => {
    setModReports("tA", { conn: { host: "studio" } }, [{ id: MOD.touch }, { nope: 1 }], Date.now() + 60_000);
    const r = modReportsOf("tA");
    expect(r.conn).toEqual({ host: "studio" });
    expect(r.mods).toEqual([{ id: MOD.touch }]);
    expect(r.skew).toBeGreaterThan(59_000);
    setModReports("tA", null, []);
    expect(modReportsOf("tA")).toBeNull();
    setModReports("tB", null, [{ id: MOD.touch }]);
    dropModReports("tB");
    expect(modReportsOf("tB")).toBeNull();
  });
});

test("times", () => {
  expect(ago(NOW - 2000, NOW)).toBe("now");
  expect(ago(NOW - 45_000, NOW)).toBe("45s");
  expect(ago(NOW - 3 * 3600_000, NOW)).toBe("3h");
  expect(elapsed(9000)).toBe("9s");
  expect(elapsed(125_000)).toBe("2m 05s");
  expect(countdown(252_000)).toBe("4:12");
  expect(countdown(1800_000)).toBe("30m");
  expect(countdown(3700_000)).toBe("1:01h");
});

describe("which mods have a card on screen", () => {
  const OPEN = { open: true };
  test("every mod that's on is on a card; the chat view and kit guard have none", () => {
    const r = reports([...idle().mods, { id: "conch-kit-guard" }, { id: "conch-from-a-later-release" }]);
    expect(shownMods(hostState(), r, OPEN).sort()).toEqual(ALL.filter((id) => id !== "conch-chat" && id !== "conch-kit-guard").sort());
  });
  test("nothing is said while the host isn't known; a host without Claude Code draws none", () => {
    expect(shownMods(null, idle(), OPEN)).toBeNull();
    expect(shownMods(hostState(), reports([]), OPEN)).toBeNull();
    expect(shownMods(hostState(ALL, false), idle(), OPEN)).toEqual([]);
  });
  test("the two that keep lines out of the terminal count only while their card is really on screen", () => {
    const has = (ui) => [MOD.quiet, MOD.agents].map((id) => shownMods(hostState(), idle(), ui).includes(id));
    expect(has(OPEN)).toEqual([true, true]);
    expect(has({ open: false })).toEqual([false, false]);
    expect(has(undefined)).toEqual([false, false]);
    expect(has({ open: true, hidden: new Set(["claude"]) })).toEqual([false, true]);
    expect(has({ open: true, folded: new Set(["agents"]) })).toEqual([true, false]);
    // The others count whether the sidebar is open or not.
    expect(shownMods(hostState(), idle(), { open: false, hidden: new Set(CARD_IDS) })).toContain(MOD.collision);
  });
  test("a mod that is off has no card, but a waiting edit always has its card", () => {
    const state = hostState(ALL.filter((id) => id !== MOD.collision));
    expect(shownMods(state, idle(), OPEN)).not.toContain(MOD.collision);
    const r = live({ [MOD.collision]: { pending: pending() } });
    expect(shownMods(state, r)).toContain(MOD.collision);
    expect(ids(modsView({ state, reports: r, now: NOW }))).toContain("needs");
  });
  test("a waiting edit shows the sidebar however it was left; one the terminal asks about doesn't", () => {
    const tab = { termId: "t1", conn: null };
    const on = { session: tab, onClaude: true, last: tab };
    expect(editWaits(live({ [MOD.collision]: { pending: pending() } }))).toBe(true);
    expect(capState(on, false, true)).toEqual({ on: true });
    expect(capState({ ...on, onClaude: false }, false, true)).toEqual({ on: false });
    expect(editWaits(live({ [MOD.collision]: { pending: pending({ inTerminal: true }) } }))).toBe(false);
    expect(editWaits(idle())).toBe(false);
  });
  test("the panes with reports are the ones to say it for", () => {
    setModReports("t-say", { conn: null }, idle().mods);
    expect(reportingPanes()).toContain("t-say");
    dropModReports("t-say");
    expect(reportingPanes()).not.toContain("t-say");
  });
});

test("an old report, or a broken one, never breaks a card", () => {
  const odd = ["x", 3, {}, null, [null], [{}], [3]];
  for (const v of odd) {
    const junk = ALL.map((id) => ({ id, files: v, procs: v, limits: v, events: v, attached: v, agents: v, transcript: v, failed: v, pins: v, jobs: v, actions: v, log: v, line: v, cache: v, ctx: v, base: v, state: v, phase: v, pending: null }));
    expect(() => modsView({ state: hostState(), reports: reports(junk), now: NOW, ui: { lines: new Set(["shield", "changes"]) } })).not.toThrow();
  }
  expect(ids(modsView({ state: hostState(), reports: reports(ALL.map((id) => ({ id }))), now: NOW }))).toEqual(["claude"]);
});

describe("a pane that shows Claude's agents", () => {
  const view = (v) => ({ conn: null, job: null, list: false, ...v });
  test("the list asks for an agent to be opened, with no cards", () => {
    const v = agentsView({ state: hostState(), view: view({ list: true }), host: "studio" });
    expect(v.cards).toEqual([]);
    expect(v.note.title).toBe("Open an agent to see its cards.");
    expect(v.label).toBe("Claude agents on studio");
  });
  test("an agent just opened is being read", () => {
    expect(agentsView({ state: hostState(), view: view({ job: "d7fe4c93" }) }).note.title).toBe("Reading this agent's cards…");
  });
  test("nothing where there would be no cards: no Claude Code, every mod off, a host not asked yet", () => {
    const list = view({ list: true });
    expect(agentsView({ state: hostState(ALL, false), view: list })).toBeNull();
    expect(agentsView({ state: hostState([]), view: list })).toBeNull();
    expect(agentsView({ state: null, view: list })).toBeNull();
    expect(agentsView({ state: hostState(), view: null })).toBeNull();
  });
  test("what the pane showed before goes with it, and the pane with its tab", () => {
    setModReports("t-ag", { conn: null }, [{ id: MOD.touch }]);
    setPaneView("t-ag", { conn: null }, { job: "d7fe4c93" });
    expect(modReportsOf("t-ag")).toBeNull();
    expect(paneViewOf("t-ag")).toEqual({ conn: null, job: "d7fe4c93", list: false });
    setModReports("t-ag", { conn: null }, [{ id: MOD.touch }]);
    setPaneView("t-ag", { conn: null }, { list: true });
    expect(modReportsOf("t-ag")).toBeNull();
    dropModReports("t-ag");
    expect(paneViewOf("t-ag")).toBeNull();
  });
});
