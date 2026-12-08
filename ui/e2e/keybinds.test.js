// The config file and rebinding, wired through the real UI on harness.js's
// fake backend: config_read's settings and keybind lines apply at boot, a
// config://changed (the watcher) re-applies them, a chord moved onto an
// action runs it and a chord taken away does nothing, the sheet and the
// palette print the effective chords, and Settings ▸ Key Bindings writes
// keybind lines back. The rules are pinned by ui/test/configFile.test.js and
// ui/test/keybinds.test.js; config.rs's own tests pin the file's syntax.
//
// Also a drift guard over the live KEYMAP: every row that runs something is
// an action with a unique id, and every row bound on an e.key names its
// default chord in its `keys` — so a rebind can unbind it.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const PATH = "/home/me/.config/term.hut/config.toml";
const report = (entries) => ({
  path: PATH,
  exists: true,
  entries: entries.map(([key, value], i) => ({ key, value, line: i + 1 })),
  errors: [],
});

async function boot(entries) {
  let file = entries;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("config_read", () => report(file));
    // What the pane writes: the keybind lines replace the file's.
    b.on("config_write", ({ keybinds }) => {
      if (keybinds) file = [...file.filter(([k]) => k !== "keybind"), ...keybinds.map((l) => ["keybind", l])];
      return report(file);
    });
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.getElementById("settings-btn"));
  return ui;
}

const fontSize = (ui) => ui.page.evaluate(() => document.documentElement.style.fontSize);
const sheetOpen = (ui) => ui.page.evaluate(() => !!document.querySelector(".keys-modal"));
const settle = () => new Promise((r) => setTimeout(r, 150));

describe.skipIf(!ready)("config file and key bindings", () => {
  test("the file's settings apply at boot and again on config://changed", async () => {
    const ui = await boot([["uiScale", 120]]);
    try {
      await ui.page.waitForFunction(() => document.documentElement.style.fontSize === "120%");
      ui.backend.emit("config://changed", report([["uiScale", 90]]));
      await ui.page.waitForFunction(() => document.documentElement.style.fontSize === "90%");
      // The line deleted: back to the stored value, here the default.
      ui.backend.emit("config://changed", report([]));
      await ui.page.waitForFunction(() => document.documentElement.style.fontSize === "100%");
      expect(await fontSize(ui)).toBe("100%");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a moved chord runs its action, a removed one does nothing, and the sheet and palette say so", async () => {
    const ui = await boot([["keybind", "ctrl+alt+h=cheat-sheet"], ["keybind", "cmd+shift+/=unbind"]]);
    try {
      await settle();
      await ui.page.keyboard.press("Meta+Shift+Slash");
      await settle();
      expect(await sheetOpen(ui)).toBe(false);
      await ui.page.keyboard.press("Control+Alt+KeyH");
      await ui.page.waitForSelector(".keys-modal");
      const row = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".keys-row")]
          .map((r) => [r.querySelector(".keys-combo").textContent, r.querySelector(".keys-label").textContent])
          .find(([, label]) => label === "This cheat sheet"));
      expect(row[0]).toBe("⌃⌥H");
      // Its own chord closes it too.
      await ui.page.keyboard.press("Control+Alt+KeyH");
      await ui.page.waitForFunction(() => !document.querySelector(".keys-modal"));

      await ui.page.keyboard.press("Meta+Shift+KeyP");
      await ui.page.waitForSelector(".cpal");
      await ui.page.keyboard.type("cheat sheet");
      const keys = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".cpal-row")]
          .find((r) => r.querySelector(".cpal-title")?.textContent === "This cheat sheet")
          ?.querySelector(".cpal-keys")?.textContent);
      expect(keys).toBe("⌃⌥H");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("every keymap row that runs something is a rebindable action", async () => {
    const ui = await boot([]);
    try {
      const out = await ui.page.evaluate(async () => {
        const { KEYMAP, keymapActions } = await import("/src/keys.js");
        const acts = keymapActions();
        const rows = KEYMAP.flatMap((s) => s.items).filter((r) => r.run);
        return {
          rows: rows.length,
          actions: acts.length,
          unique: new Set(acts.map((a) => a.id)).size,
          // A row bound on an e.key whose `keys` names no chord couldn't be
          // unbound by a rebind.
          unnamed: acts.filter((a) => a.row.on?.length && !a.defaults.length).map((a) => a.id),
        };
      });
      expect(out.actions).toBe(out.rows);
      expect(out.unique).toBe(out.actions);
      expect(out.unnamed).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings ▸ Key Bindings records a chord and writes the keybind lines", async () => {
    const ui = await boot([]);
    try {
      await settle();
      await ui.page.evaluate(async () => (await import("/src/settingsModal.js")).openSettings("keys"));
      const row = '.kb-row[data-action="clear-the-screen"]';
      await ui.page.waitForSelector(row);
      expect(await ui.page.textContent(`${row} .kb-keys`)).toBe("⌘K");
      await ui.page.click(`${row} .kb-record`);
      await ui.page.keyboard.press("Meta+KeyJ");
      await ui.page.waitForFunction((sel) => document.querySelector(`${sel} .kb-keys`)?.textContent === "⌘J", row);
      expect(ui.backend.callsOf("config_write").at(-1)).toEqual({ keybinds: ["cmd+k=unbind", "cmd+j=clear-the-screen"] });

      // Onto a chord another action has: asked first.
      const panelRight = '.kb-row[data-action="new-panel-right"]';
      await ui.page.click(`${panelRight} .kb-record`);
      await ui.page.keyboard.press("Meta+KeyJ");
      await ui.page.waitForFunction((sel) => document.querySelector(`${sel} .settings-warn`)?.textContent.includes("Clear the screen"), panelRight);
      await ui.page.click(`${panelRight} .kb-link`); // Use it here
      await ui.page.waitForFunction((sel) => document.querySelector(`${sel} .kb-keys`)?.textContent === "⌘J", panelRight);
      expect(await ui.page.textContent(`${row} .kb-keys`)).toBe("—");

      // Search by chord.
      await ui.page.fill(".kb-search", "⌘J");
      const shown = await ui.page.$$eval(".kb-row", (rows) => rows.map((r) => r.dataset.action));
      expect(shown).toEqual(["new-panel-right"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
