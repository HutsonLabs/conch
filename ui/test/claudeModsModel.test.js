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
    expect(v.cards[0].id).toBe("claude");
    expect(v.cards.map((c) => c.id)).toEqual(["claude", "turn", "kit", "desk", "shield", "usage", "handoff", "procs", "touched", "mentions", "detach", "collision"]);
  });
});

describe("Settings › Claude mods' switches", () => {
  test("an off mod has no card and no part in the button, whatever it last reported", () => {
    const off = ALL.filter((id) => id !== MOD.kit && id !== MOD.bridge);
    const v = modsView({ state: hostState(off), reports: idle(), now: NOW });
    expect(v.cards.map((c) => c.id)).not.toContain("kit");
    expect(v.cards.map((c) => c.id)).not.toContain("turn");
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
    expect(switchesStale(hostState(ALL.filter((id) => id !== MOD.kit)), idle())).toBe(true);
    expect(switchesStale(hostState(), idle())).toBe(false);
    expect(switchesStale(null, idle())).toBe(false);
    expect(enabledOf(hostState([MOD.kit]))).toEqual(new Set([MOD.kit]));
  });
});

describe("the cards", () => {
  const live = (patch) => reports(idleReports(() => true, NOW).map((r) => (patch[r.id] ? { ...r, ...patch[r.id] } : r)));

  test("Claude: status bridge's state, how long, the tool, the session", () => {
    const v = modsView({
      state: hostState(),
      reports: live({ [MOD.bridge]: { state: "working", since: NOW - 125_000, tool: "Bash: bun test", turns: 2 } }),
      now: NOW,
      host: "This Mac",
    });
    expect(v.tone).toBe("working");
    expect(v.label).toBe("Claude Code — Working · 2m 05s");
    expect(v.cards[0].data).toMatchObject({ state: "working", tool: "Bash: bun test", turns: 2, host: "This Mac" });
  });
  test("what waits on you moves up under Claude, and its card says so (the button has no count)", () => {
    const v = modsView({
      state: hostState(),
      reports: live({
        [MOD.collision]: { pending: { path: "ui/src/minimap.js", by: "Tidy minimap scroll", session: "9d03", tool: "Edit", mins: 4, stat: "+1 −1" } },
        [MOD.kit]: { deny: { command: 'git commit -am "x"', jj: 'jj commit -m "x"', at: NOW - 60_000 } },
      }),
      now: NOW,
    });
    expect(v.cards.slice(0, 3).map((c) => c.id)).toEqual(["claude", "kit", "collision"]);
    expect(v.needs).toBe(2);
    expect(v.cards.filter((c) => c.urgent).map((c) => c.id)).toEqual(["kit", "collision"]);
    expect(v.cards[1].data.last).toMatchObject({ jj: 'jj commit -m "x"', ago: "1m" });
    expect(v.cards[2].count).toEqual({ n: 1, tone: "y" });
  });
  test("Usage: three rings (cache, context, 5-hour) and the week as a bar, each with its meter values", () => {
    const H = 3_600_000;
    const v = modsView({
      state: hostState(),
      reports: live({ [MOD.cache]: {
        ctx: { usedK: 124, windowK: 200 },
        limits: [
          { kind: "five_hour", label: "5-hour", pct: 41, at: NOW + 2 * H + 14 * 60_000 },
          { kind: "seven_day", label: "Weekly", pct: 27, resets: "Fri 9:00", at: NOW + 86 * H },
        ],
        cache: { coldAt: NOW + 252_000, ttl: 300 },
      } }),
      now: NOW,
    });
    const c = v.cards.find((x) => x.id === "usage");
    expect(c.sum).toBe("5h 41% · week 27%");
    expect(c.data.rings).toEqual([
      { m: "cache", cap: "Cache", val: "4:12", sub: "warm · 5m TTL", now: 252, max: 300, pct: 84, text: "4:12 left of 5m" },
      { m: "ctx", cap: "Context", val: "62%", sub: "124k / 200k", now: 62, max: 100, pct: 62, text: "62% · 124k of 200k tokens" },
      { m: "h5", cap: "5-hour", val: "41%", sub: "resets in 2h 14m", now: 41, max: 100, pct: 41, text: "41% used · resets in 2h 14m" },
    ]);
    expect(c.data.bars).toEqual([
      { m: "wk", label: "Weekly", pct: 27, resets: "Fri 9:00", in: "3d 14h", text: "27% used · resets Fri 9:00, in 3d 14h" },
    ]);
  });
  test("Usage degrades: no 5-hour window is left out (never a zero), a reset with no time says only its day, no request yet is cold", () => {
    const v = modsView({
      state: hostState(),
      reports: live({ [MOD.cache]: { ctx: { usedK: 38, windowK: 200 }, limits: [{ label: "Weekly", pct: 50, resets: "Fri" }], cache: null } }),
      now: NOW,
    });
    const c = v.cards.find((x) => x.id === "usage");
    expect(c.sum).toBe("week 50%");
    expect(c.data.rings.map((r) => r.m)).toEqual(["cache", "ctx"]);
    expect(c.data.rings[0]).toEqual({ m: "cache", cap: "Cache", val: "—", sub: "no request yet", now: 0, max: 100, pct: 0, text: "cold, no request yet" });
    expect(c.data.bars).toEqual([{ m: "wk", label: "Weekly", pct: 50, resets: "Fri", in: "", text: "50% used · resets Fri" }]);
  });
  test("Usage: the 1h cache cools in its last five minutes and goes cold; a 5-hour reset given as text; no limits at all", () => {
    const at = (left, limits = []) => modsView({
      state: hostState(),
      reports: live({ [MOD.cache]: { ctx: { usedK: 124, windowK: 200 }, limits, cache: { coldAt: NOW + left, ttl: 3600 } } }),
      now: NOW,
    }).cards.find((x) => x.id === "usage");
    expect(at(252_000).data.rings[0]).toMatchObject({ val: "4:12", sub: "cooling · 1h TTL", now: 252, max: 3600, pct: 7, text: "4:12 left of 1h" });
    expect(at(1_800_000).data.rings[0]).toMatchObject({ val: "30m", sub: "warm · 1h TTL", pct: 50 });
    expect(at(-5_000).data.rings[0]).toMatchObject({ val: "0:00", sub: "cold · 1h TTL", now: 0, pct: 0, text: "cold" });
    const u = at(252_000, [{ label: "5h", pct: 12, resets: "14:00" }]);
    expect(u.data.rings[2]).toMatchObject({ m: "h5", sub: "resets 14:00", text: "12% used · resets 14:00" });
    expect(u.sum).toBe("5h 12%");
    expect(at(252_000).sum).toBe("62% context");
    expect(at(252_000).data.bars).toEqual([]);
  });
  test("Processes, Touched and the shield", () => {
    const v = modsView({
      state: hostState(),
      reports: live({
        [MOD.dock]: { procs: [{ id: "dev", cmd: "bun run dev", port: 5173, pid: 4, status: "ready", since: NOW - 754_000 }, { id: "w", cmd: "w", status: "stopped" }] },
        [MOD.touch]: { files: [{ path: "ui/src/minimap.js", kinds: ["read", "edited"], at: NOW - 30_000 }, { path: "a.txt", kinds: ["created"], at: NOW }] },
        [MOD.shield]: { blocked: 1, masked: 2, alert: "prints a file of credentials", events: [{ kind: "blocked", text: "Blocked a read", tool: "Bash", at: NOW - 60_000 }] },
      }),
      now: NOW,
      ui: { touchFilter: "E", folded: new Set(["usage"]) },
    });
    const procs = v.cards.find((c) => c.id === "procs");
    expect(procs.count).toEqual({ n: 1, tone: null });
    expect(procs.data.procs[0]).toMatchObject({ port: ":5173", word: "running", up: "up 12m" });
    expect(procs.data.procs[1].word).toBe("stopped");
    const touched = v.cards.find((c) => c.id === "touched");
    expect(touched.sum).toBe("1 edited · 1 created");
    expect(touched.data.files.map((f) => f.file)).toEqual(["minimap.js"]);
    const shield = v.cards.find((c) => c.id === "shield");
    expect(shield.urgent).toBe(true);
    expect(shield.data.events[0].meta).toBe("Bash · 1m");
    expect(v.cards.find((c) => c.id === "usage").folded).toBe(true);
  });
});

