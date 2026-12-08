// What a program says to its tab, driven through the real terminal UI on
// harness.js's fake backend: OSC 9;4 progress paints the tab strip, and OSC
// 9/777/99 messages mark the tab and leave their text as its tooltip. The
// parsing is pinned by ui/test/oscSignals.test.js; this is the wiring — the
// handlers, the strip's classes and tooltip, the clear on exit and on focus.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];

/// Two terminal tabs, the second in front.
async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.click(".term-shell");
  await ui.page.keyboard.press("Meta+t");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-tab").length === 2);
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  const FIRST = "#terminal-pane .pane-tab, .pane-tab[data-tab^=\"term:\"]";
  // The first tab's row in the terminal's strip: its progress classes.
  const first = () => ui.page.evaluate((sel) => {
    const row = document.querySelector(sel);
    return {
      cls: ["pg-busy", "pg-value", "pg-error"].filter((c) => row.classList.contains(c)),
      pct: row.style.getPropertyValue("--pg"),
    };
  }, FIRST);
  // Its attention dot and tooltip.
  const mark = () => ui.page.evaluate((sel) => {
    const row = document.querySelector(sel);
    return { rang: row.classList.contains("rang"), tip: row.title };
  }, FIRST);
  const settle = () => new Promise((r) => setTimeout(r, 150));
  return { ...ui, ids, out, first, mark, settle, FIRST };
}

describe.skipIf(!ready)("terminal signals", () => {
  test("OSC 9;4 progress shows on the tab and clears on 4;0 and on exit", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      expect(await ui.first()).toEqual({ cls: [], pct: "0%" });
      ui.out(a, "\x1b]9;4;1;40\x07");
      await ui.settle();
      expect(await ui.first()).toEqual({ cls: ["pg-value"], pct: "40%" });
      ui.out(a, "\x1b]9;4;3\x1b\\");
      await ui.settle();
      expect((await ui.first()).cls).toEqual(["pg-busy"]);
      ui.out(a, "\x1b]9;4;2;70\x07");
      await ui.settle();
      expect(await ui.first()).toEqual({ cls: ["pg-value", "pg-error"], pct: "70%" });
      // Malformed: ignored, the error stays.
      ui.out(a, "\x1b]9;4;7\x07");
      await ui.settle();
      expect((await ui.first()).cls).toEqual(["pg-value", "pg-error"]);
      ui.out(a, "\x1b]9;4;0\x07");
      await ui.settle();
      expect((await ui.first()).cls).toEqual([]);
      // A spinner left behind by a program that died is cleared with it.
      ui.out(a, "\x1b]9;4;3\x07");
      await ui.settle();
      expect((await ui.first()).cls).toEqual(["pg-busy"]);
      ui.backend.emit(`pty://exit/${a}`, { gen: 1 });
      await ui.settle();
      expect((await ui.first()).cls).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("OSC 777, 99 and 9 messages mark a background tab and leave a tooltip; focusing clears the mark", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      const before = await ui.mark();
      expect(before.rang).toBe(false);
      ui.out(a, "\x1b]777;notify;Build;done; 0 errors\x07");
      await ui.settle();
      let m = await ui.mark();
      expect(m.rang).toBe(true);
      expect(m.tip).toBe(`${before.tip}\nBuild: done; 0 errors`);
      // kitty, in two chunks: the tooltip moves on only once it's whole.
      ui.out(a, "\x1b]99;i=7:d=0;Tests\x1b\\");
      await ui.settle();
      expect((await ui.mark()).tip).toEqual(m.tip);
      ui.out(a, "\x1b]99;i=7:p=body;all green\x1b\\");
      await ui.settle();
      expect((await ui.mark()).tip).toBe(`${before.tip}\nTests: all green`);
      // Progress is not a message; iTerm2's plain OSC 9 is.
      ui.out(a, "\x1b]9;4;1;50\x07");
      await ui.settle();
      expect((await ui.mark()).tip).toBe(`${before.tip}\nTests: all green`);
      ui.out(a, "\x1b]9;Deploy finished\x07");
      await ui.settle();
      expect((await ui.mark()).tip).toBe(`${before.tip}\nDeploy finished`);
      // Bring the tab forward: its shell takes the focus, the dot goes, the
      // last message stays as the tooltip.
      await ui.page.click(ui.FIRST);
      await ui.settle();
      m = await ui.mark();
      expect(m.rang).toBe(false);
      expect(m.tip).toContain("Deploy finished");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // Under tmux (#35) a pane's message reaches the tab through its tap
  // (hut_core::osc_tap): tmux forwards the tap's passthrough copy unwrapped,
  // in the middle of whatever it is drawing, and a read can split it. That
  // is the shell's own output stream, so the in-band path above handles it.
  test("a message the tmux tap delivers mid-redraw, split across reads, marks a background tab", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      const before = await ui.mark();
      expect(before.rang).toBe(false);
      ui.out(a, "\x1b[?25l\x1b[1;1Hbuilding\x1b[K\x1b]777;noti");
      await ui.settle();
      expect((await ui.mark()).rang).toBe(false);
      ui.out(a, "fy;Build;done\x07\x1b[2;1H\x1b[?25h");
      await ui.settle();
      const m = await ui.mark();
      expect(m.rang).toBe(true);
      expect(m.tip).toBe(`${before.tip}\nBuild: done`);
      // kitty's, base64, in two sequences the tap passes on one by one.
      ui.out(a, "\x1b]99;i=3:d=0:e=1;VGVzdHM=\x1b\\\x1b]99;i=3:p=bo");
      ui.out(a, "dy:e=1;YWxsIGdyZWVu\x1b\\");
      await ui.settle();
      expect((await ui.mark()).tip).toBe(`${before.tip}\nTests: all green`);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
