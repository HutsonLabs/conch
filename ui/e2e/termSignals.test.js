// What a program says to its tab, driven through the real terminal UI on
// harness.js's fake backend: OSC 9;4 progress paints the tab strip. The
// parsing is pinned by ui/test/oscSignals.test.js; this is the wiring — the
// handler, the strip's classes, and the clear on exit.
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
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  await ui.page.click(".term-split");
  await ui.page.keyboard.press("Meta+t");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-tab").length === 2);
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  // The first tab's row in the terminal's strip: its progress classes.
  const first = () => ui.page.evaluate(() => {
    const row = document.querySelector("#terminal-pane .pane-tab, .pane-tab[data-tab^=\"term:\"]");
    return {
      cls: ["pg-busy", "pg-value", "pg-error"].filter((c) => row.classList.contains(c)),
      pct: row.style.getPropertyValue("--pg"),
    };
  });
  const settle = () => new Promise((r) => setTimeout(r, 150));
  return { ...ui, ids, out, first, settle };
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
});
