// The design site's Claude Code mods (design/app/mods.ts), played in the
// demo shell (design/app/demo.ts) at speed 0: each scene draws, sends the
// escape sequences Conch reads, drives the app's events where the mod would,
// and gives the shell back.
import { test, expect } from "bun:test";
import { backend } from "../../design/app/demo.ts";
import { MODS, modsMenu, parseModCommand } from "../../design/app/mods.ts";
import { readScreen } from "../src/agentSessions.js";

const dec = new TextDecoder();

/// A demo backend with one shell (t1), a UI that opens the panel a scene
/// asks for (t2), and everything it emitted.
function world() {
  const events = [];
  const text = { t1: "", t2: "" };
  let demo;
  demo = backend({
    speed: 0,
    emit: (event, payload) => {
      events.push({ event, payload });
      const m = /^pty:\/\/output\/(t\d)$/.exec(event);
      if (m) text[m[1]] += dec.decode(new Uint8Array(payload.bytes));
      if (event === "menu://action" && payload.id === "new-panel") demo.invoke("pty_spawn", { termId: "t2", cwd: null, cols: 60, rows: 24 });
    },
  });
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

test("claude mods lists all ten; help names it", async () => {
  expect(MODS).toHaveLength(10);
  const menu = modsMenu();
  for (const m of MODS) expect(menu).toContain(m.name);
  const w = world();
  w.send("help\r");
  w.send("claude mods\r");
  w.send("claude mod 11\r");
  await w.until(() => prompts(w.text.t1) === 3, "three prompts");
  expect(w.text.t1).toContain("claude mods");
  expect(w.text.t1).toContain("Multi-agent collision guard");
  expect(w.text.t1).toContain("usage: claude mod");
  expect(parseModCommand("claude mod all")).toEqual({ from: 1, auto: true });
  expect(parseModCommand("claude mod 4")).toEqual({ from: 4, auto: false });
  expect(parseModCommand("ls")).toBeNull();
});

/// Plays mod n, waits for it to hold on its last frame, checks the Sessions
/// card and the frame's width, quits, and returns what happened.
async function play(n) {
  const w = world();
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  w.send(`claude mod ${n}\r`);
  await w.until(() => w.text.t1.includes(`mod ${n}/10`), `mod ${n} to finish`);
  const sessions = await w.demo.invoke("pane_sessions", {});
  const card = sessions.find((s) => s.session === "hut_sh_mods");
  expect(card).toBeTruthy();
  const screen = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of screen.split("\n")) expect([...line].length).toBeLessThanOrEqual(100);
  // A narrower pane redraws to fit.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 64, rows: 20 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of narrow.split("\n")) expect([...line].length).toBeLessThanOrEqual(64);
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(w.text.t1).toContain("\x1b[?1049h");
  expect(w.text.t1).toContain("\x1b[?1049l");
  expect((await w.demo.invoke("pane_sessions", {})).some((s) => s.session === "hut_sh_mods")).toBe(false);
  const status = w.events.filter((e) => e.event === "pty://status/t1").map((e) => e.payload.records);
  return { ...w, screen, card, status, ide: w.events.filter((e) => e.event === "ide://tool_call").map((e) => e.payload.args.filePath) };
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
});

test("1's permission prompt reads as an ask in the Sessions view while it's up", async () => {
  // The dialog the scene draws is the one agentSessions.readScreen knows.
  const screen = [
    "╭──────╮", "│ Bash command │", "│   bun test ui/test/minimap.test.js │", "│ Do you want to proceed? │",
    "│ ❯ 1. Yes │", "│   2. Yes, and don't ask again for bun test commands │", "╰──────╯",
  ].join("\n");
  expect(readScreen(screen).ask?.tool).toBe("Bash");
});

test("2 @pane mentions: a tests panel opens beside, the mention attaches it, the panel goes green", async () => {
  const r = await play(2);
  expect(r.events.some((e) => e.event === "menu://action" && e.payload.id === "new-panel")).toBe(true);
  expect(r.text.t2).toContain("1 fail");
  expect(r.text.t2).toContain("12 pass");
  expect(r.text.t1).toContain("@pane:tests");
  expect(r.text.t1).toContain("⧉ pane:tests");
  expect(r.ide.some((p) => p.endsWith("/ui/src/minimap.js"))).toBe(true);
});

