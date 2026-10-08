// ⌘⇧F → ⌘↩: project search results as one editable buffer (#8), in a real
// browser engine. The pure halves are pinned under ui/test (excerpts.test.js,
// excerptView.test.js); this suite pins the wiring a user goes through — the
// panel's ⌘↩, the multibuffer tab with its file headers and fold separators,
// replace-all and ⌘D in the buffer, ⌘S writing every touched file through the
// editor's write path, and the conflict bar when a file changed on disk.
//
// The backend is harness.js's fake: one local workspace whose files live in a
// Map; content_search is a plain substring search over them.
import { test, expect, describe } from "bun:test";
import { createHash } from "node:crypto";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/proj";
const filler = (n) => Array.from({ length: n }, (_, i) => `// filler ${i + 1}`).join("\n");

const A = [
  "import { retainAnchor } from './anchorRetain.js';",
  filler(20),
  "if (!a.pinned) retainAnchor(a, { ttl: 14 });",
  "save(list);",
  "",
].join("\n");
const B = [
  "export function retainAnchor(anchor, opts) {",
  "  const now = Date.now();",
  "  return now;",
  "}",
  "",
].join("\n");

function makeFiles() {
  return new Map([[`${ROOT}/src/a.js`, A], [`${ROOT}/src/b.js`, B]]);
}

/// content_search over the Map: every occurrence, per line, UTF-16 ranges.
function search(files, query) {
  const matches = [];
  for (const [path, text] of files) {
    text.split("\n").forEach((line, i) => {
      const ranges = [];
      for (let at = line.indexOf(query); at !== -1; at = line.indexOf(query, at + 1)) ranges.push([at, at + query.length]);
      if (ranges.length) matches.push({ path: path.slice(ROOT.length + 1), lineNumber: i + 1, lineText: line, ranges });
    });
  }
  return { matches, capped: false };
}

const sha = (t) => createHash("sha256").update(t, "utf8").digest("hex");

async function boot(files) {
  const race = new Map();
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("content_search", ({ query }) => search(files, query));
    // Hash-checked like hut-core's: a write against a hash the file no
    // longer has is refused with its `conflict:` error. `ui.race` (path ->
    // text) changes a file just after its next hashed read — someone
    // writing between the save's read and its write.
    b.on("fs_read_text", ({ path, withHash }) => {
      const t = files.get(path);
      if (t === undefined) throw `not found: ${path}`;
      if (withHash && race.has(path)) {
        files.set(path, race.get(path));
        race.delete(path);
      }
      return withHash ? { text: t, hash: sha(t) } : t;
    });
    b.on("fs_write_text", ({ path, contents, baseHash }) => {
      const cur = files.get(path);
      if (baseHash != null && sha(cur) !== baseHash) throw `conflict: the file changed on disk (now ${sha(cur)})`;
      files.set(path, contents);
      return null;
    });
  });
  ui.race = race;
  const { page } = ui;
  page.setDefaultTimeout(5000);
  await page.waitForFunction(() => document.getElementById("editor-host"));
  // #editor-host is in the static HTML, so it says nothing about boot. ⌘⇧F
  // builds its panel from the active project at that moment — pressed before
  // anchors_load answers, it opens disabled ("No project open") and stays
  // so. A slow CI runner got there first; wait for the project.
  // (A synchronous predicate: waitForFunction takes a returned Promise as
  // truthy rather than awaiting it.)
  await page.evaluate(async () => { window.__anchors = await import("/src/anchors.js"); });
  await page.waitForFunction((root) => window.__anchors.activePath() === root, ROOT);
  ui.writes = () => ui.backend.callsOf("fs_write_text");
  /// Run ⌘⇧F for `q` and open the results as a buffer with ⌘↩.
  ui.openBuffer = async (q) => {
    await page.keyboard.press("Meta+Shift+F");
    await page.waitForSelector(".psearch-input");
    await page.fill(".psearch-input", q);
    await page.waitForSelector(".psearch-match");
    await page.press(".psearch-input", "Meta+Enter");
    await page.waitForSelector("#view-host:not([hidden]) .cm-mb-header");
  };
  ui.doc = () => page.evaluate(() => {
    const v = document.querySelector("#view-host .cm-editor");
    return v ? [...v.querySelectorAll(".cm-line")].map((l) => l.textContent).join("\n") : null;
  });
  ui.headers = () => page.$$eval("#view-host .cm-mb-header", (hs) => hs.map((h) => h.textContent));
  return ui;
}

