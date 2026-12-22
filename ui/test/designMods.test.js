// The design site's Claude Code mods (design/app/mods.ts), played in the
// demo shell (design/app/demo.ts) at speed 0: each scene stays inside Claude
// Code's TUI in the one pane and draws only what Claude Code's mod API can
// (a pane in the engine's chrome, seated by the terminal's width: docked
// beside the transcript from 110 columns when the person opened it, from 144
// when the mod did, else a box above the prompt or not placed; rows above
// the prompt; toasts; no ⌘ keys), sends the escape sequences Conch reads,
// and gives the shell back. No scene opens a second Conch pane or panel.
// Settings › Claude mods' commands (claude_mods_list / claude_mods_set) are
// answered in memory, and the shell's list and `claude mod <n>` follow them.
import { test, expect } from "bun:test";
import { backend } from "../../design/app/demo.ts";
import { DOCK_ASKED, DOCK_UNASKED, MODS, modsMenu, parseModCommand, plain as plainOf, seat, SNAPSHOT } from "../../design/app/mods.ts";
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
  "conch-handoff", "conch-kit-desk", "conch-chat",
];
const COUNT = NAMES.length;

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
  w.send(`claude mod ${COUNT + 1}\r`);
  await w.until(() => prompts(w.text.t1) === 3, "three prompts");
  expect(w.text.t1).toContain("claude mods");
  expect(w.text.t1).toContain("Collision guard");
  expect(w.text.t1).toContain(`usage: claude mod <1-${COUNT}>`);
  expect(w.text.t1).not.toContain("\x1b]11;");
  expect(parseModCommand("claude mod all")).toEqual({ from: 1, auto: true });
  expect(parseModCommand("claude mod 4")).toEqual({ from: 4, auto: false });
  expect(parseModCommand("claude mod 10")).toEqual({ from: 10, auto: false });
  expect(parseModCommand(`claude mod ${COUNT + 1}`)).toBe("usage");
  expect(parseModCommand("ls")).toBeNull();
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
  await w.until(() => w.text.t1.includes(`mod 6/${COUNT}`), "mod 6 to play");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 4, "the shell back");
});

/// The pane docked beside the transcript, in the engine's chrome: a single
/// rule down its left side, from the top to the prompt, whose top row ends in
/// ✕ (the tabs before it when more than one is open). Its column, its top
/// row and its body, or null.
function dockOf(screen) {
  const lines = screen.split("\n").map((l) => [...l]);
  const top = lines.findIndex((l) => l.at(-1) === "✕" && l.lastIndexOf("│") > 40);
  if (top < 0) return null;
  const col = lines[top].lastIndexOf("│");
  const rows = [];
  for (let i = top; i < lines.length && lines[i][col] === "│"; i++) rows.push(lines[i].slice(col + 1).join(""));
  return { col, top: rows[0].replace(/\s*✕$/, "").trim(), body: rows.slice(1) };
}
/// A pane seated inline: the engine's box above the prompt, ✕ in its top
/// edge. Its rows' text, or null.
function inlineOf(screen) {
  const lines = screen.split("\n");
  const top = lines.findIndex((l) => /^╭─+ ✕ ─╮$/.test(l));
  if (top < 0) return null;
  const end = lines.findIndex((l, i) => i > top && /^╰─+╯$/.test(l));
  return lines.slice(top + 1, end).map((l) => l.replace(/^│ /, "").replace(/ *│$/, ""));
}
/// Claude Code's prompt as it draws it: a full-width rule, the `> ` input
/// line, a rule (no sides, no rounded corners).
const PROMPT = /^─+\n>( .*)?\n─+$/m;
/// The mods' rows above the prompt: above the last rule / `> ` / rule triple
/// (and the blank row before it), up to the transcript's last blank row; in
/// the transcript's column when a pane is docked beside it, the engine's
/// [-] off the first.
function abovePrompt(screen) {
  const d = dockOf(screen);
  const lines = screen.split("\n").map((l) => (d ? [...l].slice(0, d.col).join("").trimEnd() : l));
  const rule = (l) => /^─+$/.test(l ?? "");
  let i = lines.length - 1;
  while (i >= 0 && !(rule(lines[i]) && /^>( |$)/.test(lines[i + 1] ?? "") && rule(lines[i + 2]))) i--;
  expect(i).toBeGreaterThanOrEqual(0);
  const rows = [];
  for (let j = i - 1 - (lines[i - 1]?.trim() ? 0 : 1); j >= 0 && lines[j].trim(); j--) rows.unshift(lines[j]);
  if (rows.length) rows[0] = rows[0].replace(/\s+\[-\]$/, "");
  return rows;
}
/// The status line entries under the prompt, as `plugin: text`.
const entriesOf = (screen) => screen.split("\n").flatMap((l) => (/^ {2}⚠ (\S+: .*)$/.exec(l) ?? []).slice(1));

