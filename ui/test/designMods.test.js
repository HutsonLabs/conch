// The design site's Claude Code mods (design/app/mods.ts), played in the
// demo shell (design/app/demo.ts) at speed 0: each scene stays inside Claude
// Code's TUI in the one pane (a mod pane beside the conversation, a treatment
// above the prompt), sends the escape sequences Conch reads, and gives the
// shell back. No scene opens a second Conch pane or panel. Settings › Claude
// mods' commands (claude_mods_list / claude_mods_set) are answered in memory,
// and the shell's list and `claude mod <n>` follow them.
import { test, expect } from "bun:test";
import { backend } from "../../design/app/demo.ts";
import { MODS, modsMenu, parseModCommand, plain as plainOf, SNAPSHOT } from "../../design/app/mods.ts";
import { readScreen } from "../src/agentSessions.js";
import CATALOG from "../../claude-mods/catalog.json";

const dec = new TextDecoder();

/// A demo backend with one shell (t1) and everything it emitted.
function world({ allOn = true } = {}) {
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
  demo.invoke("pty_spawn", { termId: "t1", cwd: null, cols: 100, rows: 30 });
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
];

test("the demo's mods are claude-mods/catalog.json's: ids, titles, descriptions and defaults, in order", async () => {
  expect(MODS.map((m) => m.id)).toEqual(CATALOG.map((c) => c.name));
  expect(MODS.map((m) => m.defaultEnabled)).toEqual(CATALOG.map((c) => c.defaultEnabled));
  expect(MODS.map((m) => m.name)).toEqual(CATALOG.map((c) => c.title));
  const st = await world({ allOn: false }).demo.invoke("claude_mods_list", {});
  expect(st.mods.map(({ name, title, description, defaultEnabled }) => ({ name, title, description, defaultEnabled }))).toEqual(CATALOG);
});

test("claude mods lists the nine, by their plugin names; help names it; no host tint", async () => {
  expect(MODS.map((m) => m.id)).toEqual(NAMES);
  expect(MODS.some((m) => /tint|host/i.test(m.name + m.id))).toBe(false);
  const menu = modsMenu();
  for (const m of MODS) expect(menu).toContain(m.name);
  expect(plainOf(menu)).toContain("Manage: Settings → Claude mods");
  const w = world();
  w.send("help\r");
  w.send("claude mods\r");
  w.send("claude mod 10\r");
  await w.until(() => prompts(w.text.t1) === 3, "three prompts");
  expect(w.text.t1).toContain("claude mods");
  expect(w.text.t1).toContain("Collision guard");
  expect(w.text.t1).toContain("usage: claude mod <1-9>");
  expect(w.text.t1).not.toContain("\x1b]11;");
  expect(parseModCommand("claude mod all")).toEqual({ from: 1, auto: true });
  expect(parseModCommand("claude mod 4")).toEqual({ from: 4, auto: false });
  expect(parseModCommand("claude mod 10")).toBe("usage");
  expect(parseModCommand("ls")).toBeNull();
});

