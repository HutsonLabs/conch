// Secure keyboard entry (#6, secureInput.js) through the real terminal UI on
// harness.js's fake backend: a password prompt arriving as pty bytes turns it
// on (the backend hears secure_input, the split wears its lock), Return turns
// it off before the shell answers, and a tab without the keyboard never asks.
// The decisions are pinned by ui/test/secureInput.test.js; this is the wiring.
//
// Secure input is the native app's alone. The page is served, so the test
// claims the app's flag after boot: tauri.js has already chosen the served
// transport, so every call still reaches the fake backend.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath() && process.platform === "darwin";
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing, or not a Mac — skipping secure input");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("secure_input", ({ on }) => on);
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.evaluate(() => { window.__TAURI__ = {}; });
  const [a] = ui.backend.callsOf("pty_spawn").map((x) => x.termId);
  ui.out = (s) => ui.backend.emit(`pty://output/${a}`, { gen: 1, bytes: enc(s) });
  ui.secureCalls = () => ui.backend.callsOf("secure_input").map((x) => x.on);
  await ui.page.click(".term-shell");
  return ui;
}

describe.skipIf(!ready)("secure keyboard entry", () => {
  test("a password prompt locks the split; Return unlocks it; nothing typed is lost", async () => {
    const ui = await boot();
    try {
      ui.out("$ sudo systemctl restart caddy\r\n[sudo] password for me: ");
      await ui.page.waitForSelector(".term-shell.secure .secure-badge:not([hidden])");
      expect(ui.secureCalls()).toEqual([true]);
      await ui.page.keyboard.type("hunter2");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".term-shell.secure"));
      expect(ui.secureCalls()).toEqual([true, false]);
      expect(ui.backend.callsOf("pty_write").map((w) => w.data).join("")).toBe("hunter2\r");
      // The shell's answer and a fresh prompt: still off.
      ui.out("\r\n$ ");
      await sleep(150);
      expect(ui.secureCalls()).toEqual([true, false]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the context menu's switch holds it on until switched off", async () => {
    const ui = await boot();
    try {
      ui.out("$ ");
      await ui.page.click(".term-shell", { button: "right" });
      await ui.page.waitForSelector(".tree-menu");
      await ui.page.evaluate(() => [...document.querySelectorAll(".tree-menu button")]
        .find((b) => b.textContent === "Secure keyboard entry").click());
      await ui.page.waitForSelector(".term-shell.secure");
      await ui.page.keyboard.type("ls\r");
      await sleep(150);
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-shell.secure"))).toBe(true);
      await ui.page.click(".term-shell", { button: "right" });
      await ui.page.evaluate(() => [...document.querySelectorAll(".tree-menu button")]
        .find((b) => b.textContent === "Secure keyboard entry ✓").click());
      await ui.page.waitForFunction(() => !document.querySelector(".term-shell.secure"));
      expect(ui.secureCalls()).toEqual([true, false]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
