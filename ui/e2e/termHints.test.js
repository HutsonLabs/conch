// Terminal hint mode (#26) through the real UI on harness.js's fake backend:
// ⌘⇧J labels what's on screen (printed URLs, OSC 8 links, hashes, paths),
// typing a label acts on it — ⇧ copies, a link opens through the opener —
// Esc and Backspace behave, and the palette's Hint: Paste types the target
// at the prompt through the paste gate. The matchers, labels and key
// resolution are pinned by ui/test/termHints.test.js; this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping termHints");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];

// The harness origin has no async clipboard; this one records writes.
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
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  const [a] = ui.backend.callsOf("pty_spawn").map((x) => x.termId);
  ui.out = (s) => ui.backend.emit(`pty://output/${a}`, { gen: 1, bytes: enc(s) });
  ui.labels = () => ui.page.$$eval(".term-hint-label:not([hidden])", (els) => els.map((e) => e.textContent));
  ui.clipboard = () => ui.page.evaluate(() => navigator.clipboard.readText());
  await ui.page.click(".term-split");
  return ui;
}

// Two lines: a hash and a URL, then an OSC 8 link whose text is "docs".
// Bottom row first: the OSC 8 link "a", the path "s"; then the hash "d", the URL "f".
const SCREEN =
  "commit 1cf55d5 see https://example.com/x\r\n" +
  "\x1b]8;;https://osc.example/target\x1b\\docs\x1b]8;;\x1b\\ and src/nope.rs\r\n";

describe.skipIf(!ready)("terminal hint mode", () => {
  test("⌘⇧J labels the screen; ⇧ on the label copies, a plain label opens", async () => {
    const ui = await boot();
    try {
      ui.out(SCREEN);
      await ui.page.waitForTimeout(100);
      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints");
      expect((await ui.labels()).sort()).toEqual(["a", "d", "f", "s"]);

      await ui.page.keyboard.press("Shift+KeyF"); // the URL, copied
      await ui.page.waitForSelector(".term-hints", { state: "detached" });
      expect(await ui.clipboard()).toBe("https://example.com/x");

      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints");
      await ui.page.keyboard.press("KeyA"); // the OSC 8 link, opened at its uri
      await ui.page.waitForFunction(() => !document.querySelector(".term-hints"));
      await ui.page.waitForTimeout(100);
      expect(ui.backend.callsOf("plugin:opener|open_url").map((c) => c.url)).toEqual(["https://osc.example/target"]);
      // Nothing typed while the labels were up reached the shell.
      expect(ui.backend.callsOf("pty_write").map((w) => w.data).join("")).not.toMatch(/[af]/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Esc lets go, ⌘⇧J again toggles off, a path that isn't there says so", async () => {
    const ui = await boot();
    try {
      ui.out(SCREEN);
      await ui.page.waitForTimeout(100);
      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints");
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForSelector(".term-hints", { state: "detached" });

      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints");
      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints", { state: "detached" });

      // The path ("s" — after the OSC 8 link on its line) has no file behind it.
      await ui.page.keyboard.press("Meta+Shift+KeyJ");
      await ui.page.waitForSelector(".term-hints");
      await ui.page.keyboard.press("KeyS");
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll("#toasts .toast")].some((t) => t.textContent === "No such file: src/nope.rs"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the palette's Hint: Paste types the target at the prompt", async () => {
    const ui = await boot();
    try {
      ui.out(SCREEN);
      await ui.page.waitForTimeout(100);
      await ui.page.keyboard.press("Meta+Shift+KeyP");
      await ui.page.keyboard.type("hint: paste");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".term-hints");
      await ui.page.keyboard.press("KeyD"); // the hash
      await ui.page.waitForSelector(".term-hints", { state: "detached" });
      await ui.page.waitForTimeout(100);
      expect(ui.backend.callsOf("pty_write").map((w) => w.data).join("")).toContain("1cf55d5");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