test("claude_mods_list / claude_mods_set: the nine with their defaults, toggled in memory", async () => {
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

test("an off mod is dimmed in the list, and claude mod <n> says how to turn it on instead of playing", async () => {
  const w = world({ allOn: false });
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  w.send("claude mods\r");
  w.send("claude mod 6\r");
  w.send("claude mod 9\r");
  await w.until(() => prompts(w.text.t1) === 3, "three prompts");
  const t = plainOf(w.text.t1);
  expect(t).toMatch(/ 6 {2}Touch map +off /);
  expect(t).toMatch(/ 9 {2}kit guard +off /);
  expect(t).not.toMatch(/ 1 {2}Status bridge +off/);
  expect(w.text.t1).toContain("\x1b[2m 6\x1b[0m");
  expect(t).toContain("Touch map (mod 6, conch-touch-map) is off. Turn it on in Settings → Claude mods");
  expect(t).toContain("kit guard (mod 9, conch-kit-guard) is off.");
  expect(w.text.t1).not.toContain("\x1b[?1049h");
  // On again in Settings: it plays.
  await w.demo.invoke("claude_mods_set", { name: "conch-touch-map", enabled: true });
  w.send("claude mod 6\r");
  await w.until(() => w.text.t1.includes("mod 6/9"), "mod 6 to play");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 4, "the shell back");
});

/// The mod pane's frame in a screen: its title bar (`╭─ ◫ title … ✕ ─╮`),
/// beside the conversation or across the width, and its bottom border.
const paneTitle = (screen) => /╭─ ◫ ([^─]+?) +─*( ✕ )?─╮/.exec(screen)?.[1] ?? null;
/// Claude Code's prompt as it draws it: a full-width rule, the `> ` input
/// line, a rule (no sides, no rounded corners).
const PROMPT = /^─+\n>( .*)?\n─+$/m;
/// The rows above the prompt: above the last rule / `> ` / rule triple.
function abovePrompt(screen) {
  const lines = screen.split("\n");
  const rule = (l) => /^─+$/.test(l ?? "");
  let i = lines.length - 1;
  while (i >= 0 && !(rule(lines[i]) && /^>( |$)/.test(lines[i + 1] ?? "") && rule(lines[i + 2]))) i--;
  expect(i).toBeGreaterThanOrEqual(0);
  const rows = [];
  for (let j = i - 1; j >= 0 && lines[j].trim(); j--) rows.unshift(lines[j]);
  return rows;
}

/// Plays mod n, waits for it to hold on its last frame, checks the Sessions
/// card, the pane, what's above the prompt and the frame's width (100 cols,
/// then 64), quits, and returns what happened.
async function play(n) {
  const w = world();
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  w.send(`claude mod ${n}\r`);
  await w.until(() => w.text.t1.includes(`mod ${n}/9`), `mod ${n} to finish`);
  const sessions = await w.demo.invoke("pane_sessions", {});
  const card = sessions.find((s) => s.session === "hut_sh_mods");
  expect(card).toBeTruthy();
  const screen = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  const lines = screen.split("\n");
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(100);
  expect(lines.length).toBeLessThanOrEqual(30);
  // At 100 columns the mod's pane is a bordered column beside the conversation.
  expect(paneTitle(screen)).toBeTruthy();
  const side = lines.filter((l) => /│\s*$/.test(l) && [...l].length > 64);
  expect(side.length).toBeGreaterThan(5);
  const above = abovePrompt(screen);
  expect(above.length).toBeGreaterThan(0);
  // A narrower pane redraws to fit: the pane waits below the conversation as
  // a one-line strip.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 64, rows: 20 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of narrow.split("\n")) expect([...line].length).toBeLessThanOrEqual(64);
  expect(narrow.split("\n").length).toBeLessThanOrEqual(20);
  expect(narrow).toContain("▸ ◫");
  expect(narrow).toMatch(PROMPT);
  expect(narrow).not.toMatch(/^╭─+╮$/m);
  // Taller but still narrow: the pane is boxed across the width.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 64, rows: 34 });
  const stacked = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of stacked.split("\n")) expect([...line].length).toBeLessThanOrEqual(64);
  expect(/^╭─ ◫ /m.test(stacked)).toBe(true);
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 100, rows: 30 });
  // Nothing outside the one pane: no panel, no second shell, no Files reveal.
  expect(w.events.some((e) => e.event === "menu://action")).toBe(false);
  expect(w.events.some((e) => e.event === "ide://tool_call")).toBe(false);
  expect(Object.keys(w.text)).toEqual(["t1"]);
  // The tab's chrome: a title and program status, at least.
  expect(w.text.t1).toMatch(/\x1b\]0;[^\x07]+\x07/);
  expect(w.text.t1).toContain("\x1b]7501;state=");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(w.text.t1).toContain("\x1b[?1049h");
  expect(w.text.t1).toContain("\x1b[?1049l");
  expect((await w.demo.invoke("pane_sessions", {})).some((s) => s.session === "hut_sh_mods")).toBe(false);
  const status = w.events.filter((e) => e.event === "pty://status/t1").map((e) => e.payload.records);
  return { ...w, screen, narrow, card, status, above: above.join("\n"), pane: paneTitle(screen) };
}