/// Which mods' panes the person opened by the end of their scene (a prompt,
/// a command, a press), so they're placed at any width; the rest were opened
/// by the mod unasked.
const ASKED = new Set([2, 5, 6, 7, 8]);

/// Plays mod n at `cols` × `rows`, waits for it to hold on its last frame,
/// checks the Sessions card, the frame's size and where the pane is seated
/// at that width and then at the others (180, 144, 143, 110, 109, 100 and
/// 64 columns), quits, and returns what happened: the screens wide (180)
/// and at 100 columns, and what's above the prompt in each.
async function play(n, { cols = 180, rows = 50, pane = true } = {}) {
  const w = world({ cols, rows });
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  w.send(`claude mod ${n}\r`);
  await w.until(() => w.text.t1.includes(`mod ${n}/${COUNT}`), `mod ${n} to finish`);
  const sessions = await w.demo.invoke("pane_sessions", {});
  const card = sessions.find((s) => s.session === "hut_sh_mods");
  expect(card).toBeTruthy();
  const at = async (c, r = rows) => {
    await w.demo.invoke("pty_resize", { termId: "t1", cols: c, rows: r });
    const s = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
    const lines = s.split("\n");
    for (const line of lines) expect([...line].length).toBeLessThanOrEqual(c);
    expect(lines.length).toBeLessThanOrEqual(r);
    expect(s).toMatch(PROMPT);
    return s;
  };
  // Where the pane sits by width: docked (the engine's left rule and ✕ row,
  // a lone pane's with no title) from 144 columns whoever opened it, from
  // 110 when the person did; under that a box above the prompt when the
  // person opened it, else nowhere.
  const asked = ASKED.has(n);
  for (const c of [180, DOCK_UNASKED, DOCK_UNASKED - 1, DOCK_ASKED, DOCK_ASKED - 1, 100, 64]) {
    const s = await at(c);
    const want = pane ? seat(asked, c) : null;
    const d = dockOf(s);
    expect([c, d ? "dock" : inlineOf(s) ? "inline" : null]).toEqual([c, want]);
    if (d) {
      expect(d.top).toBe("");
      expect(d.col).toBeGreaterThan(c / 2);
    }
    expect(s).not.toMatch(/◫|╭─ /);
  }
  const screen = await at(180, 50);
  const narrow = await at(100, 40);
  // Nothing a terminal can't receive.
  expect(w.text.t1).not.toMatch(/[⌘⌥]/);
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
  return {
    ...w, screen, narrow, card, status, all: plainOf(w.text.t1).replace(/\r/g, "").replace(/ +\n/g, "\n"),
    above: abovePrompt(screen).join("\n"), aboveNarrow: abovePrompt(narrow).join("\n"),
    dock: dockOf(screen), inline: inlineOf(narrow),
  };
}
const body = (rows) => (rows ?? []).join("\n");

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
  // The Turn timeline, opened unasked when the turn started: docked at 180,
  // not placed at 100, where the band says it.
  expect(body(r.dock.body)).toContain("◆ blocked · permission · Bash: bun test ui/test/minimap.test.js nee…");
  expect(body(r.dock.body)).toContain("⇢ 7501 blocked · permission");
  expect(body(r.dock.body)).toContain("✓ done · Fixed: the test now awaits the first frame. 12/12 pass.\n     ⇢ 7501 done");
  expect(body(r.dock.body)).toMatch(/mirrored to Conch as it happens\n0:00 ● working\n {5}⇢ 7501 working\n/);
  expect(r.dock.body.at(-1).trim()).toBe("✓ done  ·  /timeline · conch-status-bridge");
  expect(dockOf(r.narrow)).toBeNull();
  // The tinted band: the word, the detail clipped to fit, what Conch shows on the right.
  const band = /^▌✓ done · Fixed: the test now awaits .*… +Conch: tab ✳ · notified · notch · Sessions$/;
  expect(r.above).toMatch(band);
  expect(r.aboveNarrow).toMatch(band);
  expect(r.all).toMatch(/▌● working · Read: minimap\.test\.js · 0:0\d/);
  expect(r.all).toMatch(/▌● working · Grep: requestAnimationFrame · 0:0\d/);
  expect(r.all).toMatch(/▌◆ blocked · permission · Bash: bun test .* · 0:\d\d +Conch: tab marked · notch · Sessions/);
  // Its status line entry, a row of its own under the prompt.
  expect(r.all).toContain("  ⚠ conch-status-bridge: conch ○ idle");
  expect(r.all).toContain("  ⚠ conch-status-bridge: conch ◆ blocked · permission");
  expect(entriesOf(r.screen)).toEqual(["conch-status-bridge: conch ✓ done"]);
  expect(r.screen).not.toContain("? for shortcuts");
});

