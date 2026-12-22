// One tab lifecycle for shells and files in the panels (terminals.js closeTab /
// restoreTabs, editor.js followWorkspace, main.js `panel-tabs`), through the
// real UI on harness.js's fake backend: a closed tab stays closed — the last
// shell too, across a reload — a workspace reopens with exactly the tabs it
// had, and an engine shows exactly when it holds tabs, so no file or shell
// sits open out of sight to reappear with the next one.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright, workspaceReady } from "./harness.js";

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

/// Boot on ROOT. `seed`: uistate keys written once before the first load
/// (not again on a reload), standing in for what an earlier version left.
async function boot(seed = null) {
  const init = seed
    ? [(s) => {
      if (window !== window.top || sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      const blob = JSON.parse(localStorage.getItem("termhut.ui.v1") || "{}");
      localStorage.setItem("termhut.ui.v1", JSON.stringify({ ...blob, ...s }));
    }, seed]
    : undefined;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }],
      activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fs_read_text", ({ path, withHash }) => {
      if (!(path in FILES)) throw `No such file or directory: ${path}`;
      return withHash ? { text: FILES[path], hash: "h" } : FILES[path];
    });
    b.on("fs_write_text", () => null);
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  }, init);
  ui.page.setDefaultTimeout(5000);
  ui.ready = () => workspaceReady(ui.page, ROOT);
  ui.xterms = () => ui.page.evaluate(() => document.querySelectorAll(".term-shell .xterm").length);
  ui.on = (name) => ui.page.evaluate((n) => document.body.dataset[n] === "on", name);
  /// The visible panels' tabs, as `kind:name`.
  ui.tabs = () => ui.page.evaluate(() => [...document.querySelectorAll(".panel:not([hidden]) .pane-tab")]
    .map((t) => `${t.dataset.tab.split(":")[0]}:${t.querySelector(".tab-name").textContent}`));
  ui.files = async () => (await ui.tabs()).filter((t) => t.startsWith("editor:")).map((t) => t.slice(7)).sort();
  ui.open = (path) => ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  /// Close every file the way a user does: ⌘⇧W in the editor, one by one.
  ui.closeFiles = async () => {
    for (let n = (await ui.files()).length; n > 0; n--) {
      await ui.page.click('.panel:not([hidden]) .pane-tab[data-tab^="editor:"]');
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Shift+W");
      await ui.until(async () => (await ui.files()).length === n - 1);
    }
  };
  ui.until = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await fn()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return !!(await fn());
  };
  ui.settle = () => new Promise((r) => setTimeout(r, 600));
  await ui.ready();
  return ui;
}

describe.skipIf(!ready)("tab lifecycle", () => {
  test("the last shell closes like any other and stays closed over a reload; ⌘T opens a fresh one", async () => {
    const ui = await boot();
    try {
      expect(await ui.until(async () => (await ui.xterms()) === 1)).toBe(true);
      await ui.page.click(".term-shell");
      await ui.page.keyboard.press("Meta+Shift+W");
      expect(await ui.until(async () => !(await ui.on("terminal")))).toBe(true);
      expect(await ui.until(() => ui.backend.callsOf("pty_kill").length === 1)).toBe(true);
      expect(await ui.xterms()).toBe(0);

      await ui.page.reload();
      await ui.ready();
      await ui.settle();
      expect(await ui.xterms()).toBe(0);
      expect(await ui.on("terminal")).toBe(false);
      expect(ui.backend.callsOf("pty_spawn").length).toBe(1);

      await ui.page.keyboard.press("Meta+T");
      expect(await ui.until(async () => (await ui.xterms()) === 1)).toBe(true);
      expect(ui.backend.callsOf("pty_spawn").length).toBe(2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("files closed stay closed: the next file opens alone, and a reload brings back exactly what was open", async () => {
    const ui = await boot();
    try {
      await ui.open(`${ROOT}/a.js`);
      await ui.open(`${ROOT}/b.md`);
      expect(await ui.until(async () => (await ui.files()).length === 2)).toBe(true);
      await ui.closeFiles();
      expect(await ui.until(async () => !(await ui.on("editor")))).toBe(true);

      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.files()).length === 1)).toBe(true);
      expect(await ui.files()).toEqual(["c.js"]);
      await ui.open(`${ROOT}/a.js`);
      expect(await ui.until(async () => (await ui.files()).length === 2)).toBe(true);

      // A reload: the same two files and the shell, nothing that was closed.
      await ui.page.reload();
      await ui.ready();
      expect(await ui.until(async () => (await ui.files()).length === 2)).toBe(true);
      await ui.settle();
      expect(await ui.files()).toEqual(["a.js", "c.js"]);
      expect(await ui.on("editor")).toBe(true);
      expect(await ui.xterms()).toBe(1);

      // Every file closed, then a reload: none comes back, the editor stays off.
      await ui.closeFiles();
      expect(await ui.until(async () => !(await ui.on("editor")))).toBe(true);
      await ui.page.reload();
      await ui.ready();
      await ui.settle();
      expect(await ui.files()).toEqual([]);
      expect(await ui.on("editor")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("files an older version kept behind an editor switched off show at launch", async () => {
    const ui = await boot({
      panels: { terminal: true, editor: false },
      panelsByRoot: { [ROOT]: { terminal: true, editor: false } },
      editorFiles: { [ROOT]: { file: `${ROOT}/a.js`, cursor: 0 } },
      editorOpen: { [ROOT]: [`${ROOT}/a.js`, `${ROOT}/b.md`] },
    });
    try {
      expect(await ui.until(async () => (await ui.files()).length === 2)).toBe(true);
      expect(await ui.on("editor")).toBe(true);
      // The next file joins what is on screen; nothing appears from nowhere.
      await ui.open(`${ROOT}/c.js`);
      expect(await ui.until(async () => (await ui.files()).length === 3)).toBe(true);
      expect(await ui.files()).toEqual(["a.js", "b.md", "c.js"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a workspace saved before editorOpen was kept reopens its front file alone", async () => {
    const ui = await boot({
      panelsByRoot: { [ROOT]: { terminal: true, editor: false } },
      editorFiles: { [ROOT]: { file: `${ROOT}/b.md`, cursor: 0 } },
    });
    try {
      expect(await ui.until(async () => (await ui.files()).length === 1)).toBe(true);
      expect(await ui.files()).toEqual(["b.md"]);
      expect(await ui.on("editor")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
