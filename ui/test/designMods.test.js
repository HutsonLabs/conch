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

/// The pane docked beside the transcript, in the engine's chrome: a single
/// rule down its left side whose top row ends in ✕ (the tabs before it when
/// more than one is open). Its column, its top row and its body, or null.
function dockOf(screen) {
  const lines = screen.split("\n").map((l) => [...l]);
  const top = lines.findIndex((l) => l.at(-1) === "✕" && l.lastIndexOf("│") > 40);
  if (top < 0) return null;
  const col = lines[top].lastIndexOf("│");
  const rows = [];
  for (let i = top; i < lines.length && lines[i][col] === "│"; i++) rows.push(lines[i].slice(col + 2).join(""));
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

/// Which mods' panes the person opened by the end of their scene (a
/// command, a press), so they're placed at any width; the rest were opened
/// by the mod unasked.
const ASKED = new Set([5, 6, 7, 8]);

/// Plays mod n at `cols` × `rows`, waits for it to hold on its last frame,
/// checks the Sessions card, the frame's size and where the pane is seated
/// at that width and then at the others (180, 144, 143, 110, 109, 100 and
/// 64 columns), quits, and returns what happened: the screens wide (180)
/// and at 100 columns, and what's above the prompt in each.
async function play(n, { cols = 180, rows = 50, pane = true } = {}) {
  const w = world({ cols, rows });
  await w.until(() => w.text.t1.includes("❯"), "the first prompt");
  w.send(`claude mod ${n}\r`);
  await w.until(() => w.text.t1.includes(`mod ${n}/9`), `mod ${n} to finish`);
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
  // The Turn pane, opened unasked when the turn started: docked at 180, not
  // placed at 100, where the band says it.
  expect(body(r.dock.body)).toContain("blocked · permission");
  expect(body(r.dock.body)).toContain("⇢ 7501 done · 9;4;0 · OSC 9");
  expect(dockOf(r.narrow)).toBeNull();
  expect(r.above.trim()).toBe("✓ done · Fixed: the test now awaits the first frame. 12/12 pass.");
  expect(r.aboveNarrow.trim()).toBe("✓ done · Fixed: the test now awaits the first frame. 12/12 pass.");
  expect(r.all).toMatch(/● working · Read: ui\/test\/minimap\.test\.js · 0:0\d/);
  expect(r.all).toMatch(/◆ blocked · permission · Bash: bun test ui\/test\/minimap\.test\.js · 0:\d\d/);
  // Its status line entry, under the prompt.
  expect(r.screen.split("\n").find((l) => l.includes("? for shortcuts"))).toMatch(/✓ done$/);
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
  // The suggestions are Claude Code's list under the prompt, not a band:
  // the rows sit below the prompt's lower rule while it's typed.
  for (const n of ["@pane:bun·conch", "@pane:claude·conch", "@pane:zsh·2"]) expect(r.all).toContain(n);
  expect(r.all).toMatch(/─\n {2}❯ @pane:bun·conch +bun test --watch · ~\/code\/conch\n {4}@pane:claude·conch/);
  expect(r.all).toMatch(/\n {2}❯ @pane:zsh·2 +ssh nas · ~\/stacks/);
  expect(r.all).not.toContain("panes in this Conch workspace");
  // Picked, a chip above the prompt until it's sent.
  expect(r.all).toMatch(/⧉ pane:bun·conch +10 lines · attached on send\n─/);
  // The preview went from failing to green, live, beside the transcript at 180.
  expect(r.all).toContain("Received:");
  expect(body(r.dock.body)).toContain("12 pass");
  // At 100 it isn't placed (opened unasked); the chip row says it.
  expect(r.aboveNarrow).toContain("⧉ pane:bun·conch  previewing · 12 pass");
});

test("3 process dock: a backgrounded job becomes a managed process, its log in the pane, the chip row with Restart / Stop", async () => {
  const r = await play(3);
  expect(MODS[2].name).toBe("Process dock");
  expect(r.all).toContain("python3 -m http.server 8765 &");
  expect(r.all).toContain("process-dock: took the background job as http.server (dock start)");
  expect(r.all).toContain("dock_wait");
  expect(r.all).toContain("◌ http.server starting");
  expect(r.all).not.toContain("conch split");
  expect(body(r.dock.body)).toContain("Serving HTTP on :: port 8765");
  expect(r.above).toMatch(/^ ● http\.server :8765 ready \[ Restart \] \[ Stop \] pid 4242 · up 0:\d\d$/);
  expect(r.aboveNarrow).toMatch(/● http\.server :8765 ready \[ Restart \] \[ Stop \] pid 4242/);
});

