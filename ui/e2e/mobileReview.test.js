// The iPhone's Review (ui/src/mobileReview.js over mobileReviewModel.js;
// design/iphone/review.html A, A′, B, C, D; accessibility D), on the fake backend with the iPhone
// world at 390×844 and the review's host scripted (mockupStates.js
// scriptReview: the done term.hut agent's three commits, its turns, and a
// file you saved in the editor while it ran). Pinned: the summary; the files
// in their group with letter, turn, +/− and one VoiceOver sentence; the
// commits as a filter; "Not this agent's" apart and not counted; a row and
// Read the changes push the file's route; the tab bar hidden; nothing that
// approves, keeps, undoes or stages; 44pt targets, names, Reduce Motion,
// Reduce Transparency and contrast, dark and light. A file's diff: its head,
// hunk heads as "−84 +91 · fn" (Q3, the raw @@ in the VoiceOver hint and ⋯ ›
// Copy as patch), signed and numbered lines with the changed words boxed,
// folds kept per hunk on this device that touch no review state (Q4), the
// pager, the AX gutter rule and Increase Contrast's diff. Review E: a long
// press on a line lifts it and opens its menu (Quote in session, Copy line,
// Copy path:line, Open the file here); Quote opens the agent's session with
// "path:line " in the compose line and writes nothing until Return; a scroll
// or a press from Back's edge never opens it; VoiceOver's lines are buttons.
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
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, withIncreaseContrast,
} from "./a11yChecks.js";
import { gutter } from "../src/mobileReviewModel.js";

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
      // Newest first (the mockup's note).
      expect(await texts(ui, `${commits} .m-rv-title`)).toEqual([
        "docs(mobile): note the two-step dock",
        "test(mobile): dock and undock in two steps",
        "fix(mobile): key row holds its place when the keyboard docks",
      ]);
      expect(await lines(ui, `${commits} .m-rv-meta`)).toEqual(["0c91e5a · 1 file · 18m", "7be20d4 · 1 file · 19m", "a1f3c9e · 3 files · 22m"]);
      expect(await ui.page.getAttribute(`${commits} >> nth=2`, "aria-label")).toBe(
        "fix(mobile): key row holds its place when the keyboard docks, commit a1f3c9e, 3 files, 22 minutes ago",
      );
      expect(await ui.page.$$eval(commits, (els) => els.map((e) => e.getAttribute("aria-pressed")))).toEqual(["false", "false", "false"]);
      expect(await ui.page.textContent(".m-rv-sec.commits .m-rv-foot")).toBe("On keyrow-dock, 3 ahead of main. Nothing uncommitted.");

      await ui.page.click(`${commits} >> nth=2`);
      expect(await texts(ui, ".m-rv-sec.files .m-rv-row .m-rv-title")).toEqual(["mobileTyping.js", "mobile.css", "mobileUi.js"]);
      expect(await ui.page.getAttribute(`${commits} >> nth=2`, "aria-pressed")).toBe("true");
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
      expect(await texts(ui, ".m-rv-ntitle > *")).toEqual(["mobile.css", "turn 2 · 2 changes"]);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Review");
      await ui.page.waitForSelector(".m-df-hh");
      expect(await texts(ui, ".m-rv-fmeta > *")).toEqual(["+7", "−2", "·2 changes", "·turn 2", "·a1f3c9e"]);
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

  test("Open the session opens it by the agent card's ref; ⋯ offers only Refresh and Copy summary", async () => {
    const ui = await openReview();
    try {
      await ui.page.click(".m-rv-more");
      const items = (await ui.page.locator('[role="menuitem"]:visible').allTextContents()).map((t) => t.trim());
      expect(items).toEqual(["Refresh", "Copy summary"]);
      await ui.page.keyboard.press("Escape");
      await ui.page.click("body", { position: { x: 5, y: 400 } }).catch(() => {});
      await ui.page.locator('[role="menuitem"]:visible').first().waitFor({ state: "detached" }).catch(() => {});
      const before = ui.backend.calls.length;
      await ui.page.click(".m-rv-open");
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session", null, { timeout: 8000 });
      // The card's ref (agentStore.js: …/holder:hut_sh_termhutdone), not the
      // project's Sessions list: its pane on studio is what opens.
      expect((await navNow(ui)).route).toMatchObject({ view: "session" });
      const after = ui.backend.calls.slice(before).filter((c) => JSON.stringify(c.args ?? {}).includes("hut_sh_termhutdone"));
      expect(after.length).toBeGreaterThan(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("read-only: no control approves, keeps, undoes, stages, stops or deletes — the summary, a file and its ⋯", async () => {
    const ui = await openReview();
    try {
      const names = () => ui.page.$$eval(".m-rv button, .m-rv-chrome button, .m-nav button, .m-menu [role=menuitem]", (els) =>
        els.map((e) => `${e.getAttribute("aria-label") ?? ""} ${e.textContent}`.trim()));
      const bad = /\b(approve|accept|reject|keep|undo|stage|stop|delete|discard)\b/i;
      for (const n of await names()) expect(n).not.toMatch(bad);
      await ui.page.click(".m-rv-read");
      await ui.page.waitForSelector(".m-df-hh");
      await ui.page.click(".m-rv-more");
      await ui.page.waitForSelector(".m-menu [role=menuitem]");
      const onFile = await names();
      expect(onFile.length).toBeGreaterThan(8);
      for (const n of onFile) expect(n).not.toMatch(bad);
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

  // --- a file's diff (review B, C, D; accessibility D) -----------------------

  const TYPING = "ui/src/mobileTyping.js";
  const TYPING_PATH = TYPING;
  /// The summary, then Read the changes: the first file, mobileTyping.js.
  const openFile = async () => {
    const ui = await openReview();
    await ui.page.click(".m-rv-read");
    await ui.page.waitForSelector(".m-df-hh", { timeout: 20_000 });
    return ui;
  };
  const hunk = (n) => `.m-df-hunk:nth-child(${n + 1})`;

  test("review B: the file, then its changes — the head; hunk heads −84 +91 · fn with their counts; the raw @@ is the VoiceOver hint", async () => {
    const ui = await openFile();
    try {
      expect(await texts(ui, ".m-rv-ntitle > *")).toEqual(["mobileTyping.js", "turn 2 · 3 changes"]);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Review");
      expect(await ui.page.textContent(".m-rv-fpath")).toBe("ui/src/mobileTyping.js");
      expect(await ui.page.textContent(".m-rv-fpath b")).toBe("mobileTyping.js");
      expect(await texts(ui, ".m-rv-fmeta > *")).toEqual(["+17", "−3", "·3 changes", "·turn 2", "·a1f3c9e"]);
      expect(await ui.page.getAttribute(".m-rv-fhead", "aria-label")).toBe(
        "mobileTyping.js in ui/src, modified, 17 lines added, 3 removed, 3 changes, turn 2, commit a1f3c9e",
      );
      // Q3: where it starts and the function, never the raw @@ on screen.
      const heads = await ui.page.$$eval(".m-df-hh", (els) => els.map((e) => [...e.querySelectorAll(".at, .fn, .hs")].map((x) => x.textContent)));
      expect(heads).toEqual([["−84 +91", "placeRow(kb)", "+6−2"], ["−140 +154", "mountTyping(host)", "+2−1"], ["−900 +900", "+9"]]);
      expect(await ui.page.$$eval(".m-df", (els) => els.map((e) => e.textContent.includes("@@")))).toEqual([false]);
      const h0 = ui.page.locator(".m-df-hh").first();
      expect(await h0.getAttribute("aria-label")).toBe("Change 1 of 3, placeRow(kb), at line 91, 6 added, 2 removed");
      expect(await h0.getAttribute("aria-description")).toBe("@@ -84,5 +91,9 @@ placeRow(kb)");
      expect(await h0.getAttribute("aria-expanded")).toBe("true");
      // Hunk heads are headings, so VoiceOver's rotor steps change to change.
      expect(await ui.page.$$eval(".m-df-hh", (els) => els.map((e) => e.parentElement.tagName))).toEqual(["H3", "H3", "H3"]);
      const box = await h0.boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(388);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review B: lines signed and numbered (a removed line has none), read as Added / Removed first, the changed words boxed and struck", async () => {
    const ui = await openFile();
    try {
      const rows = await ui.page.$$eval(".m-df-hunk:first-child .m-df-l", (els) => els.map((e) => [
        e.className.replace("m-df-l ", ""), e.querySelector(".ln").textContent, e.querySelector(".sg").textContent,
      ]));
      expect(rows).toEqual([
        ["ctx", "91", " "], ["del", "", "−"], ["del", "", "−"],
        ["add", "92", "+"], ["add", "93", "+"], ["add", "94", "+"], ["add", "95", "+"], ["add", "96", "+"], ["add", "97", "+"],
        ["ctx", "98", " "], ["ctx", "99", " "],
      ]);
      // The gutter is decoration; the words VoiceOver reads come first in the text.
      expect(await ui.page.getAttribute(".m-df-l .ln >> nth=0", "aria-hidden")).toBe("true");
      expect(await ui.page.getAttribute(".m-df-l .sg >> nth=0", "aria-hidden")).toBe("true");
      expect(await texts(ui, ".m-df-hunk:first-child .m-df-l .m-df-vh")).toEqual([
        "Line 91:", "Removed, was line 85:", "Removed, was line 86:", "Added, line 92:", "Added, line 93:", "Added, line 94:",
        "Added, line 95:", "Added, line 96:", "Added, line 97:", "Line 98:", "Line 99:",
      ]);
      const vh = await ui.page.$eval(".m-df-vh", (e) => e.getBoundingClientRect().width);
      expect(vh).toBeLessThanOrEqual(1);
      // mountTyping's removed line and the added one it pairs with: the
      // words that changed boxed; struck through on the removed side.
      const second = hunk(1);
      const del = await ui.page.locator(`${second} .m-df-l.del .w`).allTextContents();
      const add = await ui.page.locator(`${second} .m-df-l.add .w`).allTextContents();
      expect(del.length).toBeGreaterThan(0);
      expect(add.join("")).toContain("visualViewport");
      expect(await ui.page.$eval(".m-df-l.del .w", (e) => getComputedStyle(e).textDecorationLine)).toBe("line-through");
      // The text keeps the characters as typed: no ligatures, wrapped not scrolled.
      const st = await ui.page.$eval(".m-df-l .tx", (e) => [getComputedStyle(e).whiteSpace, getComputedStyle(e).fontVariantLigatures]);
      expect(st).toEqual(["pre-wrap", "none"]);
      expect(await ui.page.evaluate(() => document.querySelector(".m-screen").scrollWidth <= document.querySelector(".m-screen").clientWidth)).toBe(true);
      // Syntax colour, as the editor's grammar reads it.
      expect(await ui.page.locator(".m-df-hunk:first-child .m-df-l .k").first().textContent()).toBe("function");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Q4: a hunk head folds it and says how much it hides; the fold is kept per hunk on this device and touches no review state", async () => {
    const ui = await openFile();
    try {
      const storage = () => ui.page.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter((k) => k !== "hut.mobile.nav").map((k) => [k, localStorage.getItem(k)])));
      const was = await storage();
      const calls = ui.backend.calls.length;
      await ui.page.click(".m-df-hh >> nth=0");
      expect(await ui.page.getAttribute(".m-df-hh >> nth=0", "aria-expanded")).toBe("false");
      expect(await ui.page.textContent(`${hunk(0)} .m-df-fold`)).toBe("11 lines folded · tap to show");
      expect(await ui.page.locator(`${hunk(0)} .m-df-l`).count()).toBe(0);
      expect(await ui.page.getAttribute(".m-df-hh >> nth=1", "aria-expanded")).toBe("true");
      // Focus stays on the head you tapped.
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("m-df-hh"))).toBe(true);
      // Only reviewFolds changed, and only this device: no host call, no
      // review verdict (agentReviewUi.js hut.agentReview.*).
      const now = await storage();
      const folds = JSON.parse(now["hut.mobile.reviewFolds"]);
      expect(Object.keys(folds)).toHaveLength(1);
      expect(Object.keys(folds)[0]).toMatch(/^ui\/src\/mobileTyping\.js#[0-9a-f]{8}$/);
      delete now["hut.mobile.reviewFolds"];
      expect(now).toEqual(was);
      expect(Object.keys(now).some((k) => k.startsWith("hut.agentReview"))).toBe(false);
      expect(ui.backend.calls.slice(calls).map((c) => c.cmd).filter((c) => /write|stage|trash|review|history_write|commit/.test(c))).toEqual([]);

      // Another file and back: it opens as you left it.
      await ui.page.click(".m-rv-pg.next");
      await ui.page.waitForFunction(() => document.querySelector(".m-rv-fpath b")?.textContent === "mobile.css");
      await ui.page.waitForSelector(".m-df-hh");
      expect(await ui.page.$$eval(".m-df-hh", (els) => els.map((e) => e.getAttribute("aria-expanded")))).toEqual(["true", "true"]);
      await ui.page.click(".m-rv-pg.prev");
      await ui.page.waitForFunction(() => document.querySelector(".m-rv-fpath b")?.textContent === "mobileTyping.js");
      await ui.page.waitForSelector(".m-df-hh");
      expect(await ui.page.$$eval(".m-df-hh", (els) => els.map((e) => e.getAttribute("aria-expanded")))).toEqual(["false", "true", "true"]);
      // The fold line unfolds it too.
      await ui.page.click(`${hunk(0)} .m-df-fold`);
      expect(await ui.page.getAttribute(".m-df-hh >> nth=0", "aria-expanded")).toBe("true");
      expect(await ui.page.evaluate(() => localStorage.getItem("hut.mobile.reviewFolds"))).toBe("{}");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the pager: previous dimmed on the first file, the count and what's next, next pages in place (Back still goes to Review); the middle lists every file", async () => {
    const ui = await openFile();
    try {
      expect(await ui.page.getAttribute(".m-rv-pager", "aria-label")).toBe("Files");
      expect(await ui.page.getAttribute(".m-rv-pg.prev", "aria-label")).toBe("Previous file");
      expect(await ui.page.getAttribute(".m-rv-pg.prev", "aria-disabled")).toBe("true");
      expect(await ui.page.getAttribute(".m-rv-pg.next", "aria-label")).toBe("Next file: mobile.css");
      expect(await ui.page.getAttribute(".m-rv-pmid", "aria-label")).toBe("File 1 of 5. Show all files");
      expect(await texts(ui, ".m-rv-pmid > *")).toEqual(["1 of 5", "mobile.css next"]);
      // Previous on the first file goes nowhere.
      await ui.page.click(".m-rv-pg.prev", { force: true });
      expect((await navNow(ui)).route.file).toBe(TYPING);
      for (const sel of [".m-rv-pg.prev", ".m-rv-pg.next", ".m-rv-pmid", ".m-rv-say"]) {
        const b = await ui.page.locator(sel).boundingBox();
        expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(48);
      }

      await ui.page.click(".m-rv-pg.next");
      await ui.page.waitForFunction(() => document.querySelector(".m-rv-pmid b")?.textContent === "2 of 5");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: TARGET, file: "ui/mobile.css" });
      expect(await ui.page.getAttribute(".m-rv-pg.prev", "aria-label")).toBe("Previous file: mobileTyping.js");
      expect(await ui.page.getAttribute(".m-rv-pg.prev", "aria-disabled")).toBeNull();
      expect(await ui.page.getAttribute(".m-rv-pg.next", "aria-label")).toBe("Next file: mobileUi.js");
      expect(await texts(ui, ".m-rv-pmid > *")).toEqual(["2 of 5", "mobileUi.js next"]);

      await ui.page.click(".m-rv-pmid");
      const files = ui.page.locator(".m-menu[aria-label=Files] [role^=menuitem]");
      await files.first().waitFor();
      expect(await files.locator(".txt").evaluateAll((els) => els.map((e) => e.firstChild.textContent))).toEqual([
        "mobileTyping.js", "mobile.css", "mobileUi.js", "mobileTyping.test.js", "mobile.md",
      ]);
      expect(await files.evaluateAll((els) => els.map((e) => e.getAttribute("aria-checked")))).toEqual(["false", "true", "false", "false", "false"]);
      await files.nth(4).click();
      await ui.page.waitForFunction(() => document.querySelector(".m-rv-pmid b")?.textContent === "5 of 5");
      expect(await ui.page.getAttribute(".m-rv-pg.next", "aria-disabled")).toBe("true");
      expect(await texts(ui, ".m-rv-pmid > *")).toEqual(["5 of 5"]);

      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-rv-row.file");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: TARGET });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⋯ on a file: Copy as patch (git's diff, raw @@ and all), Copy path, Fold all / Unfold all; the bubble opens the session by the card's ref", async () => {
    const ui = await openFile();
    try {
      await ui.page.evaluate(() => {
        window.__copied = [];
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void window.__copied.push(t) } });
      });
      expect(await ui.page.getAttribute(".m-rv-more", "aria-label")).toBe("More: copy as patch, copy path, fold all");
      const menu = async () => {
        await ui.page.click(".m-rv-more");
        await ui.page.waitForSelector(".m-menu [role=menuitem]");
        return ui.page.locator(".m-menu [role=menuitem]");
      };
      const first = await menu();
      expect((await first.allTextContents()).map((t) => t.trim())).toEqual(["Copy as patch", "Copy path", "Fold all", "Refresh"]);
      await first.filter({ hasText: "Copy as patch" }).click();
      await ui.page.waitForFunction(() => window.__copied.length === 1);
      const patch = await ui.page.evaluate(() => window.__copied[0]);
      expect(patch).toContain("diff --git a/ui/src/mobileTyping.js b/ui/src/mobileTyping.js");
      expect(patch).toContain("@@ -84,5 +91,9 @@ placeRow(kb)");
      expect(patch).toContain("+  const vv = window.visualViewport;");

      await ui.page.locator(".m-menu").waitFor({ state: "detached" }).catch(() => {});
      await (await menu()).filter({ hasText: "Copy path" }).click();
      await ui.page.waitForFunction(() => window.__copied.length === 2);
      expect(await ui.page.evaluate(() => window.__copied[1])).toBe(TYPING_PATH);

      await ui.page.locator(".m-menu").waitFor({ state: "detached" }).catch(() => {});
      await (await menu()).filter({ hasText: "Fold all" }).click();
      await ui.page.waitForFunction(() => [...document.querySelectorAll(".m-df-hh")].every((e) => e.getAttribute("aria-expanded") === "false"));
      await ui.page.locator(".m-menu").waitFor({ state: "detached" }).catch(() => {});
      const again = await menu();
      expect((await again.allTextContents()).map((t) => t.trim())).toContain("Unfold all");
      await again.filter({ hasText: "Unfold all" }).click();
      await ui.page.waitForFunction(() => [...document.querySelectorAll(".m-df-hh")].every((e) => e.getAttribute("aria-expanded") === "true"));

      const before = ui.backend.calls.length;
      expect(await ui.page.getAttribute(".m-rv-say", "aria-label")).toBe("Say something about this file in the session");
      await ui.page.click(".m-rv-say");
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session", null, { timeout: 8000 });
      expect(ui.backend.calls.slice(before).some((c) => JSON.stringify(c.args ?? {}).includes("hut_sh_termhutdone"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility C, D: at an AX size the line numbers give their column to the code (still read out), the hunk head wraps, the pager drops the next name", async () => {
    const ui = await openFile();
    try {
      const cols = () => ui.page.$eval(".m-df-l", (e) => getComputedStyle(e).gridTemplateColumns.split(" ").slice(0, 2).join(" "));
      const g = gutter(null).columns.split(" ").slice(0, 2).join(" ");
      expect(await cols()).toBe(g);
      expect(await ui.page.$eval(".m-df-l .ln", (e) => getComputedStyle(e).visibility)).toBe("visible");
      await ui.page.evaluate(() => (document.documentElement.dataset.ax = "AX1"));
      const ax = gutter("AX1");
      expect(ax.numbers).toBe(false);
      expect(await cols()).toBe(ax.columns.split(" ").slice(0, 2).map((c) => (c === "0" ? "0px" : c)).join(" "));
      expect(await ui.page.$eval(".m-df-l .ln", (e) => getComputedStyle(e).visibility)).toBe("hidden");
      expect(await ui.page.$eval(".m-df-l .sg", (e) => getComputedStyle(e).visibility)).toBe("visible");
      expect(await ui.page.textContent(".m-df-l.add .m-df-vh")).toBe("Added, line 92: ");
      expect(await ui.page.$eval(".m-df-hh .fn", (e) => getComputedStyle(e).flexBasis)).toBe("100%");
      expect(await ui.page.$eval(".m-df-hh", (e) => getComputedStyle(e).flexWrap)).toBe("wrap");
      expect(await ui.page.isVisible(".m-rv-pmid .next")).toBe(false);
      expect(await texts(ui, ".m-rv-fmeta > :not(.m-rv-num):is(:not([style*=none]))")).toContain("·turn 2");
      expect(await ui.page.isVisible(".m-rv-fm.changes")).toBe(false);
      await assertTargets(ui.page, ".m-rv.file");
      await assertTargets(ui.page, ".m-rv-chrome");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility D: Increase Contrast strengthens what isn't colour — a 5pt stripe, bolder signs, changed words outlined, removed lines at full strength", async () => {
    const ui = await openFile();
    try {
      const look = () => ui.page.evaluate(() => {
        const cs = (s) => getComputedStyle(document.querySelector(s));
        return {
          stripe: cs(".m-df-l.add").boxShadow, sign: cs(".m-df-l.add .sg").fontWeight,
          word: cs(".m-df-l.add .w").boxShadow, del: cs(".m-df-l.del .tx").color, text: cs(".m-df").color,
          line: cs(".m-df-hh").borderBottomWidth,
        };
      });
      const plain = await look();
      expect(plain.stripe).toContain("3px 0px 0px 0px");
      expect(plain.word).toBe("none");
      expect(plain.del).not.toBe(plain.text);
      await withIncreaseContrast(ui.page, async () => {
        const more = await look();
        expect(more.stripe).toContain("5px 0px 0px 0px");
        expect(Number(more.sign)).toBeGreaterThanOrEqual(800);
        expect(more.word).toContain("0px 0px 0px 1px");
        expect(more.del).toBe(more.text);
        expect(more.line).toBe("1px");
        await assertContrast(ui.page, [".m-df-l.add .sg", ".m-df-l.del .sg", ".m-df-hh .at", ".m-df-l .ln", ".m-rv-fmeta"]);
      });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file: 44×44 targets and names; Reduce Motion; Reduce Transparency; contrast, dark and light", async () => {
    const ui = await openFile();
    try {
      await ui.page.click(".m-df-hh >> nth=2"); // one folded, so its line is measured too
      for (const scope of [".m-rv.file", ".m-rv-chrome"]) {
        await assertTargets(ui.page, scope);
        await assertNames(ui.page.locator(scope));
      }
      await assertReducedTransparency(ui.page, [".m-rv-pager", ".m-rv-say"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await ui.page.waitForTimeout(300);
      await assertReducedMotion(ui.page, [".m-df-hh", ".m-rv-pager", ".m-rv-say"]);
      await assertContrast(ui.page, [
        ".m-rv-fpath", ".m-rv-fpath b", ".m-rv-fmeta", ".m-rv-fmeta .plus", ".m-rv-fmeta .minus",
        ".m-df-hh .at", ".m-df-hh .fn", ".m-df-hh .plus", ".m-df-hh .minus", ".m-df-fold",
        ".m-df-l.ctx .tx", ".m-df-l.add .tx", ".m-df-l.del .tx", ".m-df-l .ln", ".m-df-l.add .sg", ".m-df-l.del .sg",
        ".m-rv-pmid b", ".m-rv-pmid .next span", ".m-rv-ntitle small",
      ]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // --- review E: a long press on a line ----------------------------------------------

  const CSS_PATH = "ui/mobile.css";
  /// mobile.css's diff (the second file), as the pager reaches it.
  const openCss = async () => {
    const ui = await openFile();
    await ui.page.click(".m-rv-pg.next");
    await ui.page.waitForFunction(() => document.querySelector(".m-rv-pmid b")?.textContent === "2 of 5");
    await ui.page.waitForSelector('.m-df-l[data-ln="517"]', { timeout: 20_000 });
    await ui.page.evaluate(() => {
      window.__copied = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void window.__copied.push(t) } });
    });
    return ui;
  };
  const line = (ln) => `.m-df-l[data-ln="${ln}"]`;
  /// Press `sel` and hold `ms` (moving `dx`, `dy` on the way), at `x` if given.
  const hold = async (ui, sel, { ms = 700, dx = 0, dy = 0, x = null } = {}) => {
    const b = await ui.page.locator(sel).first().boundingBox();
    const px = x ?? b.x + b.width / 2, py = b.y + b.height / 2;
    await ui.page.mouse.move(px, py);
    await ui.page.mouse.down();
    if (dx || dy) await ui.page.mouse.move(px + dx, py + dy, { steps: 4 });
    await ui.page.waitForTimeout(ms);
    await ui.page.mouse.up();
  };
  const items = async (ui) => (await ui.page.locator(".m-menu [role=menuitem]").allTextContents()).map((t) => t.trim());
  const writes = (ui) => ui.backend.callsOf("pty_write").map((w) => w.data).join("");

  test("review E: a long press on a line lifts it over a veil and opens its menu — Quote in session first, Copy line, Copy path:line, Open the file here", async () => {
    const ui = await openCss();
    try {
      await hold(ui, line(517));
      await ui.page.waitForSelector(".m-menu.m-rv-lmenu");
      expect(await ui.page.textContent(".m-rv-lmenu .m-rv-mcap")).toBe("mobile.css · line 517 · added");
      expect(await ui.page.getAttribute(".m-rv-lmenu", "aria-label")).toBe("Line 517 of mobile.css");
      expect(await items(ui)).toEqual(["Quote in session", "Copy line", "Copy path:line", "Open the file here"]);
      expect(await ui.page.getAttribute(".m-rv-lmenu .m-menu-row >> nth=0", "class")).toContain("m-rv-first");
      expect(await ui.page.getAttribute(line(517), "class")).toContain("pressed");
      // Lifted: the line drawn again over the veil, where it was; the rest dimmed behind.
      expect(await ui.page.textContent(".m-rv-lifted .m-df-l .tx")).toContain("transition: bottom .25s");
      const lineBox = await ui.page.locator(line(517)).boundingBox();
      const liftBox = await ui.page.locator(".m-rv-lifted").boundingBox();
      expect(Math.abs(liftBox.y - lineBox.y)).toBeLessThan(2);
      expect(await ui.page.$eval(".m-menu-catch", (e) => getComputedStyle(e).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
      expect((await ui.page.locator(".m-rv-lmenu").boundingBox()).x).toBe(64);
      // Read-only: nothing here approves, keeps, undoes or stops.
      expect((await items(ui)).some((t) => /approve|keep|undo|stage|stop|delete|accept|reject/i.test(t))).toBe(false);
      await assertTargets(ui.page, ".m-rv-lmenu");
      await assertNames(ui.page.locator(".m-rv-lmenu"));
      await ui.page.keyboard.press("Escape");
      await ui.page.locator(".m-rv-lmenu").waitFor({ state: "detached" });
      expect(await ui.page.getAttribute(line(517), "class")).not.toContain("pressed");
      expect(await ui.page.$(".m-rv-lifted")).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: Quote in session opens the agent's session with \"ui/mobile.css:517 \" in the compose line, focused; nothing is written until Return, then exactly that", async () => {
    const ui = await openCss();
    try {
      await hold(ui, line(517));
      await ui.page.waitForSelector(".m-rv-lmenu");
      const before = ui.backend.calls.length;
      await ui.page.locator(".m-rv-lmenu [role=menuitem]", { hasText: "Quote in session" }).click();
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session", null, { timeout: 8000 });
      expect((await navNow(ui)).route).toMatchObject({ view: "session" });
      expect(ui.backend.calls.slice(before).some((c) => JSON.stringify(c.args ?? {}).includes("hut_sh_termhutdone"))).toBe(true);
      await ui.page.waitForSelector(".m-compose:not([hidden])", { timeout: 8000 });
      const f = await ui.page.evaluate(() => {
        const el = document.querySelector(".m-compose-field");
        return { value: el.value, focused: document.activeElement === el, caret: el.selectionStart };
      });
      expect(f).toEqual({ value: "ui/mobile.css:517 ", focused: true, caret: "ui/mobile.css:517 ".length });
      await ui.page.waitForTimeout(400);
      expect(writes(ui)).toBe("");
      await ui.page.type(".m-compose-field", "why the easing?");
      expect(writes(ui)).toBe("");
      await ui.page.press(".m-compose-field", "Enter");
      await ui.page.waitForFunction(() => true);
      await ui.page.waitForTimeout(300);
      expect(writes(ui)).toBe("ui/mobile.css:517 why the easing?\r");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: the bubble opens the session with \"In <path>: \" started; nothing sent", async () => {
    const ui = await openCss();
    try {
      await ui.page.click(".m-rv-say");
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session", null, { timeout: 8000 });
      await ui.page.waitForSelector(".m-compose:not([hidden])", { timeout: 8000 });
      expect(await ui.page.inputValue(".m-compose-field")).toBe(`In ${CSS_PATH}: `);
      await ui.page.waitForTimeout(300);
      expect(writes(ui)).toBe("");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: Copy line copies the line as it reads; Copy path:line copies \"ui/mobile.css:517\"; a removed line says the number it had", async () => {
    const ui = await openCss();
    try {
      const pick = async (sel, label) => {
        await hold(ui, sel);
        await ui.page.waitForSelector(".m-rv-lmenu");
        await ui.page.locator(".m-rv-lmenu [role=menuitem]", { hasText: label }).click();
        await ui.page.locator(".m-rv-lmenu").waitFor({ state: "detached" });
      };
      await pick(line(517), "Copy line");
      await ui.page.waitForFunction(() => window.__copied.length === 1);
      expect(await ui.page.evaluate(() => window.__copied[0])).toBe("  transition: bottom .25s cubic-bezier(.2, .8, .2, 1);");
      await pick(line(517), "Copy path:line");
      await ui.page.waitForFunction(() => window.__copied.length === 2);
      expect(await ui.page.evaluate(() => window.__copied[1])).toBe(`${CSS_PATH}:517`);
      const del = ".m-df-hunk:nth-child(1) .m-df-l.del";
      await hold(ui, del);
      await ui.page.waitForSelector(".m-rv-lmenu");
      expect(await ui.page.textContent(".m-rv-lmenu .m-rv-mcap")).toBe("mobile.css · was line 516 · removed");
      await ui.page.locator(".m-rv-lmenu [role=menuitem]", { hasText: "Copy path:line" }).click();
      await ui.page.waitForFunction(() => window.__copied.length === 3);
      expect(await ui.page.evaluate(() => window.__copied[2])).toBe(`${CSS_PATH}:516 (removed)`);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: Open the file here opens the project's editor at that line", async () => {
    const ui = await openCss();
    try {
      await hold(ui, line(517));
      await ui.page.waitForSelector(".m-rv-lmenu");
      await ui.page.locator(".m-rv-lmenu [role=menuitem]", { hasText: "Open the file here" }).click();
      await ui.page.waitForFunction(() => document.body.dataset.mview === "project", null, { timeout: 8000 });
      expect((await navNow(ui)).route).toMatchObject({ view: "project", pane: "editor" });
      await ui.page.waitForFunction(() => document.querySelector("#editor-pane .cm-content")?.textContent.length > 0, null, { timeout: 8000 }).catch(() => {});
      expect(writes(ui)).toBe("");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: a scroll, a short tap, or a press from Back's edge never opens a line's menu", async () => {
    const ui = await openCss();
    try {
      await hold(ui, line(517), { dy: 30 }); // moved: a scroll
      await hold(ui, line(517), { ms: 150 }); // a tap
      await hold(ui, line(517), { x: 8 }); // Back's edge (mobileNav.js EDGE)
      await ui.page.waitForTimeout(300);
      expect(await ui.page.$(".m-rv-lmenu")).toBeNull();
      expect(await ui.page.$(".m-df.m-df-lifting")).toBeNull();
      // A scroll of the page while held cancels it too.
      const b = await ui.page.locator(line(517)).boundingBox();
      await ui.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await ui.page.mouse.down();
      await ui.page.evaluate(() => {
        const s = document.querySelector(".m-screen");
        s.scrollTop += 40;
        s.dispatchEvent(new Event("scroll"));
      });
      await ui.page.waitForTimeout(700);
      await ui.page.mouse.up();
      expect(await ui.page.$(".m-rv-lmenu")).toBeNull();
      expect(writes(ui)).toBe("");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E with VoiceOver: no long press — each line is a button (\"menu\") whose double-tap opens the same menu; a right click and the menu key do too", async () => {
    const ui = await openCss();
    try {
      await ui.page.evaluate(() => (document.documentElement.dataset.vo = ""));
      await ui.page.waitForFunction(() => document.querySelector('.m-df-l[data-ln="517"]')?.getAttribute("role") === "button");
      expect(await ui.page.getAttribute(line(517), "aria-haspopup")).toBe("menu");
      expect(await ui.page.textContent(`${line(517)} .m-df-vh`)).toBe("Added, line 517: ");
      await ui.page.click(line(517)); // VoiceOver's double-tap is a click
      await ui.page.waitForSelector(".m-rv-lmenu");
      expect(await items(ui)).toEqual(["Quote in session", "Copy line", "Copy path:line", "Open the file here"]);
      await ui.page.keyboard.press("Escape");
      await ui.page.locator(".m-rv-lmenu").waitFor({ state: "detached" });
      await ui.page.focus(line(518));
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".m-rv-lmenu");
      expect(await ui.page.textContent(".m-rv-lmenu .m-rv-mcap")).toBe("mobile.css · line 518 · added");
      await ui.page.keyboard.press("Escape");
      await ui.page.locator(".m-rv-lmenu").waitFor({ state: "detached" });
      await ui.page.evaluate(() => delete document.documentElement.dataset.vo);
      await ui.page.waitForFunction(() => !document.querySelector('.m-df-l[data-ln="517"]').hasAttribute("role"));
      // Off again: a tap is only a tap; a right click still opens it.
      await ui.page.click(line(517));
      await ui.page.waitForTimeout(200);
      expect(await ui.page.$(".m-rv-lmenu")).toBeNull();
      await ui.page.click(line(515), { button: "right" });
      await ui.page.waitForSelector(".m-rv-lmenu");
      expect(await ui.page.textContent(".m-rv-lmenu .m-rv-mcap")).toBe("mobile.css · line 515 · unchanged");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("review E: the menu's 44pt rows and names; Reduce Motion (the lift doesn't move); Reduce Transparency; contrast, dark and light", async () => {
    const ui = await openCss();
    try {
      await hold(ui, line(517));
      await ui.page.waitForSelector(".m-rv-lmenu");
      await assertTargets(ui.page, ".m-rv-lmenu");
      await assertReducedTransparency(ui.page, [".m-rv-lmenu"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await assertContrast(ui.page, [".m-rv-lmenu .m-rv-mcap", ".m-rv-lmenu .m-menu-row .txt"]);
      await ui.page.keyboard.press("Escape");
      await ui.page.locator(".m-rv-lmenu").waitFor({ state: "detached" });
      // Reduce Motion: the dim is there at once, nothing eases.
      await ui.page.emulateMedia({ reducedMotion: "reduce" });
      await hold(ui, line(517));
      await ui.page.waitForSelector(".m-rv-lmenu");
      await assertReducedMotion(ui.page, [".m-df-l", ".m-df-hh"]);
      await assertReducedMotion(ui.page, [".m-rv-lifted"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
