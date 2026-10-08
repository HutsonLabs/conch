// The agent change review (⌘⇧Y, agentReviewUi.js, #3) end to end against
// harness.js's fake backend: a workspace bound to an agent that rewrote one
// file over two turns, created another, and left a third changed with no
// recorded turn. ⌘⇧Y opens one multibuffer grouped by turn (newest first,
// the no-turn group last) beside the turn/file list; undoing turn 1's hunk
// (j j ⌥⌫) writes the file with only that hunk reversed and lists it undone;
// Stage hands git's own overlapping hunk to git_stage_hunk; Keep file and ⌥↩
// mark the rest reviewed, and the count reads "4 of 4 reviewed".
//
// fakeHistory keeps the versions (and the agent's turns) in memory; nothing
// touches ~/.term-hut or a real repo.
import { test, expect, describe } from "bun:test";
import { browserPath, fakeHistory, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/proj";
const AGENT = "ag_r3v13w";
const SPLIT = `${ROOT}/src/split.js`;
const NOTES = `${ROOT}/notes.md`;
const README = `${ROOT}/README.md`;

const lines = (edit = {}) =>
  Array.from({ length: 20 }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
const HEAD_SPLIT = lines();
const TURN1 = lines({ 3: "line 3 clamped" });
const TURN2 = lines({ 3: "line 3 clamped", 15: "line 15 rounded" });
const HEAD_README = "# proj\n";

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot() {
  const files = new Map([[SPLIT, TURN2], [NOTES, "scratch\n"], [README, "# proj\nmore\n"]]);
  const head = new Map([[SPLIT, HEAD_SPLIT], [README, HEAD_README]]);
  const started = Date.now() - 600_000;
  let hist;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      rev: 1, anchors: [{ id: "p1", path: ROOT, lastUsed: 1, agentId: AGENT }], activeAnchorId: "p1",
    }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fleet_list", () => ({
      hosts: [{ key: "local", tag: "this mac", kind: "local", stale: false }],
      agents: [{
        id: AGENT, host: "this mac", hostKey: "local", hostKind: "local", live: true, mtime: Math.floor(Date.now() / 1000),
        state: "working", meta: { cwd: ROOT, label: "split ratios", started_at: Math.floor(started / 1000) },
      }],
    }));
    // Changes against HEAD, as hut_core::repo::review_base reads them.
    b.on("git_review_base", ({ path }) => ({
      branch: "hut/split-ratio",
      capped: false,
      files: [...files.keys()].filter((p) => p.startsWith(path + "/") && files.get(p) !== head.get(p)).map((p) => ({
        path: p.slice(path.length + 1),
        status: head.has(p) ? "modified" : "untracked",
        head: head.get(p) ?? null,
        skip: null,
      })),
    }));
    b.on("git_diff_stat", () => ({ files: [] }));
    // git's own diff of split.js (index = HEAD): both changes, one hunk each.
    b.on("git_file_diff", ({ file }) => {
      if (file !== "src/split.js") return "";
      return [
        "diff --git a/src/split.js b/src/split.js", "index 1..2 100644", "--- a/src/split.js", "+++ b/src/split.js",
        "@@ -1,6 +1,6 @@", " line 1", " line 2", "-line 3", "+line 3 clamped", " line 4", " line 5", " line 6",
        "@@ -12,7 +12,7 @@", " line 12", " line 13", " line 14", "-line 15", "+line 15 rounded", " line 16", " line 17", " line 18",
        "",
      ].join("\n");
    });
    hist = fakeHistory(b, files);
  });
  const turn = (n, summary, ts) => ({ origin: "agent", agent: AGENT, turn: n, summary, ts });
  hist.seed(SPLIT, HEAD_SPLIT, { origin: "saved", ts: started - 60_000 });
  hist.seed(SPLIT, TURN1, turn(1, "read the code and clamp", started + 60_000));
  hist.seed(SPLIT, TURN2, turn(2, "round after clamping", started + 120_000));
  hist.seed(NOTES, "scratch\n", turn(2, "round after clamping", started + 130_000));
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.getElementById("editor-host"));
  ui.files = files;
  /// The buffer's widgets in order: turn banners, file headers, hunk bars.
  ui.layout = () => ui.page.evaluate(() => {
    const out = [];
    let turn = "";
    let file = "";
    for (const n of document.querySelectorAll("#view-host .rv-turn, #view-host .rv-file, #view-host .rv-hunk")) {
      if (n.classList.contains("rv-turn")) turn = n.textContent;
      else if (n.classList.contains("rv-file")) {
        file = n.querySelector(".cm-mb-name").textContent;
        out.push(`${turn.split(" · ")[0]} ${file} ${n.querySelector(".rv-glyph").textContent}`);
      } else out.push(`  ${n.querySelector(".rv-hunk-h").textContent}${n.querySelector(".rv-verdict") ? " " + n.querySelector(".rv-verdict").textContent : ""}`);
    }
    return out;
  });
  /// Press a button: on the hunk bar `k` (0-based, in buffer order) or on
  /// the header of file row `k`.
  ui.press = (sel, k, label) => ui.page.evaluate(([s, i, l]) => {
    const host = document.querySelectorAll(`#view-host ${s}`)[i];
    const b = [...host.querySelectorAll("button")].find((x) => x.textContent === l);
    b.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  }, [sel, k, label]);
  ui.list = () => ui.page.$$eval("#view-host .rv-list > div", (rs) => rs.map((r) => r.textContent));
  ui.progress = () => ui.page.textContent("#view-host .rv-progress");
  return ui;
}

