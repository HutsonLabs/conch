// Command blocks in a tmux-backed shell, through the real terminal UI on
// harness.js's fake backend. The pty bytes are a real tmux 3.7c client's,
// recorded per phase (ui/test/tmuxStream.test.js says how and what's in
// them): the blocks appear on the right rows, vim gets xterm's alternate
// screen and the refresh key goes back to tmux, and a burst tmux skipped
// lines of copies whole, from the history tmux_capture returns.
import { test, expect, describe } from "bun:test";
import { readFileSync } from "node:fs";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const DIR = new URL("../test/support/tmux/", import.meta.url);
const PHASES = JSON.parse(readFileSync(new URL("phases.json", DIR), "utf8"));
const phase = (name) => {
  const i = PHASES.indexOf(name);
  return [...readFileSync(new URL(`${String(i + 1).padStart(2, "0")}-${name}.bin`, DIR))];
};
const CAPTURE = readFileSync(new URL("cap-burst.txt", DIR), "utf8");

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/proj", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    // This host has tmux: the pane is a tmux client.
    b.on("tmux_probe", () => ({ available: true, path: "/opt/homebrew/bin/tmux", version: "3.7c",
      socket: "hut", too_old: false, install_hint: "" }));
    b.on("tmux_list", () => "");
    b.on("tmux_capture", () => CAPTURE);
    // Holders are the default since #50; this suite is about a tmux pane.
  }, [() => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { "terminal.backend": "tmux" } }))]);
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  const [spawn] = ui.backend.callsOf("pty_spawn");
  const out = (bytes) => ui.backend.emit(`pty://output/${spawn.termId}`, { gen: 1, bytes });
  const writes = () => ui.backend.callsOf("pty_write").map((w) => w.data);
  await ui.page.click(".term-split");
  return { ...ui, spawn, out, writes };
}

const screen = (ui) => ui.page.evaluate(() => {
  const layer = document.querySelector(".blk-layer");
  return { chips: document.querySelectorAll(".blk-chip-host .blk-chip").length, layerHidden: layer?.hidden ?? null };
});

describe.skipIf(!ready)("command blocks under tmux", () => {
  test("blocks, a burst tmux skipped lines of, and a full-screen program", async () => {
    const ui = await boot();
    const refreshes = () => ui.writes().filter((w) => w === "\u{10FFFD}").length;
    const until = async (fn) => {
      for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
      return fn();
    };
    try {
      expect(ui.spawn.session).toMatch(/^hut_sh_/);
      expect(ui.spawn.project).toBe("proj");
      for (const p of ["attach", "seq5", "echo"]) ui.out(phase(p));
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-chip-host .blk-chip").length === 2);

      // The burst: tmux skipped lines on screen, so its rows are marked and
      // its exact text is asked of tmux as it finishes.
      ui.out(phase("burst"));
      expect(await until(() => ui.backend.callsOf("tmux_capture").length === 1)).toBe(true);
      // A slice of tmux's history sized to the block, never all of it.
      const [ask] = ui.backend.callsOf("tmux_capture");
      expect(ask.session).toBe(ui.spawn.session);
      expect(ask.history).toBeGreaterThan(0);
      expect(ask.history).toBeLessThan(50_000);
      // Its command row is far above the screen now; the sticky header names it.
      await ui.page.waitForFunction(() =>
        document.querySelector(".blk-sticky")?.hidden === false
        && document.querySelector(".blk-sticky-cmd")?.textContent === "❯ seq 1 3000");

      // vim: tmux flags it on the title, xterm goes to its alternate screen
      // (the block layer hides, the block keys stand down), and tmux is
      // asked to repaint; on the way out, the same in reverse.
      ui.out(phase("vim"));
      await ui.page.waitForFunction(() => document.querySelector(".blk-layer")?.hidden === true);
      expect(await until(() => refreshes() === 1)).toBe(true);
      ui.out(phase("refresh1"));
      ui.out(phase("vimq"));
      ui.out(phase("refresh2"));
      await ui.page.waitForFunction(() => document.querySelector(".blk-layer")?.hidden === false);
      expect(await until(() => refreshes() === 2)).toBe(true);
      ui.out(phase("after"));
      await ui.page.waitForFunction(() => [...document.querySelectorAll(".blk-chip-host .blk-chip")].length >= 2);
      // The tab is named after tmux's title, without the flag.
      expect(await ui.page.evaluate(() => document.body.innerHTML.includes("\u2063"))).toBe(false);

      // ⇧⌘↑ ×3 walks back from `echo after-vim` past vim to the burst, and
      // ⌘⇧C copies all 3000 lines — tmux's copy, not the screen's.
      for (let i = 0; i < 3; i++) await ui.page.keyboard.press("Meta+Shift+ArrowUp");
      await ui.page.keyboard.press("Meta+Shift+C");
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll(".toast")].some((t) => t.textContent === "Copied 3000 lines of output"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