test("3 sibling-pane runner: `bun run dev &` becomes conch split, the panel runs it, conch_wait matches", async () => {
  const r = await play(3);
  expect(r.text.t1).toContain("bun run dev &");
  expect(r.text.t1).toContain("conch split -- bun run dev");
  expect(r.text.t1).toContain("conch_wait");
  expect(r.text.t2).toContain("ready on :5173");
});

test("4 collision guard: the edit is paused with Allow / Deny / Show diff, then denied", async () => {
  const r = await play(4);
  expect(r.text.t1).toContain("edited this 6m ago");
  expect(r.text.t1).toContain("Show diff");
  expect(r.text.t1).toContain("Denied by conch-collision");
  expect(r.text.t1).toMatch(/\x1b\]7501;state=blocked:[^\x07]*:kind=question/);
});

test("5 cache keeper: the band counts down and the tab's progress is the context's fill", async () => {
  const r = await play(5);
  expect(r.text.t1).toContain("142k/200k");
  expect(r.text.t1).toContain("cache warm");
  expect(r.text.t1).toContain("\x1b]9;4;1;71\x07");
  expect(r.text.t1).toContain("\x1b]9;4;1;76\x07");
  expect(r.text.t1).toContain("re-warmed before expiry");
  expect(r.text.t1).toContain("3:42");
});

test("6 touch map: a column of touched files, revealed in Files, with ⌘⇧Y Review", async () => {
  const r = await play(6);
  expect(r.screen).toContain("Touched · 3");
  expect(r.screen).toContain("⌘⇧Y Review 3");
  expect(r.ide.some((p) => p.endsWith("/ui/test/minimapRows.test.js"))).toBe(true);
});

test("7 secret shield: the echo is denied and a value in output is redacted", async () => {
  const r = await play(7);
  expect(r.text.t1).toContain("TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  expect(r.text.t1).toContain("Denied by secret-shield");
  expect(r.text.t1).toContain("••••redacted");
  expect(r.screen).toContain("1 blocked · 1 redacted");
});

test("8 host theme: the band and accent move from m5max (orange) to nas (red), and the pane is tinted", async () => {
  const r = await play(8);
  expect(r.text.t1).toContain("\x1b]12;#ff875f\x07");
  expect(r.text.t1).toContain("\x1b]12;#ff5f5f\x07");
  expect(r.text.t1).toContain("\x1b]11;#22141a\x07");
  expect(r.text.t1).toContain("\x1b]0;✳ nas · stacks\x07");
  expect(r.screen).toContain("homelab@nas.lan");
  // Gone with the scene.
  expect(r.text.t1.slice(r.text.t1.lastIndexOf("\x1b]11;"))).toContain("\x1b]111\x07");
});

test("9 /detach: the session becomes a detached agent in the agents list", async () => {
  const r = await play(9);
  expect(r.text.t1).toContain("conch://pane/ag-7f3?line=1");
  expect(r.text.t1).toContain("\x1b]0;✳ detached → ag-7f3\x07");
  expect(r.text.t1).toContain("\x1b]9;Moved to Conch agent ag-7f3");
  const agents = await r.demo.invoke("agents_list", {});
  expect(agents.map((a) => a.id)).toContain("ag-7f3");
});

test("10 kit-in-a-mod: a SessionStart banner of names, and git commit denied for jj", async () => {
  const r = await play(10);
  expect(r.text.t1).toContain("SessionStart · kit");
  expect(r.text.t1).toContain("ghcr · spaces");
  expect(r.text.t1).toContain("Denied by kit guard");
  expect(r.text.t1).toContain('jj commit -m "fix(minimap): await the first frame"');
});

test("claude mod all plays the ten back to back and gives the shell back", async () => {
  const w = world();
  w.send("claude mod all\r");
  // The last one holds until a key.
  await w.until(() => w.text.t1.includes("mod 10/10"), "the last mod");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  for (let n = 1; n <= 10; n++) expect(w.text.t1).toContain(`mod ${n}/10`);
}, 30000);

test("^C stops a scene mid-play", async () => {
  const w = world();
  w.send("claude mod 5\r");
  await w.until(() => w.text.t1.includes("142k"), "the band");
  w.send("\x03");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(w.text.t1).not.toContain("mod 5/10");
});
