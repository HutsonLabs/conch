// The commit review (ui/src/commitReview.js) against a fake backend: it opens
// from a commit's menu in the panel, hunks and files are marked by key and
// button with the commit's id on every write, notes sit under their line and
// in the list, and a commit that moved shows its new version instead.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/home/me/proj";
const AT = "kkkkkkkkkkkk";
const TWO = "llllllllllll";
const MOVED = "This commit changed; showing the new version";

const hunk = (id, at, lines) => ({ id, oldStart: at, newStart: at, lines });
const filesOf = () => [
  { path: "src/one.js", status: "M", linesPickable: true, units: [
    hunk("a", 1, [" top", "-was", "+now", "+more"]), hunk("b", 30, [" x", "+y"]),
  ] },
  { path: "logo.png", status: "A", linesPickable: false, units: [{ id: "w", whole: "Binary file", oldStart: 0, newStart: 0, lines: [] }] },
];

/// hut_core::review in miniature: one commit, `marks` by path and unit.
function fakeReview() {
  const s = { commit: "c1", marks: {}, notes: [], edits: [], files: filesOf(), refuse: null };
  s.since = undefined;
  s.view = () => {
    const files = s.files.map((f) => {
      const units = f.units.map((u, i) => ({ ...u, mark: s.marks[`${f.path}#${i}`] }));
      return { ...f, units, reviewed: units.every((u) => u.mark), changed: false };
    });
    const done = files.filter((f) => f.reviewed);
    return {
      change: TWO, commit: s.commit, description: "Second commit", current: false, immutable: false, files, notes: s.notes, since: s.since,
      summary: {
        reviewed: done.length, total: files.length, byAgent: done.filter((f) => f.units.some((u) => u.mark === "agent")).length,
        notes: s.notes.filter((n) => n.state !== "resolved").length,
      },
    };
  };
  s.edit = (e) => {
    s.edits.push(e);
    if (e.commit && e.commit !== s.commit) throw MOVED;
    for (const p of e.files ?? []) {
      s.files.find((f) => f.path === p.path).units.forEach((_, i) => {
        if (!p.units || p.units.includes(i)) s.marks[`${p.path}#${i}`] = e.op === "mark" ? "you" : undefined;
      });
    }
    if (e.op === "note") {
      s.notes.push({ id: `n${s.notes.length + 1}`, path: e.path, side: e.side, line: e.line, placed: true, text: "now", body: e.body,
        author: "you", time: "2026-12-29T10:00:00Z", state: "open" });
    }
    const n = s.notes.find((x) => x.id === e.id);
    if (e.op === "resolve") Object.assign(n, { state: "resolved", resolvedBy: "you" });
    if (e.op === "deleteNote") s.notes = s.notes.filter((x) => x !== n);
    return s.view();
  };
  return s;
}

