// Command blocks (#2), driven through the real terminal UI on harness.js's
// fake backend: OSC 133 output arrives as pty bytes, and the chips, the
// sticky header, selection, folds and the block keys are checked on the page.
// The arithmetic is pinned by ui/test/blocks.test.js; this is the wiring —
// and the one rule worth a browser: "Send to agent" pastes into the agent's
// pane alone, even with the tab broadcasting and the agent a target.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One command, the zsh way: A prompt B typed-command, C, output, D;exit,
// and the next prompt.
const OSC = (s) => `\x1b]133;${s}\x07`;
const block = (cmd, lines, exit) =>
  `${OSC("A")}$ ${OSC("B")}${cmd}\r\n${OSC("C")}${lines.map((l) => `${l}\r\n`).join("")}${OSC(`D;${exit}`)}`;
const prompt = `${OSC("A")}$ ${OSC("B")}`;

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  const writes = () => ui.backend.callsOf("pty_write");
  await ui.page.click(".term-split");
  return { ...ui, ids, out, writes };
}

const count = (ui, sel) => ui.page.evaluate((s) => document.querySelectorAll(s).length, sel);
const text = (ui, sel) => ui.page.evaluate((s) => document.querySelector(s)?.textContent ?? null, sel);

describe.skipIf(!ready)("command blocks", () => {
  test("chips, selection, fold, ⎋ and copy on the block keys", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      ui.out(a, block("git pull", ["Already up to date."], 0));
      ui.out(a, block("bun test x.test.js", ["✗ resizes", "1 fail"], 1));
      ui.out(a, prompt);
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-chip-host .blk-chip").length === 2);
      const chips = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".blk-chip-host .blk-chip")].map((c) => [c.className, c.textContent]));
      expect(chips.map(([c]) => c).sort()).toEqual(["blk-chip err", "blk-chip ok"]);
      expect(chips.find(([c]) => c.endsWith("err"))[1]).toMatch(/^✗ 1 · \d/);
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-sep").length === 1); // over the second block

      // ⇧⌘↑ selects the newest block; again, the one before.
      await ui.page.keyboard.press("Meta+Shift+ArrowUp");
      await ui.page.waitForSelector(".blk-sel");
      // ⌘. folds the selected block's output: a cover over its two rows.
      await ui.page.keyboard.press("Meta+Period");
      await ui.page.waitForSelector(".blk-fold");
      expect(await text(ui, ".blk-fold-label")).toBe("▸ 2 lines folded");
      await ui.page.keyboard.press("Meta+Period");
      await ui.page.waitForFunction(() => !document.querySelector(".blk-fold"));

      // ⌘⇧C copies the selected block's output and says so.
      await ui.page.keyboard.press("Meta+Shift+C");
      await ui.page.waitForFunction(() =>
        [...document.querySelectorAll(".toast")].some((t) => t.textContent === "Copied 2 lines of output"));

      // ⎋ lets go — and never reaches the shell.
      const w = ui.writes().length;
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".blk-sel"));
      await sleep(150);
      expect(ui.writes().slice(w).map((x) => x.data)).toEqual([]);
      // Typing with nothing selected is just typing.
      await ui.page.keyboard.type("x");
      await sleep(150);
      expect(ui.writes().slice(w).map((x) => x.data)).toEqual(["x"]);

      // A chip click selects its block and opens the actions.
      await ui.page.click(".blk-chip.err");
      await ui.page.waitForSelector(".tree-menu");
      const rows = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".tree-menu button")].map((b) => b.textContent));
      expect(rows).toEqual(["Copy output (⌘⇧C)", "Copy command", "Open output in the editor",
        "Filter output… (⌥⌘F)", "Send to agent (⌘⇧↩)", "Collapse (⌘.)", "Rerun"]);
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-sel").length === 1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the sticky header names the command whose output is on top", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      const lines = Array.from({ length: 200 }, (_, i) => `row ${i}`);
      ui.out(a, block("seq 200", lines, 0));
      ui.out(a, prompt);
      const sticky = () => ui.page.evaluate(() => {
        const s = document.querySelector(".blk-sticky");
        return s && !s.hidden ? [s.querySelector(".blk-sticky-cmd").textContent,
          s.querySelector(".blk-chip").textContent, s.querySelector(".blk-sticky-note").textContent] : null;
      });
      // At the live bottom the screen's top row is deep in the output, the
      // command long gone above: pinned.
      await ui.page.waitForFunction(() => document.querySelector(".blk-sticky")?.hidden === false);
      const [cmd, chip, note] = await sticky();
      expect(cmd).toBe("❯ seq 200");
      expect(chip).toMatch(/^✓ 0/);
      expect(note).toMatch(/^scrolled \d+ lines$/);
      // ⌘↑ jumps to the prompt: the command row is on screen, nothing to pin.
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.waitForFunction(() => document.querySelector(".blk-sticky")?.hidden === true);
      // A wheel down into the output pins it again.
      const box = await ui.page.locator(".term-split").boundingBox();
      await ui.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await ui.page.mouse.wheel(0, 300);
      await ui.page.waitForFunction(() => document.querySelector(".blk-sticky")?.hidden === false);
      expect((await sticky())[0]).toBe("❯ seq 200");
      // Clicking it goes back to the command (and selects the block).
      await ui.page.click(".blk-sticky");
      await ui.page.waitForFunction(() => document.querySelector(".blk-sticky")?.hidden === true);
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-sel").length === 1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Send to agent pastes the fenced block into the agent's pane only, even mid-broadcast", async () => {
    const ui = await boot();
    try {
      await ui.page.keyboard.press("Meta+d");
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 2);
      const [shell, agent] = ui.ids();
      // The second split is Claude Code: its title says so, and it brackets
      // pastes (DECSET 2004), as the real TUI does.
      ui.out(agent, "\x1b]0;✳ Claude Code\x07\x1b[?2004h");
      ui.out(shell, block("bun test x.test.js", ["✗ resizes", "1 fail"], 1));
      ui.out(shell, prompt);
      await ui.page.waitForSelector(".term-tab.active .term-split >> nth=0 >> .blk-chip.err");

      // Broadcast, with the agent ⌘-clicked in: if the paste into it were
      // read as typing, it would fan back out to the shell.
      await ui.page.click(".term-tab.active .term-split >> nth=0");
      await ui.page.keyboard.press("Meta+Shift+I");
      await ui.page.click(".term-tab.active .term-split >> nth=1", { modifiers: ["Meta"] });
      await ui.page.waitForFunction(() =>
        document.querySelector(".cast-banner-text")?.textContent === "Broadcasting to 2 of 2 panes");

      const w = ui.writes().length;
      await ui.page.keyboard.press("Meta+Shift+Enter");
      await sleep(400);
      const sent = ui.writes().slice(w);
      expect(sent.map((x) => x.termId)).toEqual([agent]);
      expect(sent[0].data).toBe(
        "\x1b[200~I ran this in the terminal (exit 1):\r\r```console\r$ bun test x.test.js\r✗ resizes\r1 fail\r```\x1b[201~");
      // No paste dialog: the agent brackets, so the gate let it through.
      expect(await count(ui, ".paste-modal")).toBe(0);
      // The agent's split has the caret now — the question is the user's.
      expect(await ui.page.evaluate(() =>
        document.querySelectorAll(".term-tab.active .term-split")[1].classList.contains("focused"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌥⌘F filters a block's output into a panel; a picked line selects the block, ⎋ goes home", async () => {
    const ui = await boot();
    try {
      const [a] = ui.ids();
      ui.out(a, block("cargo test", ["test a ... ok", "test b ... FAILED", "test c ... ok", "test result: FAILED"], 101));
      ui.out(a, prompt);
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-chip-host .blk-chip").length === 1);
      await ui.page.keyboard.press("Meta+Alt+KeyF");
      await ui.page.waitForSelector(".blk-filter");
      expect(await text(ui, ".blk-filter-cmd")).toBe("❯ cargo test");
      expect(await ui.page.evaluate(() => document.activeElement?.className)).toBe("blk-filter-input");
      const w = ui.writes().length;
      await ui.page.keyboard.type("failed");
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-filter-row").length === 2);
      expect(await text(ui, ".blk-filter-count")).toBe("2 of 4 lines");
      expect(await ui.page.evaluate(() =>
        [...document.querySelectorAll(".blk-filter-row mark")].map((m) => m.textContent))).toEqual(["FAILED", "FAILED"]);
      // Invert: grep -v.
      await ui.page.click('.blk-filter-btn[title^="Invert"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".blk-filter-row").length === 2
        && document.querySelector(".blk-filter-row .blk-filter-text")?.textContent === "test a ... ok");
      // ↵ on a line selects its block.
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".blk-sel");
      // Nothing typed into the panel reached the shell.
      expect(ui.writes().length).toBe(w);
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".blk-filter"));
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"))).toBe(true);
      // The block's menu has the row too.
      await ui.page.click(".blk-chip.err");
      await ui.page.waitForSelector(".tree-menu");
      await ui.page.evaluate(() => [...document.querySelectorAll(".tree-menu button")]
        .find((b) => b.textContent.startsWith("Filter output")).click());
      await ui.page.waitForSelector(".blk-filter");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
