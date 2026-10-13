// The panels (ui/src/panels.js), through the real UI on harness.js's fake
// backend: shells and files share one panel's tab row; ⌘\ and a drag send a
// tab to a new panel, which takes the next fixed slot (2 right of 1, 3 full
// width along the bottom, 4 right of 3); the focused panel wears the accent
// edge and the others dim; a shell running Claude Code wears its icon and
// name; closing a panel closes its tabs and the later panels shift up.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";
const FILES = { [`${ROOT}/a.js`]: "export const a = 1;\n", [`${ROOT}/b.md`]: "# b\n" };

async function boot() {
  // termId -> foreground command, as tmux's list-windows will report it.
  const running = new Map();
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fs_read_text", ({ path, withHash }) => {
      if (!(path in FILES)) throw `No such file or directory: ${path}`;
      return withHash ? { text: FILES[path], hash: "h" } : FILES[path];
    });
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("tmux_probe", () => ({ available: true, path: "/opt/homebrew/bin/tmux", version: "3.7c",
      socket: "hut", too_old: false, install_hint: "" }));
    // One row per spawned shell, in LIST_FORMAT: id, identity, project,
    // pane_dead, command, cwd.
    b.on("tmux_list", () => b.callsOf("pty_spawn")
      .map((s, i) => `@${i}\thut_${s.termId}\tproj\t0\t${running.get(s.termId) ?? "zsh"}\t${ROOT}`)
      .join("\n"));
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  ui.running = running;
  ui.spawns = () => ui.backend.callsOf("pty_spawn").map((s) => s.termId);
  /// Every visible panel: its slot rect, its tabs and which is in front.
  ui.panels = () => ui.page.evaluate(() => [...document.querySelectorAll(".panel:not([hidden])")].map((f) => {
    const r = f.getBoundingClientRect();
    return {
      x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height),
      focus: f.classList.contains("focus"),
      tabs: [...f.querySelectorAll(".pane-tab")].map((t) => ({
        kind: t.dataset.tab.split(":")[0],
        name: t.querySelector(".tab-name").textContent,
        front: t.getAttribute("aria-selected") === "true",
      })),
    };
  }));
  /// Open a file the way the tree does: into the editor, then bring it forward.
  ui.open = (path) => ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  ui.until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return !!(await fn());
  };
  return ui;
}

describe.skipIf(!ready)("panels", () => {
  test("mixed tabs, fixed slots, focus, an agent's icon, and closing a panel", async () => {
    const ui = await boot();
    try {
      // One panel, one shell.
      let ps = await ui.panels();
      expect(ps.length).toBe(1);
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["term"]);

      // A file opens beside the shell, in the same panel, in front.
      await ui.open(`${ROOT}/a.js`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 2)).toBe(true);
      ps = await ui.panels();
      expect(ps.length).toBe(1);
      expect(ps[0].tabs.map((t) => [t.kind, t.front])).toEqual([["term", false], ["editor", true]]);
      expect(await ui.page.evaluate(() => document.getElementById("editor-pane").classList.contains("shown"))).toBe(true);

      // ⌘\ with the caret in the editor: the editor takes slot 2, on the right.
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      ps = await ui.panels();
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["term"]);
      expect(ps[1].tabs.map((t) => t.kind)).toEqual(["editor"]);
      expect(ps[1].y).toBe(ps[0].y);
      expect(ps[1].x).toBeGreaterThan(ps[0].x + ps[0].w);
      expect(ps[1].focus).toBe(true);

      // Back in panel 1: ⌘T is a new shell there, and ⌘\ sends it to slot 3,
      // full width along the bottom.
      await ui.page.click(".term-tab.shown .term-split");
      expect(await ui.until(async () => (await ui.panels())[0].focus)).toBe(true);
      await ui.page.keyboard.press("Meta+t");
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 2)).toBe(true);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 2);
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await ui.panels()).length === 3)).toBe(true);
      ps = await ui.panels();
      expect(ps[2].y).toBeGreaterThan(ps[0].y + ps[0].h);
      expect(ps[2].x).toBe(ps[0].x);
      expect(ps[2].w).toBeGreaterThan(ps[0].w + ps[1].w);
      expect(ps[2].focus).toBe(true);
      // The shells not in the focused panel are dimmed; the focused one isn't.
      const dims = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".term-tab.shown")].map((h) => h.classList.contains("dim")));
      expect(dims.sort()).toEqual([false, true]);

      // The first shell starts Claude Code: its tab takes the agent's name.
      ui.running.set(ui.spawns()[0], "claude");
      expect(await ui.until(async () =>
        (await ui.panels())[0].tabs[0].name === "Claude Code", 8000)).toBe(true);

      // Closing panel 2 (the editor) closes its tab; panel 3 moves up into
      // the right-hand slot.
      await ui.page.click(".panel[data-i='1'] .panel-close");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      ps = await ui.panels();
      expect(ps.map((p) => p.tabs.map((t) => t.kind))).toEqual([["term"], ["term"]]);
      expect(ps[1].y).toBe(ps[0].y);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("dragging a tab to the next slot opens a panel there; dragging it back closes it", async () => {
    const ui = await boot();
    try {
      await ui.open(`${ROOT}/b.md`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 2)).toBe(true);
      const drag = async (from, to) => {
        const a = await ui.page.locator(from).boundingBox();
        await ui.page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
        await ui.page.mouse.down();
        await ui.page.mouse.move(a.x + a.width / 2 + 20, a.y + a.height / 2 + 10, { steps: 3 });
        await ui.page.mouse.move(to.x, to.y, { steps: 6 });
        await ui.page.mouse.up();
      };
      // The shell's tab, dragged into the right-hand part of panel 1: a new
      // panel in slot 2.
      const p1 = await ui.page.locator(".panel[data-i='0']").boundingBox();
      await drag(".panel[data-i='0'] .pane-tab[data-tab^='term:']", { x: p1.x + p1.width * 0.85, y: p1.y + p1.height / 2 });
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      let ps = await ui.panels();
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["editor"]);
      expect(ps[1].tabs.map((t) => t.kind)).toEqual(["term"]);
      // Dropped on panel 1's tab row, it goes home, and panel 2 closes with
      // nothing left in it.
      const row = await ui.page.locator(".panel[data-i='0'] .pane-tabs").boundingBox();
      await drag(".panel[data-i='1'] .pane-tab", { x: row.x + 4, y: row.y + row.height / 2 });
      expect(await ui.until(async () => (await ui.panels()).length === 1)).toBe(true);
      ps = await ui.panels();
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["term", "editor"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