test("4 collision guard: from 144 columns its pane with Allow the edit / Deny and a warning row; then a Denied row", async () => {
  const r = await play(4);
  expect(r.all).toContain(`⚠ terminals.js changed 6m ago by "Fix ssh reconnect backoff" [ Allow ] [ Deny ] [ Show diff ]`);
  expect(r.all).toContain("[ Allow the edit ] [ Deny ]");
  expect(r.all).not.toContain("Edit it anyway?");
  expect(r.all).toContain("conch-collision-guard: the person declined this edit");
  expect(r.text.t1).toMatch(/\x1b\]7501;state=blocked:[^\x07]*:kind=question/);
  expect(body(r.dock.body)).toContain("+ const FIRST_RETRY_MS = 250;");
  expect(r.above).toContain("✗ Denied — left ui/src/terminals.js to 'Fix ssh reconnect backoff'");
});

test("4 collision guard under 144 columns: Claude Code's own question (Allow / Deny / Show diff), no pane", async () => {
  // Played at 100 columns, where its pane can't be placed: none opens.
  const r = await play(4, { cols: 100, rows: 40, pane: false });
  expect(r.all).toContain("terminals.js was changed by another session 6m ago. Edit it anyway?");
  expect(r.all).toMatch(/❯ 3\. Show diff/);
  expect(r.all).toMatch(/❯ 2\. Deny/);
  expect(r.all).toContain("Fix ssh reconnect backoff changed ui/src/terminals.js 6m ago: FIRST_RETRY_MS 2000 → 250");
  expect(r.all).not.toContain("[ Allow the edit ]");
  expect(r.aboveNarrow).toContain("Denied — left ui/src/terminals.js");
});

test("5 cache keeper: the account's own windows and a 1h cache counting down, a toast before it goes cold, /cache-keeper's pane", async () => {
  const r = await play(5);
  expect(r.all).toMatch(/ctx ▰▰▰▰▱▱ 71% · wk 50% · cache 60m \(1h\)/);
  expect(r.all).toMatch(/cache 59m \(1h\)/);
  expect(r.all).toMatch(/cache 9:\d\d \(1h\)/);
  expect(r.all).not.toMatch(/\b5h\b|re-warm|♨/);
  expect(r.all).toMatch(/Prompt cache goes cold in 4:\d\d · ~152k tokens to re-cache after/);
  expect(r.above).toMatch(/^ ctx ▰▰▰▰▰▱ 76% · wk 50% · cache 4:\d\d \(1h\)$/);
  expect(r.all).toContain("Usage pane opened.");
  // Opened by the person: docked at 180, a box above the prompt at 100.
  expect(body(r.dock.body)).toContain("warm · cold in 4:");
  expect(body(r.inline)).toContain("wk    ▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱ 50%");
});

test("6 touch map: R · E · C (a Bash redirect counts as created) and /touched; the pane at the first file", async () => {
  const r = await play(6);
  expect(r.all).toContain("cat > ui/test/minimapRows.test.js");
  expect(r.above.trim()).toBe("R 3 · E 2 · C 1 · /touched");
  expect(r.dock.body[0].trim()).toBe("4 files · R 3 · E 2 · C 1");
  expect(body(r.dock.body)).toContain("C·· ui/test/minimapRows.test.js");
  expect(body(r.inline)).toContain("·ER ui/src/minimap.js");
});