const waiting = () => reports(idleReports(() => true, NOW).map((r) => (r.id === MOD.collision
  ? { ...r, pending: { path: "ui/src/minimap.js", by: "Tidy minimap scroll", session: "9d03", tool: "Edit", mins: 4, stat: "+1 −1" } }
  : r)));
const ids = (v) => v.cards.map((c) => c.id);

describe("the person's order", () => {
  test("no order kept: the default one", () => {
    expect(baseOrder([])).toEqual(CARD_IDS);
    expect(baseOrder(null)).toEqual(CARD_IDS);
  });
  test("a kept order wins; a card it doesn't name yet goes after the one it follows by default; unknown ids drop", () => {
    const kept = ["usage", "claude", "nope", "turn", "shield", "procs", "touched", "mentions", "detach", "collision"];
    expect(baseOrder(kept)).toEqual(["usage", "handoff", "claude", "turn", "kit", "desk", "shield", "procs", "touched", "mentions", "detach", "collision"]);
    expect(baseOrder(["turn", "claude"])[0]).toBe("turn");
    const o = baseOrder(["usage", "claude"]);
    expect(new Set(o)).toEqual(new Set(CARD_IDS));
    expect(o.length).toBe(CARD_IDS.length);
  });
  test("the cards come in the kept order", () => {
    const order = ["usage", "claude", "procs", ...CARD_IDS.filter((id) => !["usage", "claude", "procs"].includes(id))];
    const v = modsView({ state: hostState(), reports: idle(), now: NOW, ui: { order } });
    expect(ids(v)).toEqual(order);
  });
  test("a new order of the shown cards keeps the hidden ones where they were", () => {
    const hidden = new Set(["kit"]);
    const shown = ["claude", "desk", "shield", "turn", "usage", "handoff", "procs", "touched", "mentions", "detach", "collision"];
    const next = reorder(CARD_IDS, shown);
    expect(next.indexOf("kit")).toBe(CARD_IDS.indexOf("kit"));
    expect(next.filter((id) => !hidden.has(id))).toEqual(shown);
  });
  test("a card that waits on you rises under Claude's, until the person places it", () => {
    const order = ["usage", ...CARD_IDS.filter((id) => id !== "usage")];
    const v = modsView({ state: hostState(), reports: waiting(), now: NOW, ui: { order } });
    expect(ids(v).slice(0, 3)).toEqual(["usage", "claude", "collision"]);
    expect(v.urgentIds).toEqual(["collision"]);
    // Placed by hand (a drag or ⌥↓): it stays where it was put.
    const placed = placedNow(new Set(), v.urgentIds, v.urgentIds);
    const order2 = reorder(order, [...ids(v).filter((id) => id !== "collision"), "collision"]);
    const v2 = modsView({ state: hostState(), reports: waiting(), now: NOW, ui: { order: order2, placed } });
    expect(ids(v2).at(-1)).toBe("collision");
    // Answered, it is no longer placed: the next wait rises again.
    const quiet = modsView({ state: hostState(), reports: idle(), now: NOW, ui: { order: order2, placed } });
    expect(placedNow(placed, quiet.urgentIds)).toEqual(new Set());
  });
});

