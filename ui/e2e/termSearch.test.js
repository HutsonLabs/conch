// Search All Terminals (#27), driven through the real UI on harness.js's fake
// backend: two tabs with their own scrollback, the palette row, results
// grouped by tab, and ↵ bringing the other tab forward with the hit selected
// (⌘C copies exactly the match). The matching is pinned by
// ui/test/termSearch.test.js; this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The harness origin has no async clipboard; this one records the copy.
function fakeClipboard() {
  let text = "";
  Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async (t) => { text = t; },
    readText: async () => text,
  } });
}

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  }, [fakeClipboard]);
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  ui.ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  return ui;
}

describe.skipIf(!ready)("search all terminals", () => {
  test("finds a line in a background tab and goes to it", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      ui.out(a, "$ make\r\nerror: missing needle.h\r\n$ ");
      await ui.page.click(".term-shell");
      await ui.page.keyboard.press("Meta+t");
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      const [, b] = ui.ids();
      ui.out(b, "$ ls\r\nhaystack\r\n$ ");
      await sleep(150);
      await ui.page.click(".term-tab.active .term-shell");

      await ui.page.keyboard.press("Meta+Shift+P");
      await ui.page.keyboard.type("search all terminals");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".tsearch .psearch-input");
      await ui.page.keyboard.type("NEEDLE");
      await ui.page.waitForSelector(".tsearch .psearch-match");
      // Opened from the second tab: the first is the background one.
      expect(await ui.page.$$eval(".term-tab", (els) => els.map((e) => e.classList.contains("active"))))
        .toEqual([false, true]);
      const listed = await ui.page.$$eval(".tsearch .psearch-match", (els) => els.map((e) => e.textContent));
      expect(listed).toHaveLength(1);
      expect(listed[0]).toContain("error: missing needle.h");
      expect(await ui.page.textContent(".tsearch .psearch-status")).toBe("1 match in 1 tab");
      // Literal by default: "." is a dot, so a regex-looking query finds nothing.
      await ui.page.fill(".tsearch .psearch-input", "needle.x");
      await ui.page.waitForFunction(() => document.querySelector(".tsearch .psearch-status")?.textContent === "no matches");
      await ui.page.fill(".tsearch .psearch-input", "needle");
      await ui.page.waitForSelector(".tsearch .psearch-match");

      // ↵: the first tab comes forward with the hit selected, and the
      // overlay is gone.
      await ui.page.press(".tsearch .psearch-input", "Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".tsearch"));
      expect(await ui.page.$$eval(".term-tab", (els) => els.map((e) => e.classList.contains("active"))))
        .toEqual([true, false]);
      await ui.page.keyboard.press("Meta+c");
      await ui.page.waitForFunction(async () => (await navigator.clipboard.readText()) === "needle");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
