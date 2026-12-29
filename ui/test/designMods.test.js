// The design site's Claude Code mods (design/app/mods.ts) in the demo shell
// (design/app/demo.ts) at speed 0: `claude mods live` plays a session in
// Claude Code's TUI in which the mods draw nothing, sends the escape
// sequences Conch reads, reports what each mod's card shows, and gives the
// shell back. Settings › Claude mods' commands (claude_mods_list /
// claude_mods_set) are answered in memory, and the shell's list follows them.
import { test, expect } from "bun:test";
import { backend } from "../../design/app/demo.ts";
import { MODS, modsMenu, plain as plainOf, SNAPSHOT } from "../../design/app/mods.ts";
import { readScreen } from "../src/agentSessions.js";
import CATALOG from "../../claude-mods/catalog.json";

const dec = new TextDecoder();

/// A demo backend with one shell (t1) and everything it emitted.
function world({ allOn = true, cols = 100, rows = 30 } = {}) {
  const events = [];
  const text = { t1: "" };
  const demo = backend({
    speed: 0,
    emit: (event, payload) => {
      events.push({ event, payload });
      const m = /^pty:\/\/output\/(t\d)$/.exec(event);
      if (m) text[m[1]] = (text[m[1]] ?? "") + dec.decode(new Uint8Array(payload.bytes));
    },
  });
  // Every mod on unless a test asks for the defaults.
  if (allOn) for (const m of MODS) demo.invoke("claude_mods_set", { name: m.id, enabled: true });
  demo.invoke("pty_spawn", { termId: "t1", cwd: null, cols, rows });
  const send = (data) => demo.invoke("pty_write", { termId: "t1", data });
  const until = async (pred, what) => {
    for (let i = 0; i < 30000; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 1));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  return { demo, events, text, send, until };
}

const prompts = (s) => s.split("\x1b]133;D;0\x07").length - 1;

const NAMES = [
  "conch-status-bridge", "conch-pane-mentions", "conch-process-dock", "conch-collision-guard", "conch-cache-keeper",
  "conch-touch-map", "conch-secret-shield", "conch-detach", "conch-kit-guard",
  "conch-handoff", "conch-kit-desk", "conch-chat", "conch-subagents", "conch-quiet",
];

test("the demo's mods are claude-mods/catalog.json's: ids, titles, descriptions and defaults, in order", async () => {
  expect(MODS.map((m) => m.id)).toEqual(CATALOG.map((c) => c.name));
  expect(MODS.map((m) => m.defaultEnabled)).toEqual(CATALOG.map((c) => c.defaultEnabled));
  expect(MODS.map((m) => m.name)).toEqual(CATALOG.map((c) => c.title));
  const st = await world({ allOn: false }).demo.invoke("claude_mods_list", {});
  expect(st.mods.map(({ name, title, description, defaultEnabled }) => ({ name, title, description, defaultEnabled }))).toEqual(CATALOG);
});

test("claude mods lists them all, by their plugin names; help names it; no host tint", async () => {
  expect(MODS.map((m) => m.id)).toEqual(NAMES);
  expect(MODS.some((m) => /tint|host/i.test(m.name + m.id))).toBe(false);
  const menu = modsMenu();
  for (const m of MODS) expect(menu).toContain(m.name);
  expect(plainOf(menu)).toContain("Manage: Settings → Claude mods");
  const w = world();
  w.send("help\r");
  w.send("claude mods\r");
  await w.until(() => prompts(w.text.t1) === 2, "two prompts");
  expect(w.text.t1).toContain("claude mods");
  expect(w.text.t1).toContain("Collision guard");
  expect(w.text.t1).not.toContain("\x1b]11;");
});

