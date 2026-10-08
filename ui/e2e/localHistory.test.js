// The file timeline (⌘⌥Y, localHistoryUi.js) end to end against harness.js's
// fake backend: a file with three earlier versions (yesterday's save, an
// agent's turn, a change on disk) opens in the editor, ⌘⌥Y lists them by day
// and starts on the newest version that differs from the buffer, one hunk
// of the agent's version goes back on its own, a whole older version goes
// back with ↩, each restore is recorded by its own save and shows at the
// top of the list, ⌘Z in the editor still undoes it, and a restore whose
// save fails leaves no entry behind.
//
// fakeHistory keeps the versions in memory; nothing touches ~/.term-hut.
import { test, expect, describe } from "bun:test";
import { browserPath, fakeHistory, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/site";
const F = `${ROOT}/layout.js`;

const lines = (edit = {}) =>
  Array.from({ length: 20 }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
const V1 = lines();
const AGENT = lines({ 3: "line 3 agent", 18: "line 18 agent" });
const NOW = lines({ 3: "line 3 sed", 18: "line 18 sed" });

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot() {
  const files = new Map([[F, NOW]]);
  let hist;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1" }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    hist = fakeHistory(b, files);
  });
  const day = 86_400_000;
  hist.seed(F, V1, { origin: "saved", ts: Date.now() - day });
  hist.seed(F, AGENT, { origin: "agent", ts: Date.now() - 2000, agent: "ag_m1kv38q2h4", turn: 4, summary: "inline the resize observer", added: 2, deleted: 2 });
  hist.seed(F, NOW, { origin: "external", ts: Date.now() - 1000, added: 2, deleted: 2 });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.getElementById("editor-host"));
  await ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, F);
  ui.doc = () => ui.page.evaluate(async () => (await import("/src/editor.js")).activeEditorView()?.state.doc.toString() ?? null);
  expect(await until(async () => (await ui.doc()) === NOW)).toBe(true);
  /// "09:31" as the page writes `ts` (its time zone needn't be this process's).
  ui.hhmm = (ts) => ui.page.evaluate(async (t) => (await import("/src/localHistory.js")).clock(t), ts);
  ui.files = files;
  ui.hist = hist;
  ui.rows = () => ui.page.evaluate(() => [...document.querySelectorAll(".lh-list > div")].map((r) =>
    r.classList.contains("lh-day") ? `# ${r.textContent}` : `${r.classList.contains("on") ? "> " : ""}${r.querySelector(".lh-title")?.textContent ?? r.textContent}`));
  return ui;
}

describe.skipIf(!ready)("⌘⌥Y file timeline", () => {
  test("lists by day, restores a hunk and a whole version, each undoable", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Alt+KeyY");
      await ui.page.waitForSelector(".lh-modal .lh-ev");
      // Newest (the change on disk) is what the buffer holds: the agent's turn is picked.
      expect(await until(async () => (await ui.rows()).some((r) => r.startsWith("> agent")))).toBe(true);
      expect(await ui.rows()).toEqual([
        "current",
        "# Today",
        "external change",
        "> agent · turn 4 “inline the resize observer”",
        "# Yesterday",
        "you · saved",
      ]);
      expect(await ui.page.evaluate(() => document.querySelector(".lh-cmp-head").textContent))
        .toMatch(/^Compare agent turn 4 · \d\d:\d\d → current/);
      expect(await ui.page.evaluate(() => document.querySelector(".lh-usage").textContent))
        .toMatch(/^retention 30 days · .* of 256 MB · ~\/\.term-hut\/history\/$/);
      // Two hunks (line 3, line 18), word-shaded by diff.js.
      await ui.page.waitForSelector(".lh-diff .dhunk");
      expect(await ui.page.evaluate(() => document.querySelectorAll(".lh-diff .dhunk").length)).toBe(2);
      expect(await ui.page.evaluate(() => document.querySelectorAll(".lh-diff .dl .dw").length)).toBeGreaterThan(0);

      // Restore the first hunk only.
      await ui.page.click(".lh-diff .dhunk .dhunk-act");
      const mixed = lines({ 3: "line 3 agent", 18: "line 18 sed" });
      expect(await until(() => ui.files.get(F) === mixed)).toBe(true);
      expect(await ui.doc()).toBe(mixed);
      const rec = ui.backend.callsOf("history_record");
      expect(rec.length).toBe(1);
      expect(rec[0]).toMatchObject({ path: F, contents: mixed, conn: null });
      expect(rec[0].from).toBe(ui.hist.entries(F)[1].ts);
      // Announced, then recorded once, by its save, as a restore.
      expect(ui.hist.entries(F).map((e) => e.origin)).toEqual(["saved", "agent", "external", "restore"]);
      const at = await ui.hhmm(rec[0].from);
      expect(await until(async () => (await ui.rows())[2] === `restored part of ${at}`)).toBe(true);

      // ↓ to yesterday's save and ↩: the whole version goes back.
      await ui.page.keyboard.press("End");
      expect(await until(async () => (await ui.rows()).at(-1) === "> you · saved")).toBe(true);
      await ui.page.keyboard.press("Enter");
      expect(await until(() => ui.files.get(F) === V1)).toBe(true);
      expect(await until(async () => /^restored the \d\d:\d\d version$/.test((await ui.rows())[2]))).toBe(true);

      // Esc closes; ⌘Z in the editor undoes the restore like any edit.
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.evaluate(() => !!document.querySelector(".lh-modal"))).toBe(false);
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+z");
      expect(await until(async () => (await ui.doc()) === mixed)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a restore whose save fails leaves no phantom entry", async () => {
    const ui = await boot();
    try {
      ui.backend.on("fs_write_text", () => { throw "Permission denied (os error 13)"; });
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Alt+KeyY");
      expect(await until(async () => (await ui.rows()).some((r) => r.startsWith("> agent")))).toBe(true);
      await ui.page.keyboard.press("Enter");
      // The buffer has it, the disk doesn't, and neither does the history.
      expect(await until(async () => (await ui.doc()) === AGENT)).toBe(true);
      expect(await until(() => ui.page.evaluate(() =>
        [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("isn't saved yet"))))).toBe(true);
      expect(ui.backend.callsOf("history_record").length).toBe(1);
      expect(ui.files.get(F)).toBe(NOW);
      expect(ui.hist.entries(F).map((e) => e.origin)).toEqual(["saved", "agent", "external"]);
      expect((await ui.rows()).filter((r) => r.includes("restored"))).toEqual([]);
      // ⌘Z still takes the restore back out of the buffer.
      await ui.page.keyboard.press("Escape");
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+z");
      expect(await until(async () => (await ui.doc()) === NOW)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌘⌥Y toggles, and says so when no file is open", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#editor-host .cm-content");
      await ui.page.keyboard.press("Meta+Alt+KeyY");
      await ui.page.waitForSelector(".lh-modal");
      await ui.page.keyboard.press("Meta+Alt+KeyY");
      expect(await until(() => ui.page.evaluate(() => !document.querySelector(".lh-modal")))).toBe(true);
      await ui.page.evaluate(async () => (await import("/src/editor.js")).closeActiveEditorTab());
      await ui.page.keyboard.press("Meta+Alt+KeyY");
      expect(await until(() => ui.page.evaluate(() =>
        [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("Open a text file"))))).toBe(true);
      expect(await ui.page.evaluate(() => !!document.querySelector(".lh-modal"))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