test("1's permission prompt reads as an ask in the Sessions view while it's up", async () => {
  // The dialog the scene draws is the one agentSessions.readScreen knows.
  const screen = [
    "╭──────╮", "│ Bash command │", "│   bun test ui/test/minimap.test.js │", "│ Do you want to proceed? │",
    "│ ❯ 1. Yes │", "│   2. Yes, and don't ask again for bun test commands │", "╰──────╯",
  ].join("\n");
  expect(readScreen(screen).ask?.tool).toBe("Bash");
});

test("2 @pane mentions: Claude Code's suggestion list with unique names, a chip before send, the preview pane opened on send", async () => {
  const r = await play(2);
  // The suggestions are Claude Code's list just above the prompt's top rule,
  // the names unique (title, then -<folder>), each `<command> · <cwd>`.
  expect(r.all).toMatch(
    /\n {4}@pane:bun {23}bun · ~\/code\/conch\n {4}@pane:draft-the-release-notes {3}claude · ~\/code\/conch\n {4}@pane:zsh-conch {17}zsh · ~\/code\/conch\n {4}@pane:zsh-stacks {16}zsh · ~\/stacks\n─+\n> fix this @pane:/,
  );
  expect(r.all).not.toMatch(/bun·conch|claude·conch|zsh·2|❯ @pane/);
  // Picked, a chip above the prompt until it's sent; sent, a green one.
  expect(r.all).toMatch(/ ⧉ pane:bun  attached on send · ⌫ removes( +\[-\])?\n\n─+\n> fix this @pane:bun/);
  expect(r.above).toBe(" ⧉ pane:bun  10 lines attached · @pane:bun attaches it again");
  // Claude reads the pane again with conch read.
  expect(r.all).toContain("Bash(conch read --pane hut_sh_tests | tail -3)");
  // The preview went from failing to green, live: the person sent the
  // prompt, so it's asked: docked at 180, a box above the prompt at 100.
  expect(r.all).toContain("Received:");
  expect(r.dock.body[0].trim()).toBe("bun · ~/code/conch [ Refresh ]");
  expect(body(r.dock.body)).toContain("12 pass");
  expect(body(r.dock.body)).toContain("conch read · live · 7 lines");
  expect(body(r.inline)).toContain("12 pass");
});

test("3 process dock: a backgrounded job becomes a managed process, its log in the pane, the chip row with Restart / Stop", async () => {
  const r = await play(3);
  expect(MODS[2].name).toBe("Process dock");
  expect(r.all).toContain("Bash(python3 -m http.server 8765 --directory design &)");
  expect(r.all).toContain('conch-process-dock: started as the managed process "http.server" (http.server is ready at http://[::]:8765/)');
  expect(r.all).toContain("--- first output ---");
  expect(r.all).not.toMatch(/took the background job|dock start\)|conch split/);
  // Starting, then ready: the chip row and the status line entry.
  expect(r.all).toMatch(/ ◌ http\.server :8765 starting…  \[ Restart \] \[ Stop \] pid 4242 · up 0:0\d/);
  expect(r.all).toContain("  ⚠ conch-process-dock: ◌ http.server starting");
  expect(entriesOf(r.screen)).toEqual(["conch-process-dock: ● http.server :8765"]);
  expect(r.above).toMatch(/^ ● http\.server :8765 ready  \[ Restart \] \[ Stop \] pid 4242 · up 0:\d\d$/);
  expect(r.aboveNarrow).toMatch(/^ ● http\.server :8765 ready  \[ Restart \] \[ Stop \] pid 4242/);
  // The pane: the command, the log, the foot with the ready match and its buttons.
  expect(r.dock.body[0].trim()).toBe("$ python3 -m http.server 8765 --directory design");
  expect(body(r.dock.body)).toContain("Serving HTTP on :: port 8765");
  expect(body(r.dock.body)).toContain("✓ ready · :8765 · matched /(ready|listening|starte…/ [ Restart ] [ Stop ]");
});

/// Their change, as collision guard's pane and band show it.
const THEIRS = ["Fix ssh reconnect backoff", "session 4b1e9c02 · Edit · 6m ago", "~/code/conch/ui/src/terminals.js · +2 −1", "+ const FIRST_RETRY_MS = 250;"];