test("claude_mods_list / claude_mods_set: every mod with its default, toggled in memory", async () => {
  const { demo } = world({ allOn: false });
  const st = await demo.invoke("claude_mods_list", {});
  expect(st.claude).toEqual({ installed: true, path: "/usr/local/bin/claude", version: "2.1.353" });
  expect(st.error).toBeNull();
  expect(st.bundled).toBe(true);
  expect(st.reload).toBe(false); // nothing switched yet
  expect(typeof st.dir).toBe("string");
  expect(st.mods.map((m) => m.name)).toEqual(NAMES);
  for (const m of st.mods) {
    expect(Object.keys(m).sort()).toEqual(["defaultEnabled", "description", "enabled", "installed", "name", "title"]);
    expect(m.enabled).toBe(m.defaultEnabled);
    expect(m.installed).toBe(m.defaultEnabled);
  }
  expect(st.mods.find((m) => m.name === "conch-kit-guard").enabled).toBe(true);
  const off = await demo.invoke("claude_mods_set", { name: "conch-secret-shield", enabled: false });
  expect(off.mods.find((m) => m.name === "conch-secret-shield")).toMatchObject({ enabled: false, installed: true });
  expect(off.reload).toBe(true);
  const kitOff = await demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  expect(kitOff.mods.find((m) => m.name === "conch-kit-guard")).toMatchObject({ enabled: false, installed: true });
  const on = await demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: true });
  expect(on.mods.find((m) => m.name === "conch-kit-guard")).toMatchObject({ enabled: true, installed: true });
  expect((await demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-secret-shield").enabled).toBe(false);
  await expect(demo.invoke("claude_mods_set", { name: "conch-nope", enabled: true })).rejects.toBe("no mod conch-nope");
});

test("a connected server's mods are its own; an unreachable one's can't be asked", async () => {
  const { demo } = world({ allOn: false });
  const studio = { host: "studio", user: "hutson" };
  const box = { host: "box.tail3c1e.ts.net", user: "dev" };
  const st = await demo.invoke("claude_mods_list", { conn: studio });
  expect(st.mods.map((m) => m.name)).toEqual(NAMES);
  expect(st.mods.every((m) => m.enabled === m.defaultEnabled)).toBe(true);
  const off = await demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: false, conn: studio });
  expect(off.mods.find((m) => m.name === "conch-touch-map").enabled).toBe(false);
  expect(off.reload).toBe(true);
  // This Mac's and box's are untouched.
  const mac = await demo.invoke("claude_mods_list", {});
  expect(mac.mods.find((m) => m.name === "conch-touch-map").enabled).toBe(true);
  expect(mac.reload).toBe(false);
  expect((await demo.invoke("claude_mods_list", { conn: box })).mods.find((m) => m.name === "conch-touch-map").enabled).toBe(true);
  await expect(demo.invoke("claude_mods_list", { conn: { host: "pi.tail3c1e.ts.net", user: "hutson" } })).rejects.toContain("isn't connected");
});

test("an off mod is dimmed in the list", async () => {
  const w = world({ allOn: false });
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  w.send("claude mods\r");
  await w.until(() => prompts(w.text.t1) === 1, "a prompt");
  const t = plainOf(w.text.t1);
  expect(t).toMatch(/ 6 {2}Touch map +off /);
  expect(t).toMatch(/ 9 {2}kit guard +off /);
  expect(t).not.toMatch(/ 1 {2}Status bridge +off/);
  expect(w.text.t1).toContain("\x1b[2m 6\x1b[0m");
});

/// Claude Code's prompt as it draws it: a full-width rule, the `> ` input
/// line, a rule (no sides, no rounded corners).
const PROMPT = /^─+\n>( .*)?\n─+$/m;
/// What a mod would have drawn: a pane's or a toast's frame, the engine's
/// [-] on a row above the prompt, a status line entry.
const DRAWN = /[╭✕◫]|\[-\]|⚠ conch-/;

test("no ⌘ or ⌥ key in the mods list or any mod's line", () => {
  expect(modsMenu()).not.toMatch(/[⌘⌥]/);
  expect(MODS.map((m) => m.line).join("\n")).not.toMatch(/[⌘⌥]/);
});

