// The titlebar's ↑/↓ readout (ui/src/titlebar.js): a click pushes when the
// branch is only ahead and pulls when it's only behind, without opening the
// git view; the churn beside it, and a diverged branch, still open the view.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("git_push", () => ({ fallback: false }));
    b.on("git_pull", () => "Fast-forward");
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  ui.snap = async (snap) => {
    ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", upstream: "origin/main", ...snap } });
    await ui.page.waitForFunction(() => !document.getElementById("status-stats").hidden);
  };
  // openGitView's last step is the sidebar's Git tab; count its clicks.
  await ui.page.evaluate(() => {
    window.gitViewOpens = 0;
    document.getElementById("git-toggle").addEventListener("click", () => window.gitViewOpens++);
  });
  ui.gitViewOpen = () => ui.page.evaluate(() => window.gitViewOpens > 0);
  return ui;
}

describe.skipIf(!ready)("titlebar push/pull", () => {
  test("ahead pushes, behind pulls, in one click", async () => {
    const ui = await boot();
    try {
      await ui.snap({ ahead: 2, behind: 0 });
      await ui.page.click("#status-ab");
      await ui.page.waitForFunction(() => !document.getElementById("status-stats").classList.contains("busy"));
      expect(ui.backend.callsOf("git_push").map((a) => a.path)).toEqual([ROOT]);
      expect(await ui.gitViewOpen()).toBe(false);

      await ui.snap({ ahead: 0, behind: 3 });
      await ui.page.click("#status-ab");
      await ui.page.waitForFunction(() => !document.getElementById("status-stats").classList.contains("busy"));
      expect(ui.backend.callsOf("git_pull").map((a) => a.path)).toEqual([ROOT]);
      expect(await ui.gitViewOpen()).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("the churn and a diverged branch open the git view", async () => {
    const ui = await boot();
    try {
      await ui.snap({ ahead: 1, behind: 1 });
      await ui.page.click("#status-ab");
      expect(ui.backend.callsOf("git_push").length + ui.backend.callsOf("git_pull").length).toBe(0);
      await ui.page.waitForFunction(() => window.gitViewOpens > 0);
    } finally {
      await ui.close();
    }
    const ui2 = await boot();
    try {
      await ui2.snap({ ahead: 1, behind: 0, stats: { files_changed: 1, added: 4, deleted: 2 } });
      await ui2.page.click("#status-diff");
      expect(ui2.backend.callsOf("git_push").length).toBe(0);
      await ui2.page.waitForFunction(() => window.gitViewOpens > 0);
    } finally {
      await ui2.close();
    }
  }, T);
});
