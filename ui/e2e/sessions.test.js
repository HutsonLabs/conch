// The Shell sessions panel (shellSessionsUi.js), on harness.js's fake
// backend: opened from the command palette, it lists every project's shells
// grouped by project, "Stop idle" stops the ones at a prompt without asking,
// and ⌫ on a shell running a program asks first. The pure rules are pinned
// by ui/test/shellSessions.test.js; the list and the kill by hut-core's
// tests/pty.rs.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const now = () => Math.floor(Date.now() / 1000);
const shell = (session, project, command, ago) => ({
  window: `@${session}`, session, project, dead: false, pid: 100 + session.length, activity: now() - ago,
  clients: 0, command, cwd: `/Users/h/${project}`,
});

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe.skipIf(!ready)("shell sessions", () => {
  test("the panel lists every project's shells; Stop idle goes quietly, a busy one asks", async () => {
    let live = [
      shell("hut_sh_a", "term-hut", "zsh", 7200),
      shell("hut_sh_b", "term-hut", "vim", 30),
      shell("hut_sh_c", "iceberg", "zsh", 600),
    ];
    const ui = await openUi(pw, (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({ rev: 1, activeAnchorId: "a1", servers: [],
        anchors: [{ id: "a1", name: "term.hut", path: "/Users/h/term.hut", lastUsed: 1 }] }));
      b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
      b.on("pty_spawn", () => 1);
      b.on("tmux_probe", () => ({ available: true, version: "3.5", install_hint: "", socket: "hut" }));
      b.on("tmux_list", () => "");
      b.on("resolve_local_dir", () => "/Users/h");
      b.on("tmux_sessions", () => live);
      b.on("tmux_kill", ({ sessions }) => {
        live = live.filter((s) => !sessions.includes(s.session));
        return null;
      });
    });
    try {
      ui.page.setDefaultTimeout(5000);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      await ui.page.click(".term-split");
      await ui.page.keyboard.press("Meta+Shift+P");
      await ui.page.keyboard.type("shell sessions");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".sessions-panel");
      const rows = () => ui.page.$$eval(".sessions-panel .ports-item", (els) => els.map((e) => e.textContent));
      await until(async () => (await rows()).length === 3);
      expect(await ui.page.$$eval(".sessions-group .sg-name", (els) => els.map((e) => e.textContent)))
        .toEqual(["iceberg", "term-hut"]);
      const [c, a, b] = await rows();
      expect(c).toContain("~/iceberg");
      expect(c).toContain("idle 10m");
      expect(a).toContain("idle 2h");
      expect(b).toContain("vim");
      expect(await ui.page.textContent(".sessions-panel .qopen-foot")).toContain("3 shells · 2 idle");

      // Stop idle: both shells at a prompt, no question asked.
      expect(await ui.page.textContent(".sessions-idle")).toBe("Stop idle (2)");
      await ui.page.click(".sessions-idle");
      await until(() => ui.backend.callsOf("tmux_kill").length === 1);
      expect(ui.backend.callsOf("tmux_kill")[0].sessions).toEqual(["hut_sh_c", "hut_sh_a"]);
      expect(await ui.page.$(".confirm-overlay")).toBe(null);
      await until(async () => (await rows()).length === 1);

      // ⌫ on vim asks first; Cancel keeps it, Stop ends it.
      await ui.page.keyboard.press("Backspace");
      await ui.page.waitForSelector(".confirm-overlay");
      expect(await ui.page.textContent(".confirm-overlay")).toContain("“vim” is running in term-hut.");
      await ui.page.click(".confirm-overlay .modal-btn:not(.primary)");
      expect(ui.backend.callsOf("tmux_kill").length).toBe(1);
      await ui.page.keyboard.press("Backspace");
      await ui.page.click(".confirm-overlay .modal-btn.primary");
      await until(() => ui.backend.callsOf("tmux_kill").length === 2);
      expect(ui.backend.callsOf("tmux_kill")[1].sessions).toEqual(["hut_sh_b"]);
      await until(async () => (await ui.page.textContent(".sessions-panel .ports-list")).includes("No shells running"));

      await ui.page.keyboard.press("Escape");
      expect(await ui.page.$(".sessions-panel")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