async function boot({ old = false, item = "Review", script, row: extra = {} } = {}) {
  const r = fakeReview();
  const change = (id, description, more) => ({
    change: id, commit: "c", description, parents: [], empty: false, conflict: false, immutable: false, divergent: false,
    current: false, files: [], moreFiles: 0, conflicts: [], bookmarks: [], pushed: false, ...more,
  });
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "proj", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", () => ({ entries: [{ name: "live.js", isDir: false, size: 1, mtime: 0 }], capped: false, total: 1 }));
    b.on("git_branches", () => ({ local: [{ name: "main", current: true }], remote: [] }));
    b.on("jj_changes", () => {
      const s = r.view().summary;
      return {
        workspace: "default", base: "main", truncated: false, ops: [], workspaces: [],
        branches: [{ name: "feat", integration: false, changes: [TWO], published: true, ahead: 1, incoming: 0, replaced: 0 }],
        under: { name: "main", incoming: 0 }, remote: "github.com", undo: [],
        stack: [
          change(AT, "", { current: true, empty: true }),
          change(TWO, "Second commit", { files: [{ status: "M", path: "src/one.js" }], review: s.reviewed || s.notes ? s : undefined, ...extra }),
        ],
      };
    });
    if (old) b.on("jj_review", () => { throw "unknown command: jj_review"; });
    else {
      b.on("jj_review", () => r.view());
      b.on("jj_review_edit", ({ edit }) => r.edit(edit));
    }
    script?.(b, r);
  });
  const { page } = ui;
  await page.waitForSelector(`#tree-root .tree-item[data-path="${ROOT}/live.js"]`);
  const status = (jjOp) => ui.backend.emit("git://status", {
    root: ROOT, snapshot: { branch: "main", entries: [{ path: "live.js", status: "M", work: "M" }], vcs: "jj", access: "jj", jjReady: true, jjOp },
  });
  status("1");
  await page.waitForSelector("#git-count:not([hidden])");
  await page.click("#git-toggle");
  await page.waitForSelector(row(TWO));
  await page.click(`${row(TWO)} .jjc-title`, { button: "right" });
  await page.locator(".tree-menu button", { hasText: new RegExp(`^${item}$`) }).click();
  return { ui, page, r, status };
}
const row = (id) => `.jjc-change[data-change="${id}"]`;
const text = (page, sel, want) => page.waitForFunction(([s, w]) => document.querySelector(s)?.textContent.includes(w), [sel, want]);