describe("hidden cards (the mod keeps running)", () => {
  test("a hidden card isn't shown, and is listed to bring back", () => {
    const v = modsView({ state: hostState(), reports: idle(), now: NOW, ui: { hidden: new Set(["usage", "kit"]) } });
    expect(ids(v)).not.toContain("usage");
    expect(ids(v)).not.toContain("kit");
    expect(v.closed).toEqual(["kit", "usage"]);
    // The mod is still on: the button's state still comes from status bridge.
    expect(v.tone).toBe("idle");
    expect(hiddenCards([], new Set(["usage", "kit", "nope"]))).toEqual([{ id: "kit", title: "kit guard" }, { id: "usage", title: "Usage" }]);
  });
  test("a card that waits on you shows while it waits even if hidden, and can't be closed", () => {
    const v = modsView({ state: hostState(), reports: waiting(), now: NOW, ui: { hidden: new Set(["collision"]) } });
    const c = v.cards.find((x) => x.id === "collision");
    expect(c).toBeTruthy();
    expect(c.closable).toBe(false);
    expect(v.cards.find((x) => x.id === "usage").closable).toBe(true);
  });
  test("every card hidden: no cards, and the view says so", () => {
    const v = modsView({ state: hostState(), reports: idle(), now: NOW, ui: { hidden: new Set(CARD_IDS) } });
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
    setModReports("tA", { conn: { host: "studio" } }, [{ id: MOD.kit }, { nope: 1 }], Date.now() + 60_000);
    const r = modReportsOf("tA");
    expect(r.conn).toEqual({ host: "studio" });
    expect(r.mods).toEqual([{ id: MOD.kit }]);
    expect(r.skew).toBeGreaterThan(59_000);
    setModReports("tA", null, []);
    expect(modReportsOf("tA")).toBeNull();
    setModReports("tB", null, [{ id: MOD.kit }]);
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

describe("what stands in for the terminal", () => {
  const pending = (extra = {}) => ({ path: "a.js", by: "b", tool: "Edit", mins: 1, stat: "+1 −1", diff: ["+ x"], inTerminal: false, ...extra });
  const withPending = (p, on = ALL) => reports(idle(on).mods.map((r) => (r.id === MOD.collision ? { ...r, pending: p } : r)));

  test("every mod that's on has a card, so each may leave the terminal; one without a card here never does (the chat view has none: claudeChat.js)", () => {
    const r = reports([...idle().mods, { id: "conch-from-a-later-release" }]);
    expect(shownMods(hostState(), r).sort()).toEqual(ALL.filter((id) => id !== "conch-chat").sort());
    // Each listed one really is on screen, or in a card that was closed.
    const v = modsView({ state: hostState(), reports: r, now: NOW });
    expect(new Set(v.cards.map((c) => c.mod))).toEqual(new Set(shownMods(hostState(), r)));
  });
  test("nothing is said while the host isn't known; a host without Claude Code draws none", () => {
    expect(shownMods(null, idle())).toBeNull();
    expect(shownMods(hostState(), reports([]))).toBeNull();
    expect(shownMods(hostState(ALL, false), idle())).toEqual([]);
  });
  test("a mod that is off has no card, so what still runs of it stays in the terminal — but a waiting edit always has its card", () => {
    const state = hostState(ALL.filter((id) => id !== MOD.collision && id !== MOD.kit));
    expect(shownMods(state, idle())).not.toContain(MOD.collision);
    expect(shownMods(state, idle())).not.toContain(MOD.kit);
    const r = withPending(pending());
    expect(shownMods(state, r)).toContain(MOD.collision);
    expect(modsView({ state, reports: r, now: NOW }).cards.map((c) => c.id)).toContain("collision");
  });
  test("a waiting edit shows the sidebar however it was left, its card unfolded and first; one the terminal asks about doesn't", () => {
    const tab = { termId: "t1", conn: null };
    const on = { session: tab, onClaude: true, last: tab };
    const r = withPending(pending());
    expect(editWaits(r)).toBe(true);
    expect(capState(on, false, true)).toEqual({ on: true });
    expect(capState({ ...on, onClaude: false }, false, true)).toEqual({ on: false });
    const v = modsView({ state: hostState(), reports: r, now: NOW, ui: { folded: new Set(["collision"]), hidden: new Set(["collision"]) } });
    expect(v.cards[1]).toMatchObject({ id: "collision", folded: false, closable: false });
    expect(editWaits(withPending(pending({ inTerminal: true })))).toBe(false);
    expect(editWaits(idle())).toBe(false);
  });
  test("the panes with reports are the ones to say it for", () => {
    setModReports("t-say", { conn: null }, idle().mods);
    expect(reportingPanes()).toContain("t-say");
    dropModReports("t-say");
    expect(reportingPanes()).not.toContain("t-say");
  });
});

describe("Handoff", () => {
  const cardOf = (extra) => {
    const r = reports(idle().mods.map((x) => (x.id === MOD.handoff ? { ...x, ...extra } : x)));
    const v = modsView({ state: hostState(), reports: r, now: NOW });
    return { card: v.cards.find((c) => c.id === "handoff"), at: v.cards.findIndex((c) => c.id === "handoff") };
  };
  test("watching: the fill against its range, and what it can be told", () => {
    const { card } = cardOf({ usedK: 88 });
    expect(card).toMatchObject({ sum: "at 120k", lifted: false, closable: true });
    expect(card.data).toMatchObject({ head: "Watching", used: "88k / 200k", pct: 44, band: { left: 60, width: 15 }, acts: ["now", "off"], steps: [] });
  });
  test("it rises under Claude's card while it hands off, with no button to press then", () => {
    expect(cardOf({ phase: "draining", usedK: 124, held: 1 })).toMatchObject({ at: 1, card: { sum: "when this turn ends", data: { held: "1 new subagent held for the fresh chat." } } });
    const { card, at } = cardOf({ phase: "swapping" });
    expect(at).toBe(1);
    expect(card.data.steps.map((s) => s.state)).toEqual(["done", "working"]);
    expect(card.data.acts).toEqual([]);
  });
  test("off, or where it can't work, it offers to turn on; after one, the count and the file", () => {
    expect(cardOf({ isOff: true, phase: "draining" }).card.data.acts).toEqual(["on"]);
    expect(cardOf({ blocked: "no terminal" }).card.data).toMatchObject({ line: "no terminal", acts: ["on"] });
    expect(cardOf({ count: 2, file: "x.md" }).card).toMatchObject({ sum: "2 so far", count: { n: 2 }, data: { file: "x.md", keepDays: 14 } });
  });
});

test("an old report, or a broken one, never breaks a card", () => {
  const junk = ALL.map((id) => ({ id, files: "x", procs: 3, limits: {}, marks: null, events: 1, attached: 0, decisions: "", state: 9, phase: {}, pending: null }));
  expect(() => modsView({ state: hostState(), reports: reports(junk), now: NOW })).not.toThrow();
  expect(modsView({ state: hostState(), reports: reports(ALL.map((id) => ({ id }))), now: NOW }).cards.length).toBeGreaterThan(5);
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
    setModReports("t-ag", { conn: null }, [{ id: MOD.kit }]);
    setPaneView("t-ag", { conn: null }, { job: "d7fe4c93" });
    expect(modReportsOf("t-ag")).toBeNull();
    expect(paneViewOf("t-ag")).toEqual({ conn: null, job: "d7fe4c93", list: false });
    setModReports("t-ag", { conn: null }, [{ id: MOD.kit }]);
    setPaneView("t-ag", { conn: null }, { list: true });
    expect(modReportsOf("t-ag")).toBeNull();
    dropModReports("t-ag");
    expect(paneViewOf("t-ag")).toBeNull();
  });
});

describe("kit desk's card", () => {
  const desk = (extra = {}) => {
    const r = reports(idle().mods.map((x) => (x.id === MOD.desk ? { ...x, ...extra } : x)));
    return modsView({ state: hostState(), reports: r, now: NOW }).cards.find((c) => c.id === "desk");
  };
  const pin = (id, over = {}) => ({ id, page: "/app/", target: "", text: `pin ${id}`, at: NOW - 60_000, isNew: false, ...over });

  test("pins, the latest first; the new ones are counted", () => {
    const c = desk({ pins: [pin("a"), pin("b", { isNew: true, target: "Editor" }), pin("c", { text: "" })] });
    expect(c.count).toEqual({ n: 1, tone: "y" });
    expect(c.sum).toBe("3 open pins");
    expect(c.urgent).toBe(false);
    expect(c.data.pins.map((p) => [p.id, p.where, p.text])).toEqual([["c", "/app/", "(no text)"], ["b", "/app/ · Editor", "pin b"], ["a", "/app/", "pin a"]]);
    expect(desk({ pins: Array.from({ length: 8 }, (_, i) => pin(String(i))) }).data.more).toBe(3);
  });
  test("what kit is doing is the card's line, and how it ended is said", () => {
    const job = (over) => ({ kind: "merge", name: "agent-a", state: "running", note: "rebasing onto main", startedAt: NOW - 65_000, finishedAt: null, ...over });
    const c = desk({ pins: [], jobs: [job(), job({ kind: "run", name: "x", state: "failed", note: "exited · exit 3", finishedAt: NOW - 60_000 }), job({ state: "lost" })] });
    expect(c.sum).toBe("Landing agent-a");
    expect(c.data.jobs).toEqual([
      { state: "working", label: "Landing agent-a", note: "rebasing onto main", took: "1m 05s" },
      { state: "error", label: "Run x", note: "exited · exit 3", took: "5s" },
      { state: "error", label: "Landing agent-a", note: "stopped without a word", took: "1m 05s" },
    ]);
  });
  test("a report with nothing in it is quiet", () => {
    const v = modsView({ state: hostState(), reports: reports([{ id: MOD.desk }]), now: NOW });
    const c = v.cards.find((x) => x.id === "desk");
    expect([c.sum, c.count, c.data.pins, c.data.jobs, c.data.machines]).toEqual(["quiet", null, [], [], null]);
  });
});

test("kit guard's card says which kind of command it denied", () => {
  const card = (command) => {
    const r = reports(idle().mods.map((x) => (x.id === MOD.kit ? { ...x, deny: { command, jj: null, instead: "x", at: NOW } } : x)));
    return modsView({ state: hostState(), reports: r, now: NOW }).cards.find((c) => c.id === "kit").sum;
  };
  expect([card("git commit -m x"), card("jj describe")]).toEqual(["denied a git write", "denied a jj command"]);
});
