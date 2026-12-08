// The panels (ui/src/panels.js), through the real UI on harness.js's fake
// backend: shells and files share one panel's tab row; ⌘\ and a drag send a
// tab to a new panel beside its own, ⌘⇧D opens a new shell in a new panel
// below the focused one; the focused panel wears the accent edge and the
// others dim; a shell running Claude Code wears its icon and name; closing a
// panel closes its tabs and its neighbour takes the room; a terminal tab
// renames (#23) by double-click and by its right-click menu.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";
const FILES = {
  [`${ROOT}/a.js`]: "export const a = 1;\n",
  [`${ROOT}/b.md`]: "# b\n",
  [`${ROOT}/c.js`]: "let c = 3;\n",
};
const written = []; // fs_write_text calls, { path, contents }
let writeDelay = 0; // ms a write takes — a slow host

async function boot({ init, shells = 1 } = {}) {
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
    b.on("fs_write_text", async ({ path, contents }) => {
      if (writeDelay) await new Promise((r) => setTimeout(r, writeDelay));
      written.push({ path, contents });
      FILES[path] = contents;
      return null;
    });
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    // One row per spawned shell, in LIST_FORMAT: id (a holder's `@h<pid>`),
    // identity, project, pane_dead, command, cwd.
    b.on("pane_list", () => b.callsOf("pty_spawn")
      .map((s, i) => `@h${i}\thut_${s.termId}\tproj\t0\t${running.get(s.termId) ?? "zsh"}\t${ROOT}`)
      .join("\n"));
  }, init);
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction((n) => document.querySelectorAll(".term-shell .xterm").length === n, shells);
  ui.running = running;
  ui.spawns = () => ui.backend.callsOf("pty_spawn").map((s) => s.termId);
  /// Every visible panel: its rect, its tabs and which is in front.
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
  test("mixed tabs, panels right and below, focus, an agent's icon, and closing a panel", async () => {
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

      // ⌘\ with the caret in the editor: the editor moves to a new panel on
      // the right.
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      ps = await ui.panels();
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["term"]);
      expect(ps[1].tabs.map((t) => t.kind)).toEqual(["editor"]);
      expect(ps[1].y).toBe(ps[0].y);
      expect(ps[1].x).toBeGreaterThan(ps[0].x + ps[0].w);
      expect(ps[1].focus).toBe(true);

      // Back in panel 1: ⌘⇧D is a new shell in a new panel below it, which
      // takes half of panel 1's room and none of the editor's.
      await ui.page.click(".term-tab.shown .term-shell");
      expect(await ui.until(async () => (await ui.panels())[0].focus)).toBe(true);
      const top = ps[0];
      await ui.page.keyboard.press("Meta+Shift+KeyD");
      expect(await ui.until(async () => (await ui.panels()).length === 3)).toBe(true);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      ps = await ui.panels();
      expect(ps.map((p) => p.tabs.map((t) => t.kind))).toEqual([["term"], ["term"], ["editor"]]);
      expect(ps[1].y).toBeGreaterThan(ps[0].y + ps[0].h);
      expect(ps[1].x).toBe(ps[0].x);
      expect(ps[1].w).toBe(ps[0].w);
      expect(ps[0].h + ps[1].h).toBeLessThan(top.h);
      expect(ps[2].h).toBe(top.h);
      expect(ps[1].focus).toBe(true);
      // The shells not in the focused panel are dimmed; the focused one isn't.
      const dims = await ui.page.evaluate(() =>
        [...document.querySelectorAll(".term-tab.shown")].map((h) => h.classList.contains("dim")));
      expect(dims.sort()).toEqual([false, true]);

      // The first shell starts Claude Code: its tab takes the agent's name.
      ui.running.set(ui.spawns()[0], "claude");
      expect(await ui.until(async () =>
        (await ui.panels())[0].tabs[0].name === "Claude Code", 8000)).toBe(true);

      // Closing panel 3 (the editor) closes its tab; the two shells' panels
      // take the whole width, one above the other.
      await ui.page.click(".panel[data-i='2'] .panel-close");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      ps = await ui.panels();
      expect(ps.map((p) => p.tabs.map((t) => t.kind))).toEqual([["term"], ["term"]]);
      expect(ps[1].y).toBeGreaterThan(ps[0].y);
      expect(ps[1].w).toBeGreaterThan(top.w);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("two files side by side: each panel its own editor, typed into and saved on its own", async () => {
    const ui = await boot();
    const docs = () => ui.page.evaluate(() => [...document.querySelectorAll(".ed-group.shown")]
      .sort((x, y) => x.getBoundingClientRect().x - y.getBoundingClientRect().x)
      .map((g) => [...g.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n").trimEnd()));
    try {
      await ui.open(`${ROOT}/a.js`);
      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 3)).toBe(true);
      // c.js (in front, the caret in it) to a new panel: a.js comes back to
      // the front of panel 1, and both files are on screen at once.
      await ui.page.click(".ed-group.shown .cm-content");
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await docs()).length === 2)).toBe(true);
      expect(await docs()).toEqual(["export const a = 1;", "let c = 3;"]);
      let ps = await ui.panels();
      expect(ps.map((p) => p.tabs.filter((t) => t.front).map((t) => t.name))).toEqual([["a.js"], ["c.js"]]);

      // Typing in each lands in its own file, and each autosaves its own.
      const groups = ui.page.locator(".ed-group.shown .cm-content");
      const left = (await groups.nth(0).boundingBox()).x < (await groups.nth(1).boundingBox()).x ? 0 : 1;
      await groups.nth(1 - left).click();
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.keyboard.type("Hi ");
      await groups.nth(left).click();
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.keyboard.type("// ");
      expect(await docs()).toEqual(["// export const a = 1;", "Hi let c = 3;"]);
      expect(await ui.until(() => written.length >= 2, 4000)).toBe(true);
      const last = (p) => written.filter((w) => w.path === `${ROOT}/${p}`).at(-1)?.contents;
      expect(last("a.js")).toBe("// export const a = 1;\n");
      expect(last("c.js")).toBe("Hi let c = 3;\n");

      // The focused panel is the one typed in last; the other dims.
      ps = await ui.panels();
      const edPanels = ps.filter((p) => p.tabs.some((t) => t.kind === "editor"));
      expect(edPanels.map((p) => p.focus)).toEqual([true, false]);
      expect(await ui.page.evaluate(() =>
        [...document.querySelectorAll(".ed-group.shown")].map((g) => g.classList.contains("dim")).sort())).toEqual([false, true]);

      // Focus is in panel 1 (a.js); a click on panel 2's tab puts the caret
      // in c.js, so typing edits c.js.
      await ui.page.click(".panel[data-i='1'] .pane-tab[data-tab^='editor:']");
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.keyboard.type("Z");
      expect(await docs()).toEqual(["// export const a = 1;", "ZHi let c = 3;"]);

      // Closing panel 2 closes c.js; one editor is left, showing a.js.
      await ui.page.click(".panel[data-i='1'] .panel-close");
      expect(await ui.until(async () => (await ui.panels()).length === 1)).toBe(true);
      expect(await ui.until(async () => (await docs()).length === 1)).toBe(true);
      expect(await docs()).toEqual(["// export const a = 1;"]);
      expect((await ui.panels())[0].tabs.map((t) => t.name).filter((n) => n === "c.js")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file moved mid-edit keeps its typing and saves it once, to itself; a change on disk reloads it where it is", async () => {
    const ui = await boot();
    written.length = 0;
    FILES[`${ROOT}/a.js`] = "export const a = 1;\n";
    FILES[`${ROOT}/c.js`] = "let c = 3;\n";
    const docs = () => ui.page.evaluate(() => [...document.querySelectorAll(".ed-group.shown")]
      .sort((x, y) => x.getBoundingClientRect().x - y.getBoundingClientRect().x)
      .map((g) => [...g.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n").trimEnd()));
    try {
      await ui.open(`${ROOT}/a.js`);
      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 3)).toBe(true);
      // Type into c.js and move it inside the autosave's debounce.
      await ui.page.click(".ed-group.shown .cm-content");
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.keyboard.type("moved ");
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await docs()).length === 2)).toBe(true);
      expect(await docs()).toEqual(["export const a = 1;", "moved let c = 3;"]);
      await ui.page.waitForTimeout(1500); // past any debounce
      // Exactly the typed text, to c.js; a.js and nothing blank written anywhere.
      expect(written.filter((w) => w.path.endsWith("/c.js")).map((w) => w.contents)).toEqual(["moved let c = 3;\n"]);
      expect(written.filter((w) => !w.path.endsWith("/c.js"))).toEqual([]);

      // c.js changes on disk while clean, in panel 2: it reloads there, and
      // panel 1's a.js is untouched. Past the 2s own-write window first —
      // inside it a change is taken for the echo of our save.
      await ui.page.waitForTimeout(1000);
      FILES[`${ROOT}/c.js`] = "let c = 4;\n";
      await ui.backend.emit("fs://file-changed", { paths: [`${ROOT}/c.js`] });
      expect(await ui.until(async () => (await docs())[1] === "let c = 4;", 4000)).toBe(true);
      expect((await docs())[0]).toBe("export const a = 1;");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file moved while its save is in flight keeps what was typed since, and saves it", async () => {
    const ui = await boot();
    written.length = 0;
    FILES[`${ROOT}/a.js`] = "export const a = 1;\n";
    FILES[`${ROOT}/c.js`] = "let c = 3;\n";
    writeDelay = 700;
    try {
      await ui.open(`${ROOT}/a.js`);
      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 3)).toBe(true);
      await ui.page.click(".ed-group.shown .cm-content");
      await ui.page.keyboard.press("Meta+ArrowUp");
      await ui.page.keyboard.type("one ");
      await ui.page.waitForTimeout(1000); // the autosave fires; its write is slow
      await ui.page.keyboard.type("two ");
      await ui.page.keyboard.press("Meta+Backslash"); // moved mid-write
      expect(await ui.until(() => FILES[`${ROOT}/c.js`] === "one two let c = 3;\n", 6000)).toBe(true);
      // Nothing blank, nothing to the wrong file, and the tab ends clean.
      expect(written.every((w) => w.path.endsWith("/c.js") && w.contents.includes("let c = 3;"))).toBe(true);
      expect(await ui.until(async () => !(await ui.page.evaluate(() =>
        document.querySelector('.pane-tab[data-tab^="editor:"][aria-selected="true"]')?.classList.contains("dirty"))))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      writeDelay = 0;
      await ui.close();
    }
  }, T);

  test("dragging a tab to a panel's edge opens a panel there; dragging it back closes it", async () => {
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
      // The shell's tab, dragged onto the right edge of panel 1: a new panel
      // on the right.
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

  test("⌘1…9 jump to the focused panel's tabs, and the titlebar has no More… menu", async () => {
    const ui = await boot();
    try {
      expect(await ui.page.locator("#more-btn").count()).toBe(0);
      await ui.open(`${ROOT}/a.js`);
      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 3)).toBe(true);
      const front = async () => (await ui.panels()).map((p) => p.tabs.findIndex((t) => t.front));
      await ui.page.keyboard.press("Meta+1");
      expect(await ui.until(async () => (await front())[0] === 0)).toBe(true);
      await ui.page.keyboard.press("Meta+2");
      expect(await ui.until(async () => (await front())[0] === 1)).toBe(true);
      // Past the end is the last tab.
      await ui.page.keyboard.press("Meta+9");
      expect(await ui.until(async () => (await front())[0] === 2)).toBe(true);
      // Split the front file into panel 2 and focus it: ⌘1 is that panel's
      // first tab, and panel 1 is left as it was.
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Backslash");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      await ui.page.keyboard.press("Meta+1");
      expect(await ui.until(async () => (await front())[1] === 0)).toBe(true);
      const before = (await front())[0];
      await ui.page.keyboard.press("Meta+2"); // only one tab here: stays on it
      expect((await front())[1]).toBe(0);
      expect((await front())[0]).toBe(before);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a terminal tab renames: a pinned name holds through OSC titles, a prefix follows them, empty resets (#23)", async () => {
    const ui = await boot();
    try {
      const enc = (s) => [...new TextEncoder().encode(s)];
      const osc = (s) => ui.backend.emit(`pty://output/${ui.spawns()[0]}`, { gen: 1, bytes: enc(`\x1b]0;${s}\x07`) });
      const name = async () => (await ui.panels())[0].tabs[0].name;
      const tab = ".panel .pane-tab[data-tab^='term:']";
      const stored = () => ui.page.evaluate(async () =>
        Object.values((await import("/src/uistate.js")).getUiState().termTabLabels ?? {})[0] ?? null);
      osc("zsh");
      expect(await ui.until(async () => (await name()) === "zsh")).toBe(true);

      // Double-click: type a name, Enter. The shell re-titling doesn't move it.
      await ui.page.dblclick(tab);
      await ui.page.keyboard.press("Meta+a");
      await ui.page.keyboard.type("db");
      await ui.page.keyboard.press("Enter");
      expect(await ui.until(async () => (await name()) === "db")).toBe(true);
      osc("vim notes.md");
      await new Promise((r) => setTimeout(r, 200));
      expect(await name()).toBe("db");
      expect(await stored()).toEqual([{ m: "name", t: "db" }]);

      // Right-click ▸ prefix: worn ahead of the live title, and follows it.
      await ui.page.click(tab, { button: "right" });
      await ui.page.waitForSelector(".tree-menu");
      await ui.page.click(".tree-menu button:has-text('Set a prefix on the tab')");
      await ui.page.keyboard.type("prod");
      await ui.page.keyboard.press("Enter");
      expect(await ui.until(async () => (await name()) === "prod: vim notes.md")).toBe(true);
      osc("ssh db-01");
      expect(await ui.until(async () => (await name()) === "prod: ssh db-01")).toBe(true);
      expect(await stored()).toEqual([{ m: "prefix", t: "prod" }]);

      // Emptying the field is the reset: back to the automatic title.
      await ui.page.click(tab, { button: "right" });
      await ui.page.waitForSelector(".tree-menu");
      await ui.page.click(".tree-menu button:has-text('Set a prefix on the tab')");
      await ui.page.keyboard.press("Backspace");
      await ui.page.keyboard.press("Enter");
      expect(await ui.until(async () => (await name()) === "ssh db-01")).toBe(true);
      expect(await stored()).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("tabs are a fixed width; a full row scrolls sideways, shading the edges with more tabs", async () => {
    const ui = await boot();
    try {
      await ui.page.click(".term-tab.shown .term-shell");
      for (let i = 0; i < 11; i++) await ui.page.keyboard.press("Meta+t");
      expect(await ui.until(async () => (await ui.panels())[0].tabs.length === 12)).toBe(true);
      const strip = () => ui.page.evaluate(() => {
        const s = document.querySelector(".panel .pane-tabs");
        const b = s.getBoundingClientRect();
        const tabs = [...s.querySelectorAll(".pane-tab")];
        const a = s.querySelector(".pane-tab.active").getBoundingClientRect();
        return {
          widths: [...new Set(tabs.map((t) => Math.round(t.getBoundingClientRect().width)))],
          over: s.scrollWidth > s.clientWidth, scroll: s.scrollLeft,
          left: s.classList.contains("more-left"), right: s.classList.contains("more-right"),
          activeIn: a.left >= b.left - 1 && a.right <= b.right + 1,
          bar: s.offsetHeight - s.clientHeight,
        };
      });
      // Every tab the same width, the row overflows with no scrollbar, and
      // the newest (front, last) tab has been scrolled into view.
      let st = await strip();
      expect(st.widths.length).toBe(1);
      expect(st.over).toBe(true);
      expect(st.bar).toBe(0);
      expect(st.activeIn).toBe(true);
      expect(await ui.until(async () => { const s = await strip(); return s.left && !s.right; })).toBe(true);
      // ⌘1 fronts the first tab: back to the start, shade on the right only.
      await ui.page.keyboard.press("Meta+1");
      expect(await ui.until(async () => { const s = await strip(); return s.scroll === 0 && !s.left && s.right; })).toBe(true);
      // A vertical wheel over the row scrolls it sideways.
      const box = await ui.page.locator(".panel .pane-tabs").first().boundingBox();
      await ui.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await ui.page.mouse.wheel(0, 120);
      expect(await ui.until(async () => { const s = await strip(); return s.scroll > 0 && s.left; })).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("panels nest right and below, their dividers drag, ⌘⌥ arrows go between them, and they come back after a restart", async () => {
    let ui = await boot();
    try {
      // ⌘D: a second shell in a panel on the right; ⌘⇧D there: a third below it.
      await ui.page.keyboard.press("Meta+d");
      expect(await ui.until(async () => (await ui.panels()).length === 2)).toBe(true);
      await ui.page.keyboard.press("Meta+Shift+KeyD");
      expect(await ui.until(async () => (await ui.panels()).length === 3)).toBe(true);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 3);
      const shape = () => ui.page.evaluate(async () => {
        const t = (await import("/src/panels.js")).panelsSnapshot().tree;
        const strip = (n) => (n.panel ? "p" : { dir: n.dir, ratio: Math.round(n.ratio * 100) / 100, a: strip(n.a), b: strip(n.b) });
        return strip(t);
      });
      expect(await shape()).toEqual({ dir: "row", ratio: 0.5, a: "p", b: { dir: "col", ratio: 0.5, a: "p", b: "p" } });
      let ps = await ui.panels();
      expect(ps[2].focus).toBe(true);
      expect(ps[1].x).toBe(ps[2].x);
      expect(ps[2].y).toBeGreaterThan(ps[1].y + ps[1].h);
      expect(ps[0].h).toBeGreaterThan(ps[1].h + ps[2].h);

      // ⌘⌥↑ from the bottom right goes up to the top right, ⌘⌥← over to the
      // left, ⌘⌥→ back to the right column.
      await ui.page.keyboard.press("Meta+Alt+ArrowUp");
      expect(await ui.until(async () => (await ui.panels())[1].focus)).toBe(true);
      await ui.page.keyboard.press("Meta+Alt+ArrowLeft");
      expect(await ui.until(async () => (await ui.panels())[0].focus)).toBe(true);
      await ui.page.keyboard.press("Meta+Alt+ArrowRight");
      expect(await ui.until(async () => !(await ui.panels())[0].focus)).toBe(true);

      // The divider between the left panel and the column drags.
      const g = await ui.page.locator(".panel-gutter.v:not([hidden])").first().boundingBox();
      const grid = await ui.page.locator(".panel-grid").boundingBox();
      await ui.page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
      await ui.page.mouse.down();
      await ui.page.mouse.move(grid.x + grid.width * 0.3, g.y + g.height / 2, { steps: 5 });
      await ui.page.mouse.up();
      expect((await shape()).ratio).toBeLessThan(0.35);
      ps = await ui.panels();
      expect(ps[1].w).toBeGreaterThan(ps[0].w);
      expect(ui.errors).toEqual([]);

      // A restart brings the same panels back, each shell in its own.
      await new Promise((r) => setTimeout(r, 400)); // the save is debounced
      const saved = await ui.page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
      const keys = ui.spawns();
      await ui.close();
      ui = await boot({ init: [(st) => { for (const [k, v] of Object.entries(st)) localStorage.setItem(k, v); }, saved], shells: 3 });
      expect(await ui.until(async () => (await ui.panels()).length === 3)).toBe(true);
      const again = await shape();
      expect(again.b).toEqual({ dir: "col", ratio: 0.5, a: "p", b: "p" });
      expect(again.ratio).toBeLessThan(0.35);
      expect(await ui.until(() => ui.spawns().length === 3)).toBe(true);
      expect(ui.spawns().sort()).toEqual(keys.sort());
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tab saved while tabs could split comes back as a tab per shell", async () => {
    const blob = JSON.stringify({
      termSplits: { [ROOT]: [{ d: "row", r: 0.3, a: "sh_aaaaaa1", b: { d: "col", r: 0.5, a: "sh_bbbbbb2", b: "sh_cccccc3" } }] },
      termTabLabels: { [ROOT]: [{ m: "name", t: "dev" }] },
    });
    const ui = await boot({ init: [(b) => localStorage.setItem("termhut.ui.v1", b), blob], shells: 3 });
    try {
      expect(await ui.until(() => ui.spawns().length === 3)).toBe(true);
      expect(ui.spawns().sort()).toEqual(["sh_aaaaaa1", "sh_bbbbbb2", "sh_cccccc3"]);
      const ps = await ui.panels();
      expect(ps.length).toBe(1);
      expect(ps[0].tabs.map((t) => t.kind)).toEqual(["term", "term", "term"]);
      expect(ps[0].tabs[0].name).toBe("dev");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
