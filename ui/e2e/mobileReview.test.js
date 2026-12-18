// The iPhone's Review (ui/src/mobileReview.js over mobileReviewModel.js;
// design/iphone/review.html A, A′), on the fake backend with the iPhone
// world at 390×844 and the review's host scripted (mockupStates.js
// scriptReview: the done term.hut agent's three commits, its turns, and a
// file you saved in the editor while it ran). Pinned: the summary; the files
// in their group with letter, turn, +/− and one VoiceOver sentence; the
// commits as a filter; "Not this agent's" apart and not counted; a row and
// Read the changes push the file's route; the tab bar hidden; nothing that
// approves, keeps, undoes or stages; 44pt targets, names, Reduce Motion,
// Reduce Transparency and contrast, dark and light.
//
// No screen offers Review yet (the session's ⋯ and states F's ended
// transcript are SES slices'), so the route is opened as it's saved.
//
// The pure parts are pinned in ui/test/mobileReviewModel.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { scriptReview, REVIEW_TARGET } from "./mockupStates.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const TARGET = REVIEW_TARGET;
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.replace(/\s+/g, " ").trim()));
/// A "·"-separated line as it reads: its parts with " · " between.
const lines = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) =>
  [...e.children].map((c) => c.textContent.trim()).join(" ").replace(/ · /g, " · ")));
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));

/// Boot straight onto the review of the done term.hut agent, its host
/// scripted, with the mockup's insets.
async function openReview(route = { view: "review", target: TARGET }) {
  const ui = await bootPhone(pw, {
    world: "iphone",
    extra: (b) => scriptReview(b),
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "projects", route, last: null }],
  });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  if (!route.file) await ui.page.waitForSelector(".m-rv-row.file");
  return ui;
}