/// `claude mods live` in a world whose Look is the snapshot (not this machine's ~/.claude).
async function live(off = [], { cols = 120, rows = 40, cards = [] } = {}) {
  const events = [];
  let t = "";
  const demo = backend({
    speed: 0, look: SNAPSHOT,
    emit: (event, payload) => {
      events.push({ event, payload });
      if (event === "pty://output/t1") t += dec.decode(new Uint8Array(payload.bytes));
    },
  });
  for (const m of MODS) await demo.invoke("claude_mods_set", { name: m.id, enabled: !off.includes(m.id) });
  await demo.invoke("pty_spawn", { termId: "t1", cwd: null, cols, rows });
  const send = (data) => demo.invoke("pty_write", { termId: "t1", data });
  const until = async (pred, what) => {
    for (let i = 0; i < 30000; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 1));
    }
    throw new Error(`timed out waiting for ${what}`);
  };
  await until(() => t.includes("❯"), "the first prompt");
  if (cards.length) await demo.invoke("claude_mods_shown", { termId: "t1", mods: cards });
  send("claude mods live\r");
  await until(() => t.includes("done · 1–9"), "the live session to finish");
  const screen = await demo.invoke("pane_capture", { session: "hut_sh_mods" });
  return { demo, events, send, until, screen, text: () => t, all: () => plainOf(t) };
}