test("7 secret shield: the echo is denied with a red-tinted row, a credential in output is masked with a toast, /secret-shield's log", async () => {
  const r = await play(7);
  expect(r.text.t1).toContain("TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  expect(r.text.t1).toContain("Denied by secret-shield");
  expect(r.text.t1).toContain("\x1b[48;5;52m");
  expect(r.all).toContain("✗ shield denied: echo $TOKEN would print the ghcr secret into the transcript");
  expect(r.all).toContain("••••masked");
  expect(r.all).toContain("secret shield: masked 1 secret in Bash output");
  expect(r.all).toContain("Shield log opened: 1 denied, 1 masked.");
  expect(body(r.dock.body)).toContain("✗ 0m Bash echo $TOKEN would print ghcr");
  expect(body(r.inline)).toContain("▒ 0m Bash 1 masked (docker auth)");
});

test("8 /detach: a toast and [ Open ] [ Follow ]; the follow pane after /detach, placed at any width once followed", async () => {
  const r = await play(8);
  expect(r.text.t1).toContain("conch://pane/ag-7f3?line=1");
  expect(r.text.t1).toContain("\x1b]0;✳ detached → ag-7f3\x07");
  expect(r.text.t1).toContain("\x1b]9;Moved to Conch agent ag-7f3");
  expect(r.all).toContain("Moved to Conch agent ag-7f3: it keeps working after you quit");
  expect(r.all).toContain("[ Open ] [ Follow ]");
  expect(r.above).toContain("⇱ ag-7f3 working · [ Open ] [ Following ]");
  expect(body(r.dock.body)).toContain("range 1168–1170");
  expect(body(r.inline)).toContain("range 1168–1170");
  const agents = await r.demo.invoke("agents_list", {});
  expect(agents.map((a) => a.id)).toContain("ag-7f3");
});

test("9 kit guard: a SessionStart banner that folds, git commit denied with [ Use jj command ] [ Dismiss ], its pane on the deny", async () => {
  const r = await play(9);
  expect(r.all).toContain("SessionStart · kit");
  expect(r.all).toContain("ghcr · spaces");
  expect(r.all).toContain("Denied by kit guard");
  expect(r.all).toContain('✗ git commit denied — use jj commit -m "fix(minimap): await the first frame"  [ Use jj command ] [ Dismiss ]');
  expect(body(r.dock.body)).toContain("git commit -am");
  expect(r.above.trim()).toBe("⛭ kit · m5max · 5 machines (pi down) · 5 secrets · jj @ kxryzmor · guard on");
  expect(r.aboveNarrow).toContain("kit · m5max · 5 machines (pi down)");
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
  await w.until(() => w.text.t1.includes("71% · wk 50%"), "the band");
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
  expect(d.top).toMatch(/^\+\d ‹ .*Process dock {3}kit guard {3}ag-7f3 · following$/);
  expect(body(d.body)).toContain("✓ pushed");
  expect(w.screen).not.toMatch(/◫|╭─ /);
  // The prompt is Claude Code's: rules above and below the `> ` line.
  expect(w.screen).toMatch(PROMPT);
  expect(w.screen).not.toMatch(/^╭─+╮$/m);
  // A mod whose pane is placed doesn't repeat it above the prompt or on the
  // status line's right: no dock chip, R·E·C, kit line, bridge band. Cache
  // keeper's pane opens only on its command, so its row stays.
  const above = abovePrompt(w.screen).join("\n");
  for (const s of ["dev :5173", "R 1 · E 1", "⛭ kit", "detached"]) expect(above).not.toContain(s);
  expect(above).toMatch(/ctx .* · wk 50% · cache 4:\d\d \(1h\)/);
  expect(above).toContain("⇱ ag-7f3 working · [ Open ] [ Following ]");
  const status = w.screen.split("\n").find((l) => l.includes("~/code/conch main"));
  for (const s of ["● dev", "⛭ guard"]) expect(status).not.toContain(s);
  // At 120 the panes the mods opened unasked aren't placed: only the follow
  // pane, which the person opened, docks (alone, so no title), and the rows
  // are back.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 120, rows: 40 });
  const mid = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  expect(dockOf(mid)?.top).toBe("");
  expect(body(dockOf(mid)?.body)).toContain("✓ pushed");
  const back = abovePrompt(mid).join("\n");
  for (const s of ["dev :5173", "ctx", "R 1 · E 1", "⛭ kit", "detached"]) expect(back).toContain(s);
  expect(mid).toContain("⛭ guard");
  // At 80 the follow pane is a box above the prompt.
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 80, rows: 40 });
  const narrow = await w.demo.invoke("pane_capture", { session: "hut_sh_mods" });
  for (const line of narrow.split("\n")) expect([...line].length).toBeLessThanOrEqual(80);
  expect(narrow).toMatch(PROMPT);
  expect(dockOf(narrow)).toBeNull();
  expect(body(inlineOf(narrow))).toContain("✓ pushed");
  await w.demo.invoke("pty_resize", { termId: "t1", cols: 180, rows: 50 });
  // This Mac's look: its status line, its mode, the legend.
  expect(w.screen).toContain("~/code/conch main");
  expect(w.screen).toContain("⏵⏵ auto mode on");
  expect(w.screen).toMatch(/1●bridge .* 9●kit/);
  // Each mod acted.
  const all = w.all();
  for (const s of ["@pane:bun·conch", "[ Allow the edit ] [ Deny ]", "process-dock: took the background job", "Denied by kit guard (in-process)",
    "[ Use jj command ] [ Dismiss ]", "••••masked", "secret shield: masked 1 secret", "moved to Conch agent ag-7f3", "Prompt cache goes cold in"])
    expect(all).toContain(s);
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
  for (const s of ["Collision", "process-dock: took", "••••masked", "moved to Conch agent"]) expect(all).not.toContain(s);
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
  w.send("q");
  await w.until(() => prompts(w.text()) === 1, "the shell back");
}, 30000);
