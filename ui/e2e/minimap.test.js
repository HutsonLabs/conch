// The editor minimap (#10, minimapUi.js) on harness.js's fake backend: off by
// default (no canvas, the text takes the full width); turned on in Settings ▸
// Editor a code buffer gets the strip live and it draws ink, a click on it
// scrolls the editor, turning it off takes it away live, and a markdown buffer
// never has one. The
// arithmetic is pinned by ui/test/minimap.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/site";
const CODE = `${ROOT}/src/lib.rs`;
const MD = `${ROOT}/README.md`;
const SRC = Array.from({ length: 400 }, (_, i) =>
  i % 5 === 0 ? `fn f${i}(x: u32) -> u32 {` : i % 5 === 4 ? "}" : `    let v${i} = x + ${i}; // step ${i}`).join("\n");
const FILES = new Map([[CODE, SRC], [MD, "# Title\n\nSome prose.\n"]]);

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("pty_spawn", () => 1);
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fs_read_text", ({ path }) => {
      const text = FILES.get(path);
      if (text === undefined) throw `No such file or directory: ${path}`;
      return text;
    });
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.setViewportSize({ width: 1100, height: 700 });
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  ui.open = (p) => ui.page.evaluate(async (path) => {
    await (await import("/src/editor.js")).openInEditor(path);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, p);
  return ui;
}

/// How many of the minimap canvas's pixels carry any ink.
const inked = (ui) => ui.page.evaluate(() => {
  const c = document.querySelector("#editor-host .cm-minimap");
  if (!c || !c.width) return 0;
  const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
  return n;
});

/// The scroller's right edge against the editor's: equal when nothing is
/// reserved beside the text.
const widths = (ui) => ui.page.evaluate(() => {
  const s = document.querySelector("#editor-host .cm-scroller").getBoundingClientRect();
  const e = document.querySelector("#editor-host .cm-editor").getBoundingClientRect();
  return { scrollerRight: s.right, editorRight: e.right };
});

/// Flip the Minimap switch in Settings ▸ Editor, the way a user would.
async function toggleInSettings(ui) {
  await ui.page.evaluate(async () => (await import("/src/settingsModal.js")).openSettings("editor"));
  await ui.page.locator("#set-editorMinimap").click();
  await ui.page.keyboard.press("Escape");
  await ui.page.waitForFunction(async () => !(await import("/src/settingsModal.js")).isSettingsOpen());
}

const shown = (ui) => ui.page.waitForFunction(() =>
  document.querySelector("#editor-host .cm-content")?.textContent.includes("fn f0"));

describe.skipIf(!ready)("editor minimap", () => {
  test("off by default: no strip, the text takes the full width", async () => {
    const ui = await boot();
    try {
      await ui.open(CODE);
      await shown(ui);
      expect(await ui.page.evaluate(() => !!document.querySelector("#editor-host .cm-minimap"))).toBe(false);
      expect(await ui.page.evaluate(() => !!document.querySelector("#editor-host .cm-has-minimap"))).toBe(false);
      const w = await widths(ui);
      expect(Math.abs(w.editorRight - w.scrollerRight)).toBeLessThanOrEqual(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on in Settings: a strip with ink, live; a click scrolls; off takes it away live", async () => {
    const ui = await boot();
    try {
      await ui.open(CODE);
      await shown(ui);
      await toggleInSettings(ui);
      await ui.page.waitForSelector("#editor-host .cm-editor.cm-has-minimap .cm-minimap");
      // Sized and painted can land in different frames (the spacer runner
      // under launchd read a sized, still-blank canvas): wait for the ink.
      await ui.page.waitForFunction(() => {
        const c = document.querySelector("#editor-host .cm-minimap");
        if (!c || !c.width) return false;
        const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
        return n > 500;
      }).catch(() => {});
      expect(await inked(ui)).toBeGreaterThan(500);
      // The text column stops where the strip starts.
      const geo = await ui.page.evaluate(() => {
        const s = document.querySelector("#editor-host .cm-scroller").getBoundingClientRect();
        const m = document.querySelector("#editor-host .cm-minimap").getBoundingClientRect();
        return { scrollerRight: s.right, mapLeft: m.left, mapWidth: m.width };
      });
      expect(geo.mapWidth).toBe(72);
      expect(geo.scrollerRight).toBeLessThanOrEqual(geo.mapLeft + 1);

      // 400 lines × 2px: a click at the strip's foot is past the end of its
      // ink, so it lands on the last line — the editor scrolls to the bottom.
      const box = await ui.page.locator("#editor-host .cm-minimap").boundingBox();
      await ui.page.mouse.click(box.x + 30, box.y + box.height - 10);
      await ui.page.waitForFunction(() => document.querySelector("#editor-host .cm-scroller").scrollTop > 1000);

      await toggleInSettings(ui);
      await ui.page.waitForFunction(() => !document.querySelector("#editor-host .cm-minimap"));
      const w = await widths(ui);
      expect(Math.abs(w.editorRight - w.scrollerRight)).toBeLessThanOrEqual(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a markdown buffer has none", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ editorMinimap: true }));
      await ui.open(MD);
      await ui.page.waitForFunction(() => document.querySelector("#editor-host .cm-content")?.textContent.includes("Some prose"));
      expect(await ui.page.evaluate(() => !!document.querySelector("#editor-host .cm-minimap"))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