test("4 collision guard: from 144 columns its pane (Their diff, Allow the edit / Deny) and the amber rows; the answer closes it; a Denied row", async () => {
  // The pane opens unasked and closes with the answer: none at the end.
  const r = await play(4, { pane: false });
  expect(r.all).toMatch(/ ⚠ terminals\.js edited by 'Fix ssh reconnect backoff' 6m ago +\+2 −1/);
  expect(r.all).toContain("  [ Allow ] [ Deny ] [ Show diff ] edit anyway · leave it to them · their change →");
  expect(r.all).toContain("[ Allow the edit ] [ Deny ]");
  for (const s of THEIRS) expect(r.all).toContain(s);
  expect(r.all).not.toContain("Edit it anyway?");
  expect(r.all).toContain("⎿  Error: conch-collision-guard: the person declined this edit.");
  expect(r.text.t1).toMatch(/\x1b\]7501;state=blocked:[^\x07]*:kind=question/);
  expect(r.above).toBe(" ✗ Denied — left ~/code/conch/ui/src/terminals.js to 'Fix ssh reconnect backoff'");
});

test("4 collision guard under 144 columns: Claude Code's ask dialog, whose Show diff opens the pane as the person's ask", async () => {
  const r = await play(4, { cols: 100, rows: 40, pane: false });
  expect(r.all).toMatch(/─+\n {2}Ask · Collision\n {2}│ terminals\.js was changed by 'Fix ssh reconnect backoff' 6m ago\. Edit it anyway\?\n/);
  expect(r.all).toMatch(/❯ 3\. Show diff\n {4}4\. Type something else\n {2}↑\/↓ to navigate · enter to select · esc to cancel/);
  // Show diff: the pane, asked, as a box above the prompt; the person denies there.
  expect(r.all).toMatch(/╭─+ ✕ ─╮\n│ Fix ssh reconnect backoff/);
  expect(r.all).toContain("[ Allow the edit ] [ Deny ]");
  expect(r.aboveNarrow).toBe(" ✗ Denied — left ~/code/conch/ui/src/terminals.js to 'Fix ssh reconnect backoff'");
});

test("5 cache keeper: the account's own windows and a 1h cache counting down, a toast before it goes cold, /cache-keeper's pane", async () => {
  const r = await play(5);
  expect(r.all).toMatch(/ ctx ▰{9}▱{3} 142k\/200k │ wk ▰▰▰▱▱▱ 50% │ ♨ cache warm 1:00h/);
  expect(r.all).toMatch(/♨ cache warm 59m/);
  expect(r.all).toMatch(/♨ cache warm 9:\d\d/);
  expect(r.all).toMatch(/♨ cache cooling 4:\d\d/);
  expect(r.all).not.toMatch(/re-warm|\(1h\)/);
  expect(r.all).toMatch(/Prompt cache goes cold in 4:\d\d · ~152k tokens to re-cache after/);
  expect(r.above).toMatch(/^ ctx ▰+▱+ 152k\/200k │ wk ▰▰▰▱▱▱ 50% │ ♨ cache cooling 4:\d\d$/);
  expect(r.all).toContain("Usage pane opened.");
  // Opened by the person: docked at 180, a box above the prompt at 100.
  expect(body(r.dock.body)).toContain("warm · cold in 4:");
  expect(body(r.dock.body)).toContain("5h    not reported");
  expect(body(r.inline)).toContain("wk    ▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱ 50% · resets 2026-12-24 09:00");
});

test("6 touch map: R · E · C (a Bash redirect counts as created) and /touched; the pane at the first file", async () => {
  const r = await play(6);
  expect(r.all).toContain("cat > ui/test/minimapRows.test.js");
  expect(r.above.trim()).toBe("R 3 · E 2 · C 1 · 1 by Bash · /touched Review 3");
  expect(r.all).toContain("Touch map opened: 3 read, 2 edited, 1 created.");
  expect(r.dock.body[0].trim()).toBe("4 files · R 3 · E 2 · C 1");
  expect(body(r.dock.body)).toContain("✚ ui/test/minimapRows.test.js\n  bash >");
  expect(body(r.dock.body)).toContain("✎ ui/src/minimap.js\n  +6 −6 · 2×");
  expect(body(r.dock.body)).toContain("◎ ui/src/minimapCanvas.js\n  read · 96 lines");
  expect(body(r.dock.body)).toContain("◎ read  ✎ edited  ✚ new\n3 to review · Conch: Review");
  expect(body(r.inline)).toContain("✎ ui/test/minimap.test.js");
});