test("claude mods live: every mod that's on in one session, and none of them draws in the terminal", async () => {
  const w = await live([], { cols: 180, rows: 50 });
  for (const [cols, rows] of [[180, 50], [120, 40], [80, 40]]) {
    await w.demo.invoke("pty_resize", { termId: "t1", cols, rows });
    const screen = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
    const lines = screen.split("\n");
    for (const line of lines) expect([...line].length).toBeLessThanOrEqual(cols);
    expect(lines.length).toBeLessThanOrEqual(rows);
    expect(screen).toMatch(PROMPT);
    expect(screen).not.toMatch(DRAWN);
  }
  // This Mac's look: its status line, its mode, the legend.
  expect(w.screen).toContain("~/code/conch main");
  expect(w.screen).toContain("⏵⏵ auto mode on");
  expect(w.screen).toMatch(/1●bridge .* 9●kit 10●handoff 11●desk 12●chat 13●agents 14●quiet/);
  // Each mod acted, in Claude Code's own words.
  const all = w.all();
  for (const s of ["@pane:bun", 'conch-process-dock: started as the managed process "dev"', "Reason: conch is a jj repo:",
    "Reason: conch-secret-shield blocked this command", "Detached to Conch agent ag-7f3"]) expect(all).toContain(s);
  expect(all).not.toMatch(DRAWN);
  expect(all).not.toMatch(/bun·conch|aHV0c29u/);
  expect(all).not.toMatch(/※ [^※]* off —/);
  expect(all).not.toMatch(/[⌘⌥]/);
  // The theme's colours, as 24-bit (Conch — Subliminal's claude blue).
  expect(w.text()).toContain("38;2;102;153;204");
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

test("an edit that waits asks on its card; with no card, in Claude Code's own dialog, whose Show diff goes to the transcript", async () => {
  const pendings = (w) => modReports(w.events).map((p) => reportOf(p, "conch-collision-guard")?.pending).filter(Boolean);
  const bare = await live();
  for (const s of ["Ask · Collision", "Show diff", "+ const pad = PAD_ROWS;"]) expect(bare.all()).toContain(s);
  expect(pendings(bare).some((p) => p.inTerminal)).toBe(true);
  const card = await live([], { cards: ["conch-collision-guard"] });
  expect(card.all()).not.toContain("Ask · Collision");
  expect(pendings(card).length).toBeGreaterThan(0);
  expect(pendings(card).every((p) => p.inTerminal === false)).toBe(true);
}, 30000);

test("claude mods live with every mod off is plain Claude Code, a ※ line where each would have acted", async () => {
  const w = await live(NAMES);
  const all = w.all();
  for (const s of ["Collision", "conch-process-dock: started", "secret-shield blocked", "Detached to Conch agent", "⚠ conch-"]) expect(all).not.toContain(s);
  expect(all).toContain("Unknown slash command: detach");
  // settings.json's own kit hook still guards git, without the mod.
  expect(all).toContain("PreToolUse:Bash hook error: [kit hook guard]");
  expect((all.match(/※ \S+[^※]* off —/g) ?? []).length).toBeGreaterThanOrEqual(7);
  expect(w.text()).not.toContain("\x1b]7501;");
}, 30000);

test("claude mods live: 1–9 turn a mod on and off as it plays, the same switch as Settings", async () => {
  const w = await live([], { cols: 180 });
  w.send("5");
  expect((await w.demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-cache-keeper").enabled).toBe(false);
  const screen = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  expect(screen).toContain("5○cache");
  expect(reportOf(lastReport(w.events), "conch-cache-keeper")).toBeUndefined();
  w.send("5");
  expect((await w.demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-cache-keeper").enabled).toBe(true);
  // 0 is the tenth.
  w.send("0");
  expect((await w.demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-handoff").enabled).toBe(false);
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

/* ---- what the mods report to Conch's chrome (pty://mods, ui/src/claudeModsModel.js) ---- */

const modReports = (events, term = "t1") => events.filter((e) => e.event === `pty://mods/${term}`).map((e) => e.payload);
const lastReport = (events, term = "t1") => modReports(events, term).at(-1);
const reportOf = (payload, id) => payload?.mods.find((r) => r.id === id);

test("claude mods: the mods that are on report at rest to Conch's chrome; off ones say nothing", async () => {
  const w = world({ allOn: false });
  w.send("claude mods\r");
  await w.until(() => modReports(w.events).length > 0, "a report");
  const r = lastReport(w.events);
  // kit guard has no card, so it reports nothing.
  const on = MODS.filter((m) => m.defaultEnabled && m.id !== "conch-kit-guard").map((m) => m.id);
  expect(r.mods.map((m) => m.id)).toEqual(on);
  expect(typeof r.gen).toBe("number");
  expect(typeof r.now).toBe("number");
  expect(reportOf(r, "conch-status-bridge")?.state ?? "idle").toBe("idle");
  // A plain command reports nothing.
  const n = modReports(w.events).length;
  w.send("ls\r");
  await w.until(() => prompts(w.text.t1) === 2, "two prompts");
  expect(modReports(w.events).length).toBe(n);
});

test("a switch in Settings takes a mod's report away at once, and brings it back at rest", async () => {
  const w = world();
  w.send("claude mods\r");
  await w.until(() => modReports(w.events).length > 0, "a report");
  const all = lastReport(w.events).mods.length;
  expect(reportOf(lastReport(w.events), "conch-touch-map")).toBeTruthy();
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: false });
  expect(reportOf(lastReport(w.events), "conch-touch-map")).toBeUndefined();
  expect(lastReport(w.events).mods).toHaveLength(all - 1);
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: true });
  expect(reportOf(lastReport(w.events), "conch-touch-map")).toMatchObject({ files: [] });
});

test("claude mods live reports each mod's state as the session goes, and a card's button reaches the mod", async () => {
  const w = await live();
  const r = lastReport(w.events);
  // Every mod with something for the chrome (a mod added later may have no
  // report yet, and isn't counted here).
  expect(r.mods.map((m) => m.id)).toEqual(expect.arrayContaining([
    "conch-status-bridge", "conch-pane-mentions", "conch-process-dock", "conch-collision-guard", "conch-cache-keeper",
    "conch-touch-map", "conch-secret-shield", "conch-detach", "conch-kit-desk", "conch-subagents", "conch-quiet",
  ]));
  const bridge = reportOf(r, "conch-status-bridge");
  expect(bridge.state).toBe("done");
  expect(bridge.turns).toBeGreaterThanOrEqual(2);
  // Somewhere along the way it was working, and collision guard paused an edit.
  expect(modReports(w.events).some((p) => reportOf(p, "conch-status-bridge")?.state === "working")).toBe(true);
  expect(modReports(w.events).some((p) => reportOf(p, "conch-collision-guard")?.pending?.path?.endsWith("minimap.js"))).toBe(true);
  expect(reportOf(r, "conch-kit-guard")).toBeUndefined();
  expect(reportOf(r, "conch-quiet").line).toContain("~/code/conch main");
  expect(reportOf(r, "conch-secret-shield").blocked).toBe(1);
  expect(reportOf(r, "conch-touch-map").files.map((f) => f.path)).toContain("ui/src/minimap.js");
  expect(reportOf(r, "conch-detach").agent.id).toBe("ag-7f3");
  expect(reportOf(r, "conch-cache-keeper").cache.coldAt).toBeGreaterThan(0);
  const dev = reportOf(r, "conch-process-dock").procs[0];
  expect(dev).toMatchObject({ id: "dev", status: "ready", port: 5173 });
  // Stop, then start, from the card.
  expect(await w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-process-dock", action: "stop", target: "dev" })).toBe(true);
  expect(reportOf(lastReport(w.events), "conch-process-dock").procs[0].status).toBe("stopped");
  await w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-process-dock", action: "start", target: "dev" });
  await w.until(() => reportOf(lastReport(w.events), "conch-process-dock").procs[0].status === "ready", "dev running again");
  const act = (mod, action, target = null) => w.demo.invoke("claude_mod_action", { termId: "t1", mod, action, target });
  const now = (id) => reportOf(lastReport(w.events), id);
  // Its log opens and closes; a stopped one can be dismissed.
  await act("conch-process-dock", "log", "dev");
  expect(now("conch-process-dock").log).toMatchObject({ id: "dev" });
  await act("conch-process-dock", "log", "dev");
  expect(now("conch-process-dock").log).toBeNull();
  // A subagent looked elsewhere meanwhile: its transcript, a message that
  // starts it again, Stop, and Clear.
  const sub = now("conch-subagents").agents[0];
  expect(sub).toMatchObject({ status: "completed", description: "Look for other unclamped rows", calls: 3 });
  await act("conch-subagents", "transcript", sub.id);
  expect(now("conch-subagents").transcript.rows[0].who).toBe("you");
  await act("conch-subagents", "say", `${sub.id} check the gutter too`);
  expect(now("conch-subagents").transcript.rows.map((x) => x.text)).toContain("check the gutter too");
  await w.until(() => now("conch-subagents").agents[0].status === "completed", "its second answer");
  await act("conch-subagents", "clear");
  expect(now("conch-subagents")).toMatchObject({ agents: [], transcript: null });
  // Ship: the commit is there to land, and landing it leaves a push.
  expect(now("conch-kit-desk").actions).toEqual(["merge", "release"]);
  await w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-kit-desk", action: "merge", target: null });
  await w.until(() => reportOf(lastReport(w.events), "conch-kit-desk").jobs[0]?.state === "ok", "the landing");
  expect(now("conch-kit-desk")).toMatchObject({ actions: ["push", "release"], isUnlanded: false, unpushed: 1 });
  await w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-handoff", action: "now", target: null });
  await w.until(() => reportOf(lastReport(w.events), "conch-handoff").count === 1, "the handoff");
  // An off mod takes no button.
  await w.demo.invoke("claude_mods_set", { name: "conch-process-dock", enabled: false });
  await expect(w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-process-dock", action: "stop", target: "dev" })).rejects.toBeDefined();
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

test("a shell on a server goes by that server's switches", async () => {
  const w = world({ allOn: false });
  await w.demo.invoke("pty_spawn", { termId: "t2", cwd: null, cols: 100, rows: 30, conn: { host: "studio", user: "hutson" } });
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: true, conn: { host: "studio", user: "hutson" } });
  await w.demo.invoke("pty_write", { termId: "t2", data: "claude mods\r" });
  await w.until(() => modReports(w.events, "t2").length > 0, "studio's report");
  expect(reportOf(lastReport(w.events, "t2"), "conch-touch-map")).toBeTruthy();
  w.send("claude mods\r");
  await w.until(() => modReports(w.events).length > 0, "this Mac's report");
  expect(reportOf(lastReport(w.events), "conch-touch-map")).toBeUndefined();
});

test("while the cards show, the status line and the mode's key hint stay out of the terminal; the mode never does", async () => {
  const bare = await live([], { cols: 180, rows: 50 });
  expect(bare.screen).toContain("(shift+tab to cycle)");
  const quiet = await live([], { cols: 180, rows: 50, cards: ["conch-quiet"] });
  expect(quiet.screen).toContain("⏵⏵ auto mode on");
  expect(quiet.screen).not.toContain("(shift+tab to cycle)");
  expect(quiet.screen).not.toContain("~/code/conch main");
}, 30000);

test("End this session, on a session a Conch agent took over, ends it", async () => {
  const w = await live();
  expect(await w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-detach", action: "end", target: null })).toBe(true);
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);