test("1 status bridge: OSC 7501 working → blocked (permission) → done, with the tab's progress and marks", async () => {
  const r = await play(1);
  const t = r.text.t1;
  expect(t).toContain("\x1b]7501;state=working:app=claude:title=");
  expect(t).toMatch(/\x1b\]7501;state=blocked:[^\x07]*:kind=permission:msg=/);
  expect(t).toContain("\x1b]7501;state=done");
  expect(t).toContain("\x1b]9;4;3\x07");
  expect(t).toContain("\x1b]9;4;1;100\x07");
  expect(t).toContain("\x1b]9;Claude needs your permission");
  expect(t).toContain("\x1b]0;◐ Fix the flaky minimap test\x07");
  expect(r.status.map((rs) => rs[0]?.state)).toEqual(["working", "blocked", "working", "done", "done"]);
  expect(r.status[1][0].kind).toBe("permission");
  // A new prompt keeps done; the card reads as finished.
  expect(r.status.at(-1)[0].state).toBe("done");
  expect(r.card.title).toBe("✳ Fix the flaky minimap test");
  expect(readScreen(r.screen).working).toBe(false);
  expect(r.pane).toBe("Turn timeline");
  expect(r.screen).toContain("blocked · permission");
  expect(r.above).toMatch(/▌✓ done · 12\/12 pass +Conch: tab ✳/);
  expect(r.text.t1).toMatch(/▌[^\n]*working/);
});

test("1's permission prompt reads as an ask in the Sessions view while it's up", async () => {
  // The dialog the scene draws is the one agentSessions.readScreen knows.
  const screen = [
    "╭──────╮", "│ Bash command │", "│   bun test ui/test/minimap.test.js │", "│ Do you want to proceed? │",
    "│ ❯ 1. Yes │", "│   2. Yes, and don't ask again for bun test commands │", "╰──────╯",
  ].join("\n");
  expect(readScreen(screen).ask?.tool).toBe("Bash");
});

test("2 @pane mentions: no split — the mentioned pane is previewed in the mod's pane; autocomplete, then a chip, above the prompt", async () => {
  const r = await play(2);
  expect(r.text.t1).toContain("@pane:tests");
  expect(r.text.t1).toContain("@pane:nas");
  expect(r.text.t1).toContain("⧉ pane:tests");
  expect(r.text.t1).toContain("attached on send");
  // The preview went from failing to green, live.
  expect(r.text.t1).toContain("Received:");
  expect(r.pane).toBe("pane:tests · attached");
  expect(r.screen).toContain("12 pass");
  expect(r.above).toContain("⧉ pane:tests");
});

test("3 process dock: `bun run dev &` becomes a managed process, its log in the pane, ready detected, Restart / Stop above", async () => {
  const r = await play(3);
  expect(MODS[2].name).toBe("Process dock");
  expect(r.text.t1).toContain("bun run dev &");
  expect(r.text.t1).toContain("dock start dev -- bun run dev");
  expect(r.text.t1).toContain("dock_wait");
  expect(r.text.t1).toContain("dev starting…");
  expect(r.text.t1).not.toContain("conch split");
  expect(r.pane).toBe("dev · bun run dev");
  expect(r.screen).toContain("ready in 2318 ms");
  expect(r.screen).toContain("✓ ready");
  expect(r.above).toContain("● dev :5173 ready");
  expect(r.above).toContain("[ Restart ]");
  expect(r.above).toContain("[ Stop ]");
});

test("4 collision guard: their diff in the pane, an amber band with Allow / Deny / Show diff, then denied", async () => {
  const r = await play(4);
  expect(r.text.t1).toContain("was edited by");
  expect(plainOf(r.text.t1)).toContain("[ Allow ] [ Deny ] [ Show diff ]");
  expect(r.text.t1).toContain("\x1b[48;5;94m");
  expect(r.text.t1).toContain("Denied by conch-collision");
  expect(r.text.t1).toMatch(/\x1b\]7501;state=blocked:[^\x07]*:kind=question/);
  expect(r.pane).toBe("Their diff · terminals.js");
  expect(r.screen).toContain("+ const FIRST_RETRY_MS = 250;");
  expect(r.screen).toContain("opened by [ Show diff ]");
  expect(r.above).toContain("sent to 'Fix ssh reconnect backoff'");
});

test("5 cache keeper: the band counts down, the pane breaks the usage down, the tab's progress is the context's fill", async () => {
  const r = await play(5);
  expect(r.text.t1).toContain("142k/200k");
  expect(r.text.t1).toContain("cache warm");
  expect(r.text.t1).toContain("cache cooling");
  expect(r.text.t1).toContain("re-warmed");
  expect(r.text.t1).toContain("\x1b]9;4;1;71\x07");
  expect(r.text.t1).toContain("\x1b]9;4;1;76\x07");
  expect(r.text.t1).toContain("\x1b]9;Cache keeper re-warmed");
  expect(r.text.t1).toContain("3:42");
  expect(r.pane).toBe("Usage");
  expect(r.screen).toContain("messages");
  expect(r.screen).toContain("resets 2:14");
  expect(r.above).toMatch(/ctx .* 152k\/200k .* 5h .* wk .*♨ cache warm 4:\d\d/);
});