describe.skipIf(!ready)("⌘⇧Y agent change review", () => {
  test("grouped by turn; undo a hunk, stage one, keep a file and a hunk", async () => {
    const ui = await boot();
    const { page, backend } = ui;
    try {
      await page.keyboard.press("Meta+Shift+KeyY");
      await page.waitForSelector("#view-host:not([hidden]) .rv-file");
      expect(await until(async () => (await ui.layout()).length === 8)).toBe(true);
      // Newest turn first; split.js under both of its turns, each with that
      // turn's hunk; the README change has no recorded turn.
      expect(await ui.layout()).toEqual([
        "Turn 2 notes.md ●", "  @@ -0,0 +1,1 @@",
        "Turn 2 split.js ●", "  @@ -12,7 +12,7 @@",
        "Turn 1 split.js ●", "  @@ -1,6 +1,6 @@",
        "No recorded turn README.md ●", "  @@ -1,1 +1,2 @@",
      ]);
      expect(await page.textContent("#view-host .rv-turn")).toContain("“round after clamping”");
      expect(await ui.progress()).toBe("0 of 4 reviewed");
      expect(await page.textContent("#view-host .rv-live")).toContain("agent still running");
      // +/− colouring: the removed and added lines of the visible hunks.
      expect(await page.$$eval("#view-host .cm-rv-del", (e) => e.length)).toBeGreaterThan(0);
      expect(await page.$$eval("#view-host .cm-rv-add", (e) => e.length)).toBeGreaterThan(0);

      // Undo turn 1's hunk from the keyboard — j twice from the first hunk,
      // then ⌥⌫: only line 3 goes back, turn 2's line 15 stays.
      await page.click("#view-host .cm-line >> text=scratch");
      await page.keyboard.press("j");
      await page.keyboard.press("j");
      await page.keyboard.press("Alt+Backspace");
      expect(await until(() => backend.callsOf("fs_write_text").length === 1)).toBe(true);
      expect(backend.callsOf("fs_write_text")[0]).toMatchObject({ path: SPLIT, contents: lines({ 15: "line 15 rounded" }) });
      expect(await until(async () => (await ui.layout()).length === 6)).toBe(true);
      expect(await until(async () => (await ui.list()).some((r) => r.startsWith("↺split.js")))).toBe(true);

      // Stage turn 2's hunk of split.js: git's overlapping hunk, not ours.
      await ui.press(".rv-hunk", 1, "Stage");
      expect(await until(() => backend.callsOf("git_stage_hunk").length === 1)).toBe(true);
      const patch = backend.callsOf("git_stage_hunk")[0].patch;
      expect(patch).toContain("+line 15 rounded");
      expect(patch).not.toContain("line 3 clamped");
      expect(await until(async () => (await ui.layout()).includes("  @@ -12,7 +12,7 @@ staged"))).toBe(true);

      // Keep the README with its header's button…
      await ui.press(".rv-file", 2, "Keep file");
      expect(await until(async () => (await ui.layout()).includes("No recorded turn README.md ✓"))).toBe(true);
      // …and notes.md's hunk from the keyboard: caret into it, ⌥↩.
      await page.click("#view-host .cm-line >> text=scratch");
      await page.keyboard.press("Alt+Enter");
      expect(await until(async () => (await ui.progress()) === "4 of 4 reviewed")).toBe(true);
      expect(await ui.layout()).toContain("Turn 2 notes.md ✓");

      // Verdicts survive a reload of the review.
      const saved = await page.evaluate((id) => Object.keys(localStorage).find((k) => k.includes(id)), AGENT);
      expect(saved).toBeTruthy();
      // ⌘⇧Y again closes it.
      await page.keyboard.press("Meta+Shift+KeyY");
      expect(await until(() => page.evaluate(() => !document.querySelector("#view-host .rv")))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