const until = async (fn) => {
  for (let i = 0; i < 100 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(fn()).toBeTruthy();
};

describe.skipIf(!ready)("the commit review", () => {
  test("marks by key and by button, walks to what is left, and shows progress in the panel", async () => {
    const { ui, page, r } = await boot();
    try {
      await text(page, ".cr .rv-where", "0 of 2 reviewed");
      expect(await page.locator(".cr .rv-hunk").count()).toBe(3);
      await text(page, ".cr .cm-content", "Binary file");
      await page.locator(".cr .cm-content").focus();
      await page.keyboard.press("Alt+Enter");
      await text(page, ".cr .rv-row", "1 of 2 parts");
      expect(r.edits.at(-1)).toEqual({ op: "mark", commit: "c1", files: [{ path: "src/one.js", units: [0] }] });
      // The caret moved to the next hunk, so the same key finishes the file.
      await page.keyboard.press("Alt+Enter");
      await text(page, ".cr .rv-where", "1 of 2 reviewed");
      await text(page, `${row(TWO)} .jjc-hint.read`, "1/2");
      await page.getByRole("button", { name: "Only what's left" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".cr .rv-hunk").length === 1);
      await page.locator(".cr .rv-file").getByRole("button", { name: "Mark file" }).click();
      await text(page, ".cr .rv-empty", "Everything here is reviewed.");
      expect(await page.locator(".cr .rv-empty").isVisible()).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a note sits under its line, is copied as a prompt, and resolves", async () => {
    const { ui, page, r } = await boot();
    try {
      await page.waitForSelector(".cr .rv-hunk");
      await page.evaluate(() => {
        navigator.clipboard ??= {};
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => { window.copied = t; } }, configurable: true });
      });
      await page.locator(".cr .cm-content").focus();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown"); // "+now", line 2 of the new file
      await page.keyboard.press("n");
      const box = page.getByRole("textbox", { name: "Note", exact: true });
      await box.fill("Why now?");
      expect(await page.locator(".confirm-modal .cr-quote").textContent()).toBe("now");
      await page.keyboard.press("ControlOrMeta+Enter");
      await text(page, ".cr .cr-note", "Why now?");
      expect(r.edits.at(-1)).toEqual({ op: "note", commit: "c1", path: "src/one.js", side: "new", line: 2, body: "Why now?" });
      const under = await page.evaluate(() => document.querySelector(".cr .cr-note").previousElementSibling?.textContent);
      expect(under).toBe("now");
      await text(page, `${row(TWO)} .jjc-hint.read`, "1 note");
      await page.getByRole("button", { name: "Copy notes for Claude" }).click();
      await page.waitForFunction(() => window.copied);
      expect(await page.evaluate(() => window.copied)).toContain(`conch review notes -r ${TWO}`);
      await page.locator(".cr .cr-note").getByRole("button", { name: "Resolve" }).click();
      await text(page, ".cr .cr-row", "Resolved by you");
      expect(await page.getByRole("button", { name: "Copy notes for Claude" }).isVisible()).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a commit that moved shows its new version and marks nothing", async () => {
    const { ui, page, r, status } = await boot();
    try {
      await page.waitForSelector(".cr .rv-hunk");
      r.commit = "c2";
      r.files[0].units[1] = hunk("b2", 30, [" x", "+edited since"]);
      await page.locator(".cr .cm-content").focus();
      await page.keyboard.press("Alt+Enter");
      await text(page, ".cr .cm-content", "edited since");
      await page.getByText(MOVED).first().waitFor();
      expect(r.marks).toEqual({});
      // An agent's mark arrives with the status watch, labelled.
      r.marks["logo.png#0"] = "agent";
      status("2");
      await text(page, ".cr .rv-where", "1 of 2 reviewed (1 by an agent)");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("since your last review shows only what changed, and marks the file as it is now", async () => {
    const asked = [];
    const { ui, page, r } = await boot({ script: (b, r) => {
      r.since = "a1";
      b.on("jj_compare", (a) => {
        asked.push(a);
        return { to: "c1", files: [{ path: "src/one.js", status: "M", linesPickable: true, units: [hunk("s", 30, [" x", "-y", "+why"])] }], message: true, gone: false };
      });
    } });
    try {
      await page.getByRole("button", { name: "Since your last review" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".cr .rv-hunk").length === 1);
      expect(asked[0]).toMatchObject({ change: TWO, from: "a1", to: "c1", restore: false });
      await text(page, ".cr .cr-problem", "The commit message changed too.");
      r.since = undefined; // as the backend answers once something is marked on this version
      await page.locator(".cr .cm-content").focus();
      await page.keyboard.press("Alt+Enter");
      await text(page, ".cr .rv-where", "1 of 2 reviewed");
      expect(r.edits.at(-1)).toEqual({ op: "mark", commit: "c1", files: [{ path: "src/one.js", units: null }] });
      // Marking moved the review on; the comparison stays until it is turned off.
      expect(await page.locator(".cr .rv-hunk").count()).toBe(1);
      await page.getByRole("button", { name: "Since your last review" }).click();
      await page.waitForFunction(() => document.querySelectorAll(".cr .rv-hunk").length === 3);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an earlier version shows what changed since, and goes back after a confirm", async () => {
    const acts = [];
    const version = (commit, what, more) => ({ commit, title: "Second commit", time: "2026-12-29T10:00:00Z", what, snapshot: !what, count: 1, ...more });
    const { ui, page } = await boot({ item: "Earlier versions", script: (b) => {
      b.on("jj_versions", ({ limit }) => ({
        change: TWO, description: "Second commit", more: limit < 60,
        versions: [version("c1", "describe commit x"), version("v2", "", { count: 3 }), version("v1", "commit x")],
      }));
      b.on("jj_compare", ({ from }) => ({
        to: "c1", message: false, gone: false, files: [{ path: "src/one.js", status: "M", units: [hunk("s", 3, ["-was", "+is"])] }],
        restore: from === "v1" ? { ok: false, why: "The commits below have changed since this version", disk: [] } : { ok: true, disk: ["src/one.js"] },
      }));
      b.on("jj_change", ({ action }) => { acts.push(action); return "Restored"; });
    } });
    try {
      await text(page, ".cr .cv-row:nth-child(2)", "Edited files (3 times)");
      const restore = page.getByRole("button", { name: "Restore this version" });
      await page.click(".cr .cv-row:nth-child(3)");
      await text(page, ".cr .cv-why", "The commits below have changed");
      expect(await restore.isDisabled()).toBe(true);
      await page.click(".cr .cv-row:nth-child(2)");
      await page.waitForFunction(() => !document.querySelector(".cv-why").textContent && document.querySelector(".cr .cm-content").textContent.includes("is"));
      await restore.click();
      await text(page, ".confirm-modal", "This changes files on disk: src/one.js.");
      await page.locator(".confirm-modal").getByRole("button", { name: "Restore", exact: true }).click();
      await page.getByText("Restored. Undo takes it back.").first().waitFor();
      expect(acts).toEqual([{ op: "restoreVersion", change: TWO, commit: "c1", version: "v2" }]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a split takes lines and hunks, and asks again when the commit moved", async () => {
    const acts = [];
    const { ui, page, r } = await boot({ item: "Split…", script: (b, r) => {
      b.on("jj_change", ({ action }) => {
        acts.push(action);
        if (action.commit !== r.commit) throw MOVED;
        return "Split";
      });
    } });
    try {
      const modal = page.locator(".pp-modal");
      const split = modal.getByRole("button", { name: "Split", exact: true });
      await modal.waitFor();
      expect(await split.isDisabled()).toBe(true);
      await modal.getByRole("button", { name: "Parts of src/one.js" }).click();
      await modal.getByRole("checkbox", { name: "Added: more" }).check();
      const file = modal.getByRole("checkbox", { name: "src/one.js", exact: true });
      const hunks = modal.locator(".pp-hunk input");
      expect(await file.evaluate((c) => [c.checked, c.indeterminate])).toEqual([false, true]);
      expect(await hunks.evaluateAll((all) => all.map((c) => [c.checked, c.indeterminate]))).toEqual([[false, true], [false, false]]);
      await hunks.nth(1).check();
      await text(page, ".pp-said", "1 file, 2 lines");
      await modal.locator(".prompt-input").fill("just those");
      r.commit = "c2";
      await split.click();
      // Refused: the new version is there to choose from, nothing chosen yet.
      await page.getByText(MOVED).first().waitFor();
      await text(page, ".pp-said", "Choose something first");
      await modal.getByRole("checkbox", { name: "logo.png" }).check();
      await split.click();
      await modal.waitFor({ state: "detached" });
      expect(acts).toEqual([
        { op: "split", change: TWO, commit: "c1", message: "just those", picks: [{ path: "src/one.js", units: [{ unit: 0, lines: [3] }, { unit: 1 }] }] },
        { op: "split", change: TWO, commit: "c2", message: "", picks: [{ path: "logo.png" }] },
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a conflict is settled by choice and by hand, part way and then whole", async () => {
    const saved = [];
    let left = [
      { sides: ["main 1\n", "mine 1\n"], original: "was 1\n", before: "top\n", after: "mid\n", last: false },
      { sides: ["main 2\n", "mine 2"], original: "was 2\n", before: "mid\n", after: "", last: true },
    ];
    const { ui, page, status } = await boot({ item: "Fix conflict", row: { conflict: true, conflicts: ["src/one.js"] }, script: (b, r) => {
      b.on("jj_conflicts", () => ({
        change: TWO, commit: r.commit, description: "Second commit", current: false,
        files: [
          ...(left.length ? [{ path: "src/one.js", kind: "text", labels: ["main", "Your commit: Second commit"], conflicts: left }] : []),
          { path: "logo.png", kind: "sides", why: "One side deleted this file and the other edited it", labels: ["main", "Your commit: Second commit"], deletes: 0, conflicts: [] },
          { path: "many", kind: "open", why: "More than two versions of this file meet here", labels: [], conflicts: [] },
        ],
      }));
      b.on("jj_change", ({ action }) => {
        saved.push(action);
        if (action.how.conflicts) left = left.filter((_, i) => !action.how.conflicts[i]);
        r.commit += "+";
        return left.length ? "Saved, 1 left in this file" : "Conflict fixed";
      });
    } });
    try {
      await text(page, ".cc .rv-where", "4 conflicts left");
      const cards = page.locator(".cc-card");
      expect(await cards.first().locator(".cc-label").allTextContents()).toEqual(["main", "Your commit: Second commit"]);
      const save = page.getByRole("button", { name: /^Save.*src\/one.js/ });
      expect(await save.isDisabled()).toBe(true);
      await cards.first().getByRole("button", { name: "Both, your commit first" }).click();
      expect(await cards.first().locator(".cc-result").inputValue()).toBe("mine 1\nmain 1\n");
      await text(page, ".cc .rv-where", "3 conflicts left");
      // What is typed survives a reload of the same version.
      await cards.nth(1).locator(".cc-result").fill("by hand");
      status("9");
      await page.waitForTimeout(150);
      expect(await cards.nth(1).locator(".cc-result").inputValue()).toBe("by hand");
      await cards.nth(1).getByRole("button", { name: "Reset" }).click();
      await page.getByRole("button", { name: "Next" }).click();
      expect(await page.evaluate(() => document.activeElement.classList.contains("cc-stop"))).toBe(true);
      expect(await save.textContent()).toBe("Save 1 of 2");
      await save.click();
      await page.waitForFunction(() => document.querySelectorAll(".cc-card").length === 1);
      await cards.first().locator(".cc-result").fill("by hand");
      await save.click();
      await page.waitForFunction(() => document.querySelectorAll(".cc-card").length === 0);
      await page.getByRole("button", { name: "Delete the file, as main does" }).click();
      await until(() => saved.length === 3);
      expect(saved).toEqual([
        { op: "resolve", change: TWO, commit: "c1", path: "src/one.js", how: { conflicts: [{ take: [2, 1] }, null] } },
        { op: "resolve", change: TWO, commit: "c1+", path: "src/one.js", how: { conflicts: [{ text: "by hand" }] } },
        { op: "resolve", change: TWO, commit: "c1++", path: "logo.png", how: { side: 1 } },
      ]);
      expect(await page.locator('[data-path="many"]').getByRole("button").allTextContents()).toEqual(["Open file"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("of two versions, the one that can be dropped goes after a confirm", async () => {
    const kept = [];
    const v = (commit, description, more) => ({ commit, description, author: "Me", time: "2026-12-29T10:00:00Z", here: false, ...more });
    let versions = [v("v1", "Second commit", { here: true, stays: "Your working copy is on top of it" }), v("v2", "Second, reworded")];
    const { ui, page } = await boot({ item: "Compare its two versions", row: { divergent: true }, script: (b) => {
      b.on("jj_twins", () => ({ change: TWO, versions }));
      b.on("jj_compare", ({ from, to }) => ({
        to, message: true, gone: false, files: [{ path: "src/one.js", status: "M", units: [hunk("s", 3, [`-${from}`, `+${to}`])] }],
      }));
      b.on("jj_change", ({ action }) => {
        kept.push(action);
        versions = versions.slice(0, 1);
        return "Kept this version";
      });
    } });
    try {
      await text(page, `${row(TWO)} .jjc-hint.conflict`, "two versions");
      await text(page, ".ct-between", "The messages differ too.");
      const cards = page.locator(".ct-card");
      expect(await cards.nth(1).getByRole("button", { name: "Keep this one" }).isDisabled()).toBe(true);
      await text(page, ".ct-card:nth-child(2)", "Your working copy is on top of it");
      await cards.first().getByRole("button", { name: "Keep this one" }).click();
      await page.locator(".confirm-modal").getByRole("button", { name: "Keep this one" }).click();
      await text(page, ".cr .rv-empty", "This commit has one version.");
      expect(kept).toEqual([{ op: "keepVersion", change: TWO, keep: "v1", drop: ["v2"] }]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an older server gives a plain message", async () => {
    const { ui, page } = await boot({ old: true });
    try {
      await text(page, ".cr .rv-empty", "older than this Conch");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
