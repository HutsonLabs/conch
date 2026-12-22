// The Claude button and its cards (claudeModsModel.js): what shows, for
// which pane and host, and what each card holds, from the reports a pane's
// mods send (pty://mods, today only from the design site's demo backend,
// design/app/demo.ts) and its host's claude_mods_list answer.
import { describe, expect, test } from "bun:test";
import {
  MOD, ago, countdown, dropModReports, elapsed, enabledOf, modReportsOf, modsPresent, modsView, setModReports, switchesStale,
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
  test("no reports, no button: the real app today", () => {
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
    expect(v.cards.map((c) => c.id)).toEqual(["claude", "turn", "kit", "shield", "usage", "procs", "touched", "mentions", "detach", "collision"]);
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
  test("what waits on you moves up under Claude, and the button counts it", () => {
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
    expect(v.cards[1].data.last).toMatchObject({ jj: 'jj commit -m "x"', ago: "1m" });
    expect(v.cards[2].count).toEqual({ n: 1, tone: "y" });
  });
  test("Usage: context, the limits, the cache's countdown", () => {
    const v = modsView({
      state: hostState(),
      reports: live({ [MOD.cache]: { ctx: { usedK: 124, windowK: 200 }, cache: { coldAt: NOW + 252_000, ttl: 3600 } } }),
      now: NOW,
    });
    const u = v.cards.find((c) => c.id === "usage").data;
    expect(u.ctx).toEqual({ pct: 62, label: "124k / 200k · 62%" });
    expect(u.limits[0]).toEqual({ label: "Weekly", pct: 50, note: "resets Fri" });
    expect(u.cache).toEqual({ left: "4:12", pct: 7, word: "cooling" });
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
