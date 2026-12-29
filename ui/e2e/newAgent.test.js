// ⌘⇧N on harness.js's fake backend: launching now, on the active project's
// host, opens a terminal tab and types the line the dialog printed, and the
// caret ends up in that tab. The dialog's fields and the detached launch are
// pinned by ui/test/newAgent.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

describe.skipIf(!ready)("new agent", () => {
  test("launching now runs the printed line in a new terminal tab", async () => {
    let spawned = 0;
    const ui = await openUi(pw, (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({ rev: 1, activeAnchorId: "a1", servers: [],
        anchors: [{ id: "a1", name: "app", path: "/Users/h/app", lastUsed: 1 }] }));
      b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
      b.on("pty_spawn", () => ++spawned);
      b.on("pane_list", () => "");
      b.on("resolve_local_dir", () => "/Users/h/app");
      b.on("claude_path", () => "/opt/bin/claude");
      b.on("new_agent_launch", () => ({ agentId: null, pid: null, report: [] }));
    });
    try {
      ui.page.setDefaultTimeout(8000);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await ui.page.click(".term-shell");
      await ui.page.keyboard.press("Meta+Shift+N");
      await ui.page.fill(".nag-prompt", "fix the flaky test");
      await ui.page.waitForFunction(() => document.querySelector(".nag-cmd").textContent.includes("/opt/bin/claude"));
      const printed = (await ui.page.textContent(".nag-cmd")).replace(/^runs\s+/, "");
      expect(printed).toMatch(/&& \/opt\/bin\/claude --permission-mode acceptEdits --effort medium -- "\$\(cat ~\/\.term-hut\/prompts\/fix-flaky\.md\)"$/);
      const before = spawned;
      await ui.page.click(".nag-launch");
      await ui.page.waitForFunction(() => !document.querySelector(".nag"));
      const typed = () => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
      const end = Date.now() + 15_000;
      while (!typed().includes(`${printed}\r`) && Date.now() < end) await ui.page.waitForTimeout(50);
      expect(typed()).toContain(`${printed}\r`);
      expect(spawned).toBe(before + 1);
      expect(ui.backend.callsOf("new_agent_launch")).toMatchObject([{ prompt: "fix the flaky test", writeOnly: true, conn: null }]);
      await ui.page.waitForFunction(() => !!document.activeElement?.closest(".term-shell"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, 60_000);
});
