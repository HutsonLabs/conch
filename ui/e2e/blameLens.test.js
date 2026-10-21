// The blame lens (editor.js, #60) on the caret's line must never move the
// caret. The drawn cursor is measured with coordsAtPos(head, assoc || 1), so
// at the end of the line it can be measured against the lens widget that
// sits there instead of the last character; while the lens had a left margin
// the caret was drawn that margin past the text, and flipped back and forth
// as assoc changed between keystrokes. Typing at the end of a lensed line
// must keep the caret on the text's end, and a long lens must not wrap the
// line under it.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/site";
const F = `${ROOT}/src/main.js`;
const SRC = ["const a = 1;", "function hello() {", "  return a;", "}", ""].join("\n");
const BLAME = {
  hash: "abc1234def", shortHash: "abc1234", author: "Someone With A Long Name",
  date: Math.floor(Date.now() / 1000) - 86400 * 3, subject: "a fairly long commit subject so the lens is wide",
  isUncommitted: false,
};

async function boot() {
  const files = new Map([[F, SRC]]);
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("pty_spawn", () => 1);
    b.on("git_status", () => ({ branch: "main", dirty: false, op: null }));
    b.on("git_blame_line", () => BLAME);
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fs_read_text", ({ path }) => {
      const text = files.get(path);
      if (text === undefined) throw `No such file or directory: ${path}`;
      return text;
    });
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  ui.backend.emit("git://status", { root: ROOT, snapshot: { branch: "main", entries: [] } });
  await ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, F);
  await ui.page.waitForSelector("#editor-host .cm-content");
  return ui;
}

/// Two animation frames: CodeMirror draws the caret in a measure pass on the
/// frame after the keystroke, which a fixed sleep can beat on a busy or
/// throttled runner (the spacer runner under launchd read it a character
/// behind).
const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

/// The drawn caret's x against the right edge of the line's last character.
const caretVsText = (page, line) => page.evaluate((n) => {
  const ln = document.querySelectorAll("#editor-host .cm-line")[n - 1];
  const walker = document.createTreeWalker(ln, NodeFilter.SHOW_TEXT, {
    acceptNode: (t) => (t.parentElement.closest(".cm-blame") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  let last = null;
  for (let t = walker.nextNode(); t; t = walker.nextNode()) if (t.length) last = t;
  const r = document.createRange();
  r.setStart(last, last.length - 1);
  r.setEnd(last, last.length);
  const text = r.getBoundingClientRect();
  const cur = document.querySelector("#editor-host .cm-cursor-primary").getBoundingClientRect();
  return { textRight: text.right, textTop: text.top, caretLeft: cur.left, caretTop: cur.top };
}, line);

describe.skipIf(!ready)("blame lens", () => {
  test("typing at the end of a lensed line keeps the caret on the text", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#editor-host .cm-line >> nth=1");
      await ui.page.keyboard.press("End");
      await ui.page.waitForSelector("#editor-host .cm-blame-text");
      for (const ch of "xyz;") {
        await ui.page.keyboard.type(ch);
        await settle(ui.page);
        const m = await caretVsText(ui.page, 2);
        expect(Math.abs(m.caretLeft - m.textRight)).toBeLessThan(2);
        expect(Math.abs(m.caretTop - m.textTop)).toBeLessThan(4);
      }
      // The lens is still there, on the line and clear of the code.
      expect(await ui.page.locator("#editor-host .cm-blame").count()).toBe(1);
      const m = await caretVsText(ui.page, 2);
      const lens = await ui.page.locator("#editor-host .cm-blame-text").boundingBox();
      expect(lens.x - m.textRight).toBeGreaterThan(20);
      expect(lens.width).toBeGreaterThan(100);
      expect(Math.abs(lens.y - m.textTop)).toBeLessThan(4);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a long lens doesn't wrap the line or carry the caret down", async () => {
    const ui = await boot(); // editorWrap is on by default
    try {
      await ui.page.setViewportSize({ width: 700, height: 600 });
      await ui.page.click("#editor-host .cm-line >> nth=1");
      await ui.page.keyboard.press("End");
      await ui.page.waitForSelector("#editor-host .cm-blame-text");
      const lineH = await ui.page.evaluate(() => document.querySelectorAll("#editor-host .cm-line")[0].getBoundingClientRect().height);
      for (const ch of "ab") {
        await ui.page.keyboard.type(ch);
        await settle(ui.page);
        const m = await caretVsText(ui.page, 2);
        expect(Math.abs(m.caretLeft - m.textRight)).toBeLessThan(2);
        expect(Math.abs(m.caretTop - m.textTop)).toBeLessThan(4);
      }
      const h = await ui.page.evaluate(() => document.querySelectorAll("#editor-host .cm-line")[1].getBoundingClientRect().height);
      expect(h).toBeLessThan(lineH * 1.5);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