test("6 touch map: the touched files in the pane, a slim R · E · C summary above", async () => {
  const r = await play(6);
  expect(r.pane).toBe("Touched · 4");
  expect(r.screen).toContain("⌘⇧Y Review 3");
  expect(r.screen).toContain("test/minimapRows.test.js");
  expect(r.above.trim()).toBe("R 3 · E 2 · C 1 · ⌘⇧Y Review");
});

test("7 secret shield: the echo is denied with a red band, a value in output is redacted with a toast", async () => {
  const r = await play(7);
  expect(r.text.t1).toContain("TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  expect(r.text.t1).toContain("Denied by secret-shield");
  expect(r.text.t1).toContain("\x1b[48;5;52m");
  expect(r.text.t1).toContain("✗ secret-shield blocked");
  expect(r.text.t1).toContain("••••redacted");
  expect(r.text.t1).toContain("redacted 1 value");
  expect(r.pane).toBe("Shield log");
  expect(r.screen).toContain("1 blocked · 1 redacted");
  expect(r.screen).toContain("blocked echo $TOKEN");
});

test("8 /detach: the session becomes a detached agent; a toast and Open / Follow, its progress in the pane", async () => {
  const r = await play(8);
  expect(r.text.t1).toContain("conch://pane/ag-7f3?line=1");
  expect(r.text.t1).toContain("\x1b]0;✳ detached → ag-7f3\x07");
  expect(r.text.t1).toContain("\x1b]9;Moved to Conch agent ag-7f3");
  expect(plainOf(r.text.t1)).toContain("Moved to Conch agent ag-7f3");
  expect(r.pane).toBe("ag-7f3 · following");
  expect(r.screen).toContain("range 1168–1170");
  expect(r.above).toContain("[ Open ] [ Follow ]");
  const agents = await r.demo.invoke("agents_list", {});
  expect(agents.map((a) => a.id)).toContain("ag-7f3");
});

test("9 kit guard: a SessionStart banner of names that folds to a line, git commit denied, the jj suggestion", async () => {
  const r = await play(9);
  expect(r.text.t1).toContain("SessionStart · kit");
  expect(r.text.t1).toContain("ghcr · spaces");
  expect(r.text.t1).toContain("Denied by kit guard");
  expect(r.text.t1).toContain('jj commit -m "fix(minimap): await the first frame"');
  expect(r.text.t1).toContain("↳ in a jj repo:");
  expect(r.pane).toBe("kit guard");
  expect(r.screen).toContain("git commit -am");
  expect(r.above).toContain("kit · m5max · 5 machines (pi down)");
  expect(r.above).toContain("[ kit merge ]");
  expect(r.above).not.toContain("SessionStart");
});

test("claude mod all plays the nine back to back and gives the shell back", async () => {
  const w = world();
  w.send("claude mod all\r");
  // The last one holds until a key.
  await w.until(() => w.text.t1.includes("mod 9/9"), "the last mod");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  for (let n = 1; n <= 9; n++) expect(w.text.t1).toContain(`mod ${n}/9`);
  expect(w.text.t1).not.toContain("Skipping");
}, 30000);

test("claude mod all passes over the off ones and says which", async () => {
  const w = world({ allOn: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-cache-keeper", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  w.send("claude mod all\r");
  // kit guard is off, so detach is the last that plays.
  await w.until(() => w.text.t1.includes("mod 8/9"), "the last mod that's on");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(plainOf(w.text.t1)).toContain("Skipping what's off: Cache keeper, kit guard (Settings → Claude mods)");
  for (const n of [1, 2, 3, 4, 6, 7, 8]) expect(w.text.t1).toContain(`mod ${n}/9`);
  expect(w.text.t1).not.toContain("mod 5/9");
  expect(w.text.t1).not.toContain("mod 9/9");
}, 30000);

test("^C stops a scene mid-play", async () => {
  const w = world();
  w.send("claude mod 5\r");
  await w.until(() => w.text.t1.includes("142k"), "the band");
  w.send("\x03");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(w.text.t1).not.toContain("mod 5/9");
});

/// `claude mods live` in a world whose Look is the snapshot (not this machine's ~/.claude).
async function live(off = [], { cols = 120, rows = 40 } = {}) {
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
  send("claude mods live\r");
  await until(() => t.includes("done · 1–9"), "the live session to finish");
  const screen = await demo.invoke("pane_capture", { session: "hut_sh_mods" });
  return { demo, events, send, until, screen, text: () => t, all: () => plainOf(t) };
}

test("claude mods live: every mod that's on in one session — panes share the column, their rows stack above the prompt", async () => {
  const w = await live();
  const lines = w.screen.split("\n");
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(120);
  expect(lines.length).toBeLessThanOrEqual(40);
  // Several panes at once: boxed ones and one-line strips, beside the conversation.
  expect((w.screen.match(/╭─ ◫ /g) ?? []).length).toBeGreaterThan(1);
  expect(w.screen).toContain("▸ ◫ ");
  // The prompt is Claude Code's: rules above and below the `> ` line.
  expect(w.screen).toMatch(PROMPT);
  expect(w.screen).not.toMatch(/^╭─+╮$/m);
  // A mod whose pane is in the column doesn't repeat it above the prompt or
  // on the status line's right: no dock chip, cache band, R·E·C, kit line,
  // bridge band.
  const above = abovePrompt(w.screen).join("\n");
  for (const s of ["dev :5173", "ctx", "R 1 · E 1", "⛭ kit", "detached"]) expect(above).not.toContain(s);
  const status = w.screen.split("\n").find((l) => l.includes("~/code/conch main"));
  for (const s of ["● dev", "◈", "⛭ guard", "⇱ ag-7f3"]) expect(status).not.toContain(s);
  // Narrower than PANE_BESIDE, the panes go below one at a time and the rows are back.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 80, rows: 40 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of narrow.split("\n")) expect([...line].length).toBeLessThanOrEqual(80);
  expect(narrow).toMatch(PROMPT);
  const back = abovePrompt(narrow).join("\n");
  for (const s of ["dev :5173", "ctx", "R 1 · E 1", "⛭ kit", "detached"]) expect(back).toContain(s);
  expect(narrow).toContain("⛭ guard");
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 120, rows: 40 });
  // This Mac's look: its status line, its mode, the legend.
  expect(w.screen).toContain("~/code/conch main");
  expect(w.screen).toContain("⏵⏵ auto mode on");
  expect(w.screen).toMatch(/1●bridge .* 9●kit/);
  // Each mod acted.
  const all = w.all();
  for (const s of ["@pane:tests", "paused by conch-collision", "process-dock took the job", "Denied by kit guard (in-process)", "••••redacted", "moved to Conch agent ag-7f3"])
    expect(all).toContain(s);
  expect(all).not.toMatch(/※ [^※]* off —/);
  // The theme's colours, as 24-bit (Conch — Subliminal's claude blue).
  expect(w.text()).toContain("38;2;102;153;204");
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

test("claude mods live with every mod off is plain Claude Code, a ※ line where each would have acted", async () => {
  const w = await live(NAMES);
  const all = w.all();
  for (const s of ["paused by conch-collision", "process-dock took the job", "••••redacted", "moved to Conch agent"]) expect(all).not.toContain(s);
  expect(all).toContain("Unknown slash command: detach");
  // settings.json's own kit hook still guards git, without the mod.
  expect(all).toContain("PreToolUse:Bash hook error: [kit hook guard]");
  expect((all.match(/※ \S+[^※]* off —/g) ?? []).length).toBeGreaterThanOrEqual(7);
  expect(w.screen).not.toContain("◫");
  expect(w.text()).not.toContain("\x1b]7501;");
}, 30000);

test("claude mods live: 1–9 turn a mod on and off as it plays, the same switch as Settings", async () => {
  const w = await live();
  w.send("5");
  expect((await w.demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-cache-keeper").enabled).toBe(false);
  const screen = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  expect(screen).toContain("5○cache");
  expect(screen).not.toContain("Usage");
  // Narrow, where the band would be back if cache keeper were on.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 80, rows: 40 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  expect(abovePrompt(narrow).join("\n")).not.toContain("ctx");
  expect(abovePrompt(narrow).join("\n")).toContain("R 1 · E 1");
  w.send("5");
  expect((await w.demo.invoke("claude_mods_list", {})).mods.find((m) => m.name === "conch-cache-keeper").enabled).toBe(true);
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);
