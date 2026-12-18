// Settings › Terminal › Claude Code: the switch that dresses Claude Code
// in the app's theme (claudeSkin.js). Boot writes the theme and selects it,
// the strip under the switch shows the mapped colors, and switching off
// asks the backend to put Claude's own theme back.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";

const PREVIEW = {
  name: "Conch — Default", base: "dark",
  overrides: { claude: "#b297d8", text: "#e0e0e0", success: "#87c587", error: "#de7c7c", warning: "#e2c878",
    planMode: "#70c2bb", diffAdded: "#344434", diffRemoved: "#4a3434", userMessageBackground: "#2b2b2b" },
};

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("claude_skin_apply", () => ({ installed: true, changed: true, theme: PREVIEW }));
    b.on("claude_skin_enable", (a) => ({ installed: true, enabled: !!a.on }));
    b.on("claude_skin_preview", () => PREVIEW);
  });
  ui.page.setDefaultTimeout(8000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  return ui;
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe.skipIf(!ready)("claude skin", () => {
  test("boot selects the skin; the switch shows its colors and turns it off", async () => {
    const ui = await boot();
    try {
      const { page, backend } = ui;
      await until(() => backend.callsOf("claude_skin_enable").length > 0);
      expect(backend.callsOf("claude_skin_apply")[0].source.id).toBe("default");
      expect(backend.callsOf("claude_skin_apply")[0].accent).toBe("#b297d8");
      expect(backend.callsOf("claude_skin_enable")).toEqual([{ on: true }]);

      await page.click("#settings-btn");
      await page.click("#set-tab-terminal");
      await page.waitForSelector("#set-claudeSkin");
      expect(await page.$eval("#set-claudeSkin", (i) => i.checked)).toBe(true);
      await page.waitForSelector(".claude-skin-preview .claude-skin-chip");
      const chips = await page.$$eval(".claude-skin-chip", (cs) => cs.map((c) => [c.textContent, c.style.color]));
      expect(chips[0]).toEqual(["✻ Claude", "rgb(178, 151, 216)"]);
      expect(await page.$eval(".claude-skin-preview", (s) => s.getAttribute("aria-label"))).toBe("Claude Code in this theme");

      await page.click("#set-claudeSkin");
      await until(() => backend.callsOf("claude_skin_enable").length === 2);
      expect(backend.callsOf("claude_skin_enable")[1]).toEqual({ on: false });
      await page.waitForSelector(".settings-row.claude-skin-off");
      const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings.claudeSkin);
      expect(stored).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