describe.skipIf(!ready)("the iPhone's Review", () => {
  test("restored at launch, before any agents pass has reached studio, the review waits for the agent's card rather than calling it gone", async () => {
    const ui = await openReview();
    try {
      // The agent is a pane on studio, whose state arrives after boot: its
      // card comes with a later pass, and the review reads it then, by itself.
      expect(await ui.page.textContent(".m-rv-sum h2")).toBe("Fixed: the key row no longer jumps when the keyboard docks");
      expect(await ui.page.$(".m-rv-note.err")).toBeNull();
      expect(await ui.page.evaluate(() => document.body.innerText.includes("That agent is gone"))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review A: the summary — state as shape and word, what it said, runtime · branch · server · turns, the totals", async () => {
    const ui = await openReview();
    try {
      expect(await ui.page.evaluate(() => document.body.dataset.mview)).toBe("review");
      expect(await texts(ui, ".m-rv-ntitle > *")).toEqual(["Review", "claude · term.hut"]);
      expect(await ui.page.textContent(".m-rv-sum .m-state")).toBe("Done");
      expect(await ui.page.getAttribute(".m-rv-sum .m-state .m-glyph", "class")).toBe("m-glyph done");
      expect(await ui.page.textContent(".m-rv-sum h2")).toBe("Fixed: the key row no longer jumps when the keyboard docks");
      expect(await ui.page.textContent(".m-rv-said")).toBe(
        "iOS docks the keyboard in two steps, so the row now waits for the visual viewport's scroll before it moves. Added 6 tests; all 214 pass.",
      );
      expect(await ui.page.textContent(".m-rv-said b")).toBe("Added 6 tests; all 214 pass.");
      expect(await texts(ui, ".m-rv-smeta > span:not(.m-rv-sep)")).toEqual(["claude", "keyrow-dock", "studio", "3 turns"]);
      // The totals are the agent's alone: keyRow.js (yours) isn't in them.
      expect(await texts(ui, ".m-rv-tlabel > span")).toEqual(["5 files", "+89", "−8"]);
      expect(await ui.page.getAttribute(".m-rv-tlabel", "aria-label")).toBe("5 files, 89 lines added, 8 removed");
      expect(await ui.page.$$eval(".m-rv-stat i", (els) => els.map((e) => e.className))).toEqual(["a", "a", "a", "a", "d"]);
      expect(await ui.page.getAttribute(".m-rv-stat", "aria-hidden")).toBe("true");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review A: the files in the order the work was done, each a letter, its folder and turn, +/− with their signs, one sentence for VoiceOver", async () => {
    const ui = await openReview();
    try {
      const files = ".m-rv-sec.files .m-rv-row";
      expect(await texts(ui, ".m-rv-sec.files .m-rv-head > *")).toEqual(["Files", "5"]);
      expect(await texts(ui, `${files} .m-rv-title`)).toEqual([
        "mobileTyping.js", "mobile.css", "mobileUi.js", "mobileTyping.test.js", "mobile.md",
      ]);
      expect(await texts(ui, `${files} .m-rv-ftag`)).toEqual(["M", "M", "M", "A", "M"]);
      expect(await lines(ui, `${files} .m-rv-meta`)).toEqual([
        "ui/src · turn 2", "ui · turn 2", "ui/src · turn 1", "ui/test · new file · turn 3", "docs · turn 3",
      ]);
      expect(await texts(ui, `${files} .m-rv-trail`)).toEqual(["+17−3", "+7−2", "+4−2", "+58", "+3−1"]);
      expect(await ui.page.getAttribute(`${files} >> nth=0`, "aria-label")).toBe("mobileTyping.js in ui/src, modified, 17 lines added, 3 removed");
      expect(await ui.page.getAttribute(`${files} >> nth=3`, "aria-label")).toBe("mobileTyping.test.js in ui/test, new file, 58 lines added");
      // The letter is a cue for the eye; the sentence already says it.
      expect(await ui.page.getAttribute(`${files} .m-rv-ftag >> nth=0`, "aria-hidden")).toBe("true");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review A′: the commits, a tap narrows the files to that commit's and again shows them all; the branch's foot", async () => {
    const ui = await openReview();
    try {
      const commits = ".m-rv-sec.commits .m-rv-row";
      expect(await texts(ui, ".m-rv-sec.commits .m-rv-head > *")).toEqual(["Commits", "3"]);
      expect(await texts(ui, `${commits} .m-rv-title`)).toEqual([
        "fix(mobile): key row holds its place when the keyboard docks",
        "test(mobile): dock and undock in two steps",
        "docs(mobile): note the two-step dock",
      ]);
      expect(await lines(ui, `${commits} .m-rv-meta`)).toEqual(["a1f3c9e · 3 files · 22m", "7be20d4 · 1 file · 19m", "0c91e5a · 1 file · 18m"]);
      expect(await ui.page.getAttribute(`${commits} >> nth=0`, "aria-label")).toBe(
        "fix(mobile): key row holds its place when the keyboard docks, commit a1f3c9e, 3 files, 22 minutes ago",
      );
      expect(await ui.page.$$eval(commits, (els) => els.map((e) => e.getAttribute("aria-pressed")))).toEqual(["false", "false", "false"]);
      expect(await ui.page.textContent(".m-rv-sec.commits .m-rv-foot")).toBe("On keyrow-dock, 3 ahead of main. Nothing uncommitted.");

      await ui.page.click(`${commits} >> nth=0`);
      expect(await texts(ui, ".m-rv-sec.files .m-rv-row .m-rv-title")).toEqual(["mobileTyping.js", "mobile.css", "mobileUi.js"]);
      expect(await ui.page.getAttribute(`${commits} >> nth=0`, "aria-pressed")).toBe("true");
      expect(await ui.page.textContent(".m-rv-filter")).toBe("In a1f3c9e");
      // The summary still counts all of it.
      expect(await texts(ui, ".m-rv-tlabel > span")).toEqual(["5 files", "+89", "−8"]);
      await ui.page.click(`${commits} >> nth=1`);
      expect(await texts(ui, ".m-rv-sec.files .m-rv-row .m-rv-title")).toEqual(["mobileTyping.test.js"]);
      await ui.page.click(".m-rv-filter");
      expect(await ui.page.locator(".m-rv-sec.files .m-rv-row").count()).toBe(5);
      expect(await ui.page.locator(".m-rv-filter").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review A′: what wasn't the agent's is listed apart, read-only, with who and when, and isn't counted", async () => {
    const ui = await openReview();
    try {
      expect(await texts(ui, ".m-rv-sec.others .m-rv-head > *")).toEqual(["Not this agent's", "1"]);
      const row = ".m-rv-sec.others .m-rv-row";
      expect(await texts(ui, `${row} .m-rv-title`)).toEqual(["keyRow.js"]);
      expect((await lines(ui, `${row} .m-rv-meta`))[0]).toMatch(/^ui\/src · you, in the editor · \d\d:\d\d$/);
      expect(await texts(ui, `${row} .m-rv-trail`)).toEqual(["+2−2"]);
      expect(await ui.page.getAttribute(row, "aria-label")).toBe(
        "keyRow.js in ui/src, changed by you in the editor, not by claude. 2 added, 2 removed",
      );
      expect(await ui.page.textContent(".m-rv-sec.others .m-rv-foot")).toBe(
        "Changed in this tree while claude ran, but not by it. Listed so nothing is hidden; it isn't counted above.",
      );
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file row pushes its route, Back returns; Read the changes pushes the first file; the tab bar stays hidden", async () => {
    const ui = await openReview();
    try {
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Projects");
      await ui.page.click('.m-rv-sec.files .m-rv-row[data-path="ui/mobile.css"]');
      await ui.page.waitForSelector(".m-rv.file .m-rv-fpath");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: TARGET, file: "ui/mobile.css" });
      expect(await ui.page.isVisible(".m-tabbar")).toBe(false);
      expect(await texts(ui, ".m-rv-ntitle > *")).toEqual(["mobile.css", "ui"]);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Review");
      expect(await ui.page.textContent(".m-rv-fmeta")).toBe("+7−2");
      await ui.page.waitForFunction(() => /\+\+\+ b\/ui\/mobile\.css/.test(document.querySelector(".m-rv-diff")?.textContent ?? ""));
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-rv-row.file");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: TARGET });
      await ui.page.click(".m-rv-read");
      await ui.page.waitForSelector(".m-rv.file");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: TARGET, file: "ui/src/mobileTyping.js" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Open the session goes to the agent's project; ⋯ offers only Refresh and Copy summary", async () => {
    const ui = await openReview();
    try {
      await ui.page.click(".m-rv-more");
      const items = (await ui.page.locator('[role="menuitem"]:visible').allTextContents()).map((t) => t.trim());
      expect(items).toEqual(["Refresh", "Copy summary"]);
      await ui.page.keyboard.press("Escape");
      await ui.page.click("body", { position: { x: 5, y: 400 } }).catch(() => {});
      await ui.page.locator('[role="menuitem"]:visible').first().waitFor({ state: "detached" }).catch(() => {});
      await ui.page.click(".m-rv-open");
      await ui.page.waitForFunction(() => document.body.dataset.mview !== "review");
      expect((await navNow(ui)).route).toMatchObject({ view: "project", id: "termhut" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("read-only: no control approves, keeps, undoes, stages, stops or deletes", async () => {
    const ui = await openReview();
    try {
      const names = await ui.page.$$eval(".m-rv button, .m-rv-chrome button, .m-nav button", (els) =>
        els.map((e) => `${e.getAttribute("aria-label") ?? ""} ${e.textContent}`.trim()));
      for (const n of names) expect(n).not.toMatch(/\b(approve|accept|reject|keep|undo|stage|stop|delete|discard)\b/i);
      expect(ui.backend.callsOf("git_stage_hunk")).toEqual([]);
      expect(ui.backend.callsOf("fs_write_text")).toEqual([]);
      expect(ui.backend.callsOf("fs_trash")).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("44×44 targets and names; Reduce Motion; Reduce Transparency; contrast, dark and light", async () => {
    const ui = await openReview();
    try {
      for (const scope of [".m-rv", ".m-rv-chrome"]) {
        await assertTargets(ui.page, scope);
        await assertNames(ui.page.locator(scope));
      }
      await ui.page.click(".m-rv-sec.commits .m-rv-row >> nth=0");
      await assertTargets(ui.page, ".m-rv-sec.files");
      await assertNames(ui.page.locator(".m-rv-sec.files"));
      // Solid glass first: under Reduce Motion every change still runs as
      // a 0.01ms transition, so a style read straight after one sees its start.
      await assertReducedTransparency(ui.page, [".m-rv-open"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await ui.page.waitForTimeout(300);
      await assertReducedMotion(ui.page, [".m-rv-sum .m-glyph", ".m-rv-read", ".m-rv-open"]);
      await assertContrast(ui.page, [
        ".m-rv-sum .m-state", ".m-rv-sum time", ".m-rv-sum h2", ".m-rv-said", ".m-rv-smeta", ".m-rv-tlabel .plus", ".m-rv-tlabel .minus",
        ".m-rv-head h2", ".m-rv-count", ".m-rv-title", ".m-rv-meta", ".m-rv-trail .plus", ".m-rv-trail .minus", ".m-rv-ftag",
        ".m-rv-foot", ".m-rv-read span", ".m-rv-ntitle small", ".m-rv-filter span",
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