test("7 secret shield: the echo is denied with two red rows, a credential in output is masked with a toast, the count on the status line, /secret-shield's log", async () => {
  const r = await play(7);
  expect(r.text.t1).toContain("TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  expect(r.all).toContain("⎿  Not run · permission denied");
  expect(r.all).toContain("│ Reason: conch-secret-shield blocked this command, which would print a secret into the transcript: `echo $TOKEN` prints a credential.");
  expect(r.text.t1).toContain("\x1b[48;5;52m");
  expect(r.all).toContain(" ✗ secret-shield blocked `echo $TOKEN` prints a credential");
  expect(r.all).toContain('   ↳ pass it inline: cmd --token "$(kit secret get NAME)" · kit secret run NAME=VAR -- cmd');
  expect(r.all).toContain("[redacted:github-token]");
  expect(r.all).toContain("secret shield: masked 1 secret in Bash output");
  expect(r.all).toContain("  ⚠ conch-secret-shield: ◈ shield · 1 blocked · 0 masked");
  expect(entriesOf(r.screen)).toEqual(["conch-secret-shield: ◈ shield · 1 blocked · 1 masked"]);
  expect(r.all).toContain("Shield log opened: 1 denied, 1 masked.");
  // A prompt clears the red rows.
  expect(r.above).toBe("");
  expect(body(r.dock.body)).toContain("⛔ 0m Bash `echo $TOKEN` prints a credential");
  expect(body(r.inline)).toContain("▒ 0m Bash 1 masked (github-token)");
});

test("8 /detach: its answer, a toast, the status line entry and [ Open ] [ Following ]; the follow pane on /detach, at any width", async () => {
  const r = await play(8);
  expect(r.all).toContain("Hand this conversation to a detached Conch agent that keeps working after you quit");
  expect(r.all).toContain('Detached to Conch agent ag-7f3 ("bisect the minimap flake over the last 40 nightly runs").');
  expect(r.all).toContain("Open shows it in a Conch pane, Follow here; Conch lists it under Sessions.");
  expect(r.text.t1).not.toMatch(/conch:\/\/pane|detached → /);
  expect(r.all).toContain("Moved to Conch agent ag-7f3: it keeps working after you quit");
  expect(r.above).toBe(" ⇱ ag-7f3 [ Open ] [ Following ] following ag-7f3 in the pane [ ✕ ]");
  expect(entriesOf(r.screen)).toEqual(["conch-detach: ⇱ detached · ag-7f3"]);
  expect(r.dock.body[0].trim()).toBe("● working · 4 tool calls");
  expect(body(r.dock.body)).toContain("→ Bash: bun scripts/nightly.js --run 1170 --repeat 20\n1170: 2/20 flaky. Down to 1168–1170.\n~/.conch/agents/ag-7f3/out.ndjson");
  expect(body(r.inline)).toContain("1170: 2/20 flaky");
  const agents = await r.demo.invoke("agents_list", {});
  expect(agents.map((a) => a.id)).toContain("ag-7f3");
});

test("9 kit guard: a session banner that folds, git commit denied with [ ⇥ Use ] [ Copy jj command ] [ Dismiss ], its pane on the deny", async () => {
  const r = await play(9);
  expect(r.all).toMatch(/ ⛭ kit · guard on +folds to a line in a moment/);
  expect(r.all).toContain("   machines  m5max · nas · studio · box · pi");
  expect(r.all).toContain("   secrets   ghcr · spaces · anthropic-ci · asc-key · tailscale (names only)");
  expect(r.all).toContain("   repo      jj · @ kxryzmor · agent-aa50@ · trunk main");
  expect(r.all).toContain("│ Reason: conch is a jj repo: git only reads here (status, diff, log, show, blame, fetch). Instead of `git commit`:");
  // The command clipped to leave the buttons whole beside the docked pane.
  expect(r.all).toMatch(/ {2}↳ in a jj repo: jj commit -m "fix\(minimap\): [^\n]*… \[ ⇥ Use \] \[ Copy jj command \] \[ Dismiss \]/);
  // Use: into the prompt as a shell line, sent by the person.
  expect(r.all).toContain('> !jj commit -m "fix(minimap): await the first frame"');
  expect(r.all).toContain('! jj commit -m "fix(minimap): await the first frame"');
  expect(r.dock.body[0].trim()).toBe("Rules");
  expect(body(r.dock.body)).toContain(" ✗ git commit → describe your change with `jj describe -m MSG`");
  expect(body(r.dock.body)).toContain(' ✓ read-only git (status, diff, log, show, blame, fetch)\nRecent decisions\n ✗ 0m  git commit -am "fix(minimap): await the first frame"');
  expect(body(r.dock.body)).toContain("the rules and decisions are kit's: kit hook guard");
  expect(r.above).toBe(" ⛭ kit · 5 machines · 5 secrets · jj @ kxryzmor · guard on");
  expect(r.aboveNarrow).toBe(" ⛭ kit · 5 machines · 5 secrets · jj @ kxryzmor · guard on");
  expect(entriesOf(r.screen)).toEqual(["conch-kit-guard: ⛭ kit guard on"]);
});

test("10 auto handoff: the turn ends without a new subagent, a handoff is written, and a fresh chat in the same pane goes on by itself", async () => {
  const r = await play(10, { pane: false });
  expect(r.all).toContain("⇄ handoff a fresh chat takes over when this turn ends · 304k of 1000k");
  expect(r.all).toContain("so no new subagent starts now");
  expect(r.all).toContain("⇄ handoff writing the handoff · 312k of 1000k · 1 new subagent held · /handoff off");
  expect(r.all).toContain("⇄ handoff starting the fresh chat");
  // Nobody is asked, and the old chat is gone from the screen.
  expect(r.all).not.toContain("Do you want");
  expect(r.screen).toContain("conch-handoff: cleared the conversation");
  expect(r.screen).toContain("~/.conch/mods/handoff/");
  expect(r.screen).not.toContain("minimap.test.js");
  expect(r.screen).toContain('Agent "Port scroll.test.js" finished');
  expect(r.above).toBe("");
  expect(entriesOf(r.screen)).toEqual(["conch-handoff: ⇄ handoff 34k of 300k · 1 so far"]);
});

test("11 kit desk: a new pin goes into the prompt, its landing shows as it goes, and a long reply is folded in place", async () => {
  const r = await play(11, { pane: false });
  expect(r.all).toContain("New pin on /app/: the caret should be the accent color");
  expect(r.all).toMatch(/ ◉ pin on \/app\/: the caret should be the accent color +\[ Work on this \] \[ Dismiss \]/);
  expect(r.all).toContain("> Work on this kit trace pin");
  expect(r.all).toContain(" ⚙ landing agent-a51f · rebasing onto main · ");
  expect(r.above).toMatch(/^ ⚙ landing agent-a51f · ok: landed on main @ 7d2f61b0 · \d+s$/);
  expect(r.screen).toContain("[ Show all ] 58 lines · ~/code/conch/.responses/");
  expect(r.screen).not.toContain("your reply was");
});

test("seat(): docked from 110 columns when the person opened it, from 144 when the mod did; under that inline or not placed", () => {
  expect([DOCK_ASKED, DOCK_UNASKED]).toEqual([110, 144]);
  expect(seat(true, 109)).toBe("inline");
  expect(seat(true, 110)).toBe("dock");
  expect(seat(false, 110)).toBeNull();
  expect(seat(false, 143)).toBeNull();
  expect(seat(false, 144)).toBe("dock");
});

test("no ⌘ or ⌥ key in the mods list or any mod's line", () => {
  expect(modsMenu()).not.toMatch(/[⌘⌥]/);
  expect(MODS.map((m) => m.line).join("\n")).not.toMatch(/[⌘⌥]/);
});

test("claude mod all plays them back to back and gives the shell back", async () => {
  const w = world();
  w.send("claude mod all\r");
  // The last one holds until a key.
  await w.until(() => w.text.t1.includes(`mod ${COUNT}/${COUNT}`), "the last mod");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  for (let n = 1; n <= COUNT; n++) expect(w.text.t1).toContain(`mod ${n}/${COUNT}`);
  expect(w.text.t1).not.toContain("Skipping");
}, 30000);

test("claude mod all passes over the off ones and says which", async () => {
  const w = world({ allOn: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-cache-keeper", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  w.send("claude mod all\r");
  // kit guard and the ones off by default are off, so detach is the last that plays.
  await w.until(() => w.text.t1.includes(`mod 8/${COUNT}`), "the last mod that's on");
  w.send("q");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(plainOf(w.text.t1)).toContain("Skipping what's off: Cache keeper, kit guard, Auto handoff, kit desk, Chat view (Settings → Claude mods)");
  for (const n of [1, 2, 3, 4, 6, 7, 8]) expect(w.text.t1).toContain(`mod ${n}/${COUNT}`);
  for (const n of [5, 9, 10, 11, 12]) expect(w.text.t1).not.toContain(`mod ${n}/${COUNT}`);
}, 30000);

test("^C stops a scene mid-play", async () => {
  const w = world();
  w.send("claude mod 5\r");
  await w.until(() => plainOf(w.text.t1).includes("142k/200k │ wk"), "the band");
  w.send("\x03");
  await w.until(() => prompts(w.text.t1) === 1, "the shell back");
  expect(w.text.t1).not.toContain(`mod 5/${COUNT}`);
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

test("claude mods live: every mod that's on in one session — placed panes share the dock as tabs, their rows stack above the prompt", async () => {
  const w = await live([], { cols: 180, rows: 50 });
  const lines = w.screen.split("\n");
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(180);
  expect(lines.length).toBeLessThanOrEqual(50);
  // From 144 columns every open pane is placed: one dock, the engine's tab
  // row listing them (the newest shown, the oldest counted when they don't
  // fit), ✕ at its end.
  const d = dockOf(w.screen);
  expect(d).toBeTruthy();
  expect(d.top).toMatch(/^\+\d ‹ .*dev · bun run dev {3}kit guard {3}ag-7f3 · following$/);
  expect(body(d.body)).toContain("Pushed conch:dev.");
  expect(w.screen).not.toMatch(/◫|╭─ /);
  // The prompt is Claude Code's: rules above and below the `> ` line.
  expect(w.screen).toMatch(PROMPT);
  expect(w.screen).not.toMatch(/^╭─+╮$/m);
  // Every mod draws its band, its pane placed or not, stacked in
  // plugin-name order.
  const above = abovePrompt(w.screen).join("\n");
  const order = [/♨ cache cooling 4:\d\d/, /✓ ag-7f3 \[ Open \] \[ Following \] done \[ ✕ \]/, /⛭ kit · 5 machines · 15 secrets · jj @ kxryzmor · guard on/,
    /● dev :5173 ready {2}\[ Restart \] \[ Stop \]/, /▌✓ done · Committed as kxryzmor/, /R 1 · E 1 · C 0 · \/touched Review 1/];
  const at = order.map((re) => above.search(re));
  expect(at.every((i) => i >= 0)).toBe(true);
  expect([...at].sort((a, b) => a - b)).toEqual(at);
  // The status line entries, a row each under this Mac's status line.
  expect(w.screen).toMatch(/\n {2}.*~\/code\/conch main.*\n {2}⚠ conch-status-bridge/);
  expect(entriesOf(w.screen)).toEqual([
    "conch-status-bridge: conch ✓ done", "conch-process-dock: ● dev :5173", "conch-secret-shield: ◈ shield · 1 blocked · 0 masked",
    "conch-detach: ⇱ detached · ag-7f3", "conch-kit-guard: ⛭ kit guard on",
    expect.stringMatching(/^conch-handoff: ⇄ handoff \d+k of 120k$/),
  ]);
  // At 120 the panes the mods opened unasked aren't placed: only the ones
  // the person opened (the @pane preview, the follow pane) dock, as tabs.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 120, rows: 40 });
  const mid = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  expect(dockOf(mid)?.top).toBe("pane:bun · attached   ag-7f3 · following");
  expect(body(dockOf(mid)?.body)).toContain("Pushed conch:dev.");
  const back = abovePrompt(mid).join("\n");
  for (const s of ["dev :5173", "ctx", "R 1 · E 1", "⛭ kit", "ag-7f3"]) expect(back).toContain(s);
  // At 80 they're a box above the prompt, its tab row listing them.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 80, rows: 40 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of narrow.split("\n")) expect([...line].length).toBeLessThanOrEqual(80);
  expect(narrow).toMatch(PROMPT);
  expect(dockOf(narrow)).toBeNull();
  expect(inlineOf(narrow)[0].trim()).toBe("pane:bun · attached   ag-7f3 · following");
  expect(body(inlineOf(narrow))).toContain("Pushed conch:dev.");
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 180, rows: 50 });
  // This Mac's look: its status line, its mode, the legend.
  expect(w.screen).toContain("~/code/conch main");
  expect(w.screen).toContain("⏵⏵ auto mode on");
  expect(w.screen).toMatch(/1●bridge .* 9●kit 10●handoff 11●desk 12●chat/);
  // Each mod acted.
  const all = w.all();
  for (const s of ["@pane:bun", "⧉ pane:bun  5 lines attached", "[ Allow the edit ] [ Deny ]", "Allowed — edited ~/code/conch/ui/src/minimap.js",
    "▌◆ blocked · question · collision · minimap.js", 'conch-process-dock: started as the managed process "dev"',
    "Reason: conch is a jj repo:", "[ ⇥ Use ] [ Copy jj command ] [ Dismiss ]", " ✗ secret-shield blocked `cat ~/.docker/config.json` prints a file of credentials",
    "Detached to Conch agent ag-7f3", "Conch agent ag-7f3 finished", "Prompt cache goes cold in"])
    expect(all).toContain(s);
  expect(all).not.toMatch(/bun·conch|aHV0c29u/);
  expect(all).not.toMatch(/※ [^※]* off —/);
  expect(all).not.toMatch(/[⌘⌥]|re-warm/);
  // The theme's colours, as 24-bit (Conch — Subliminal's claude blue).
  expect(w.text()).toContain("38;2;102;153;204");
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

test("claude mods live with every mod off is plain Claude Code, a ※ line where each would have acted", async () => {
  const w = await live(NAMES);
  const all = w.all();
  for (const s of ["Collision", "conch-process-dock: started", "secret-shield blocked", "Detached to Conch agent", "⚠ conch-"]) expect(all).not.toContain(s);
  expect(all).toContain("Unknown slash command: detach");
  // settings.json's own kit hook still guards git, without the mod.
  expect(all).toContain("PreToolUse:Bash hook error: [kit hook guard]");
  expect((all.match(/※ \S+[^※]* off —/g) ?? []).length).toBeGreaterThanOrEqual(7);
  expect(dockOf(w.screen)).toBeNull();
  expect(inlineOf(w.screen)).toBeNull();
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
  const on = MODS.filter((m) => m.defaultEnabled).map((m) => m.id);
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
  expect(reportOf(lastReport(w.events), "conch-kit-guard")).toBeTruthy();
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  expect(reportOf(lastReport(w.events), "conch-kit-guard")).toBeUndefined();
  expect(lastReport(w.events).mods).toHaveLength(MODS.length - 1);
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: true });
  expect(reportOf(lastReport(w.events), "conch-kit-guard")?.state).toBe("on");
});

test("claude mods live reports each mod's state as the session goes, and a card's button reaches the mod", async () => {
  const w = await live();
  const r = lastReport(w.events);
  // Every mod with something for the chrome (a mod added later may have no
  // report yet, and isn't counted here).
  expect(r.mods.map((m) => m.id)).toEqual(expect.arrayContaining([
    "conch-status-bridge", "conch-pane-mentions", "conch-process-dock", "conch-collision-guard", "conch-cache-keeper",
    "conch-touch-map", "conch-secret-shield", "conch-detach", "conch-kit-guard",
  ]));
  const bridge = reportOf(r, "conch-status-bridge");
  expect(bridge.state).toBe("done");
  expect(bridge.turns).toBeGreaterThanOrEqual(2);
  expect(bridge.marks.length).toBeGreaterThan(0);
  // Somewhere along the way it was working, and collision guard paused an edit.
  expect(modReports(w.events).some((p) => reportOf(p, "conch-status-bridge")?.state === "working")).toBe(true);
  expect(modReports(w.events).some((p) => reportOf(p, "conch-collision-guard")?.pending?.path?.endsWith("minimap.js"))).toBe(true);
  expect(reportOf(r, "conch-kit-guard").decisions.at(-1).jj).toContain("jj commit");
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
  // The page draws the dock's card: the session's terminal leaves it out.
  const seen = async () => plainOf(await w.demo.invoke("pane_capture", { session: "hut_sh_mods" }));
  expect(await seen()).toContain("conch-process-dock:");
  await w.demo.invoke("claude_mods_shown", { termId: "t1", mods: ["conch-process-dock"] });
  expect(await seen()).not.toContain("conch-process-dock:");
  await w.demo.invoke("claude_mods_shown", { termId: "t1", mods: [] });
  expect(await seen()).toContain("conch-process-dock:");
  // An off mod takes no button.
  await w.demo.invoke("claude_mods_set", { name: "conch-process-dock", enabled: false });
  await expect(w.demo.invoke("claude_mod_action", { termId: "t1", mod: "conch-process-dock", action: "stop", target: "dev" })).rejects.toBeDefined();
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);

test("a shell on a server goes by that server's switches", async () => {
  const w = world({ allOn: false });
  await w.demo.invoke("pty_spawn", { termId: "t2", cwd: null, cols: 100, rows: 30, conn: { host: "studio", user: "hutson" } });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: false });
  await w.demo.invoke("claude_mods_set", { name: "conch-kit-guard", enabled: true, conn: { host: "studio", user: "hutson" } });
  await w.demo.invoke("pty_write", { termId: "t2", data: "claude mods\r" });
  await w.until(() => modReports(w.events, "t2").length > 0, "studio's report");
  expect(reportOf(lastReport(w.events, "t2"), "conch-kit-guard")).toBeTruthy();
  w.send("claude mods\r");
  await w.until(() => modReports(w.events).length > 0, "this Mac's report");
  expect(reportOf(lastReport(w.events), "conch-kit-guard")).toBeUndefined();
});