describe.skipIf(!ready)("the search multibuffer", () => {
  test("search → buffer → replace all and type → ⌘S writes both files", async () => {
    const files = makeFiles();
    const ui = await boot(files);
    const { page } = ui;
    try {
      await ui.openBuffer("retainAnchor");
      // Two files, each under a read-only header; a.js's two excerpts are
      // apart, so a fold separator stands between them.
      const heads = await ui.headers();
      expect(heads.length).toBe(2);
      expect(heads[0]).toContain("a.js");
      expect(heads[0]).toContain("2 matches");
      expect(heads[1]).toContain("b.js");
      expect(await page.textContent("#view-host .cm-mb-sep")).toContain("lines");
      expect(await page.$$eval("#view-host .cm-mb-hit", (els) => els.length)).toBe(3);
      // The gutter numbers are the files' own lines.
      const nums = await page.$$eval("#view-host .cm-lineNumbers .cm-gutterElement", (els) =>
        els.map((e) => e.textContent).filter(Boolean));
      expect(nums).toContain("22");
      // The tab is in the strip, clean.
      expect(await page.textContent("#view-host .mb-summary")).toContain("3 matches · 2 files");

      // Replace all, in the buffer only — nothing written yet.
      await page.fill("#view-host .mb-replace", "keepAnchor");
      await page.press("#view-host .mb-replace", "Meta+Alt+Enter");
      await page.waitForFunction(() => document.querySelectorAll("#view-host .cm-mb-replaced").length === 3);
      expect(ui.writes()).toEqual([]);

      // Type at the end of the buffer: b.js's excerpt, its third line.
      await page.click("#view-host .cm-content");
      await page.keyboard.press("Meta+ArrowDown");
      await page.keyboard.type(" // done");
      expect(await page.textContent("#view-host .mb-summary")).toContain("2 files edited");

      await page.keyboard.press("Meta+s");
      await page.waitForFunction(() => document.querySelector("#view-host .mb-hints")?.textContent.includes("⌘S saves") &&
        !/saves \d/.test(document.querySelector("#view-host .mb-hints").textContent));
      const writes = ui.writes();
      expect(writes.map((w) => w.path).sort()).toEqual([`${ROOT}/src/a.js`, `${ROOT}/src/b.js`]);
      expect(files.get(`${ROOT}/src/a.js`)).toBe(A.replaceAll("retainAnchor", "keepAnchor"));
      expect(files.get(`${ROOT}/src/b.js`)).toBe(B.replaceAll("retainAnchor", "keepAnchor").replace("return now;", "return now; // done"));
      // Clean again: a second ⌘S writes nothing.
      await page.keyboard.press("Meta+s");
      await page.waitForTimeout(200);
      expect(ui.writes().length).toBe(2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⌘D adds the next match, ⌥↩ opens the file, a changed file puts up the conflict bar", async () => {
    const files = makeFiles();
    const ui = await boot(files);
    const { page } = ui;
    try {
      await ui.openBuffer("retainAnchor");
      // ⌘D twice from inside the first hit: the word, then its next match.
      await page.click("#view-host .cm-mb-hit");
      await page.keyboard.press("Meta+d");
      await page.keyboard.press("Meta+d");
      await page.keyboard.type("held");
      const doc = await ui.doc();
      expect(doc.split("held").length - 1).toBe(2);

      // Someone else edits a.js inside the excerpt we changed.
      files.set(`${ROOT}/src/a.js`, A.replace("import {", "import  {"));
      await page.keyboard.press("Meta+s");
      await page.waitForSelector("#view-host .mb-conflict:not([hidden])");
      expect(ui.writes()).toEqual([]);
      expect(await page.textContent("#view-host .cm-mb-header .cm-mb-flag")).toContain("changed on disk");

      // Keep mine: the edits go over the text they were made against.
      await page.click("#view-host .mb-conflict button:nth-of-type(2)");
      await page.waitForSelector("#view-host .mb-conflict", { state: "hidden" });
      expect(ui.writes().map((w) => w.path)).toEqual([`${ROOT}/src/a.js`]);
      expect(files.get(`${ROOT}/src/a.js`).split("held").length - 1).toBe(2);

      // ⌥↩ from the buffer opens the file at the caret's line.
      await page.click("#view-host .cm-content");
      await page.keyboard.press("Meta+ArrowDown");
      await page.keyboard.press("Alt+Enter");
      await page.waitForFunction(() => document.getElementById("editor-path")?.textContent === "b.js");
      const line = await page.evaluate(async () => {
        const v = (await import("/src/editor.js")).activeEditorView();
        return v.state.doc.lineAt(v.state.selection.main.head).number;
      });
      expect(line).toBe(3);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file written between ⌘S's read and its write is a conflict, not overwritten", async () => {
    const files = makeFiles();
    const ui = await boot(files);
    const { page } = ui;
    try {
      await ui.openBuffer("retainAnchor");
      await page.click("#view-host .cm-content");
      await page.keyboard.press("Meta+ArrowDown");
      await page.keyboard.type(" // done");
      // An agent rewrites b.js right after the save reads it.
      const theirs = B.replace("const now", "let now");
      ui.race.set(`${ROOT}/src/b.js`, theirs);
      await page.keyboard.press("Meta+s");
      await page.waitForSelector("#view-host .mb-conflict:not([hidden])");
      // The write was attempted with the hash of what was read — and refused.
      const w = ui.writes().find((x) => x.path === `${ROOT}/src/b.js`);
      expect(w?.baseHash).toBe(sha(B));
      expect(files.get(`${ROOT}/src/b.js`)).toBe(theirs);
      expect(await page.textContent("#view-host .cm-mb-header .cm-mb-flag")).toContain("changed on disk");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
