// The bundled faces (ui/typefaces/typefaces.css) and the font menus in
// Settings › Appearance: Alan Sans and Maple Mono NF render from the app's
// own woff2 with nothing installed, and each font menu lists the built-in
// families first, the installed ones (font_families) under them, and keeps a
// stored family that's on neither list.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";

async function boot(settings = null) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => ["Fira Code", "Iosevka", "Maple Mono NF"]);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  }, settings ? [(s) => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: s })), settings] : undefined);
  ui.page.setDefaultTimeout(8000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  return ui;
}

// Each <optgroup> of a font menu as [label, [option text…]].
const menu = (ui, key) =>
  ui.page.$eval(`#set-${key}`, (sel) => ({
    value: sel.value,
    groups: [...sel.querySelectorAll("optgroup")].map((g) => [g.label, [...g.children].map((o) => o.textContent)]),
  }));

describe.skipIf(!ready)("fonts", () => {
  test("the default faces load from the app's own woff2", async () => {
    const ui = await boot();
    try {
      const loaded = await ui.page.evaluate(async () => {
        await document.fonts.ready;
        return [...document.fonts]
          .filter((f) => f.status === "loaded")
          .map((f) => `${f.family.replace(/"/g, "")} ${f.weight} ${f.style}`);
      });
      expect(loaded).toContain("Alan Sans 300 900 normal");
      expect(loaded).toContain("Maple Mono NF 400 normal");
      expect(loaded).toContain("Maple Mono NF 700 italic");
      const ui0 = await ui.page.evaluate(() => getComputedStyle(document.body).fontFamily);
      expect(ui0.startsWith('"Alan Sans"')).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("font menus: built in first, then installed; a stored stranger stays", async () => {
    const ui = await boot({ fontMono: "Comic Mono" });
    try {
      await ui.page.click("#settings-btn");
      await ui.page.waitForSelector("#set-fontUi");
      expect(await menu(ui, "fontUi")).toEqual({
        value: "",
        groups: [
          ["Built in", ["Alan Sans (default)", "Maple Mono NF"]],
          ["Installed", ["Fira Code", "Iosevka"]],
        ],
      });
      expect(await menu(ui, "fontMono")).toEqual({
        value: "Comic Mono",
        groups: [
          ["Current", ["Comic Mono"]],
          ["Built in", ["Maple Mono NF (default)"]],
          ["Installed", ["Fira Code", "Iosevka"]],
        ],
      });
      // Picking one stores it and paints the stack.
      await ui.page.selectOption("#set-fontUi", "Iosevka");
      const stack = await ui.page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim());
      expect(stack.startsWith('"Iosevka"') || stack.startsWith("Iosevka")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
