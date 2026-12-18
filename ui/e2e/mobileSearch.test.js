// The iPhone's Search tab (ui/src/mobileSearch.js over mobileSearchModel.js;
// design/iphone/search.html A, B, C), on the fake backend with the iPhone
// world at 390×844. Pinned: opening the tab leaves the keyboard down (the
// field isn't focused); the scopes in a fixed order, counting as you type
// and dimmed when empty; results grouped sessions → projects → commands →
// files, the match marked, files asked of every connected project and of no
// server that's down; Return opens the first result (Q24) through
// openFromSearch, and Back returns to Search with the query kept; recent
// searches and places opened saved on the device; no results says what was
// searched and that pi is down, with Reconnect pi; Clear and Close; 44pt
// targets, names, Reduce Motion, Reduce Transparency and contrast, dark and
// light.
//
// The old Search's test (projects, files in the open project, commands)
// moved here from mobileShell.test.js, rewritten for this screen.
// The pure parts are pinned in ui/test/mobileSearchModel.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { connOf } from "./iphoneWorld.js";
import { seedSearchRecents } from "./mockupStates.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, withIncreaseContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
const view = (ui) => ui.page.evaluate(() => ({ tab: document.body.dataset.mtab, view: document.body.dataset.mview }));
const focused = (ui) => ui.page.evaluate(() => document.activeElement?.classList.contains("m-sinput") ?? false);
const stored = (ui, key) => ui.page.evaluate((k) => JSON.parse(localStorage.getItem(`hut.mobile.${k}`) ?? "null"), key);

/// Boot on Now with the mockup's insets, then open Search.
async function openSearch() {
  const ui = await bootPhone(pw, { world: "iphone" });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  // The world in: every project, and the servers' states (pi down).
  await ui.page.evaluate(async () => {
    const { anchorsSnapshot } = await import("/src/anchors.js");
    const { remoteStatus } = await import("/src/remoteUi.js");
    const ready = () => {
      const { anchors } = anchorsSnapshot();
      return anchors.length === 7 && anchors.every((a) => remoteStatus.get(a.connection));
    };
    for (let i = 0; i < 150 && !ready(); i++) await new Promise((r) => setTimeout(r, 100));
  });
  await ui.page.click("#m-tab-search");
  await ui.page.waitForSelector(".m-srch");
  return ui;
}

/// Type into the field as a person does (it focuses on the tap).
async function type(ui, q) {
  await ui.page.click(".m-sinput");
  await ui.page.fill(".m-sinput", "");
  await ui.page.keyboard.type(q);
}

describe.skipIf(!ready)("the iPhone's Search tab", () => {
  test("search A: the tab opens with the keyboard down — the field at the bottom, unfocused; the scopes; recents and recently opened", async () => {
    const ui = await openSearch();
    try {
      expect(await view(ui)).toEqual({ tab: "search", view: "search" });
      await sleep(300); // past the router's own focus
      expect(await focused(ui)).toBe(false);
      expect(await ui.page.textContent(".m-srch .m-ltitle")).toBe("Search");
      // The field: where the tab bar was, the other tabs folded beside it.
      expect(await ui.page.getAttribute(".m-sinput", "placeholder")).toBe("Search all servers");
      const fold = await box(ui, ".m-tfold");
      const field = await box(ui, ".m-tsfield");
      expect([Math.round(fold.x), Math.round(fold.width), Math.round(field.x - fold.x - fold.width), Math.round(390 - field.x - field.width), Math.round(field.height)])
        .toEqual([21, 50, 10, 21, 50]);
      expect(field.y).toBeGreaterThan(700);
      expect(await ui.page.isVisible(".m-sclose")).toBe(false);
      expect(await ui.page.isVisible(".m-sclear")).toBe(false);
      // The scopes, All on; no counts before you type.
      expect(await texts(ui, ".m-sscope")).toEqual(["All", "Sessions", "Projects", "Files", "Commands"]);
      expect(await ui.page.$$eval(".m-sscope", (els) => els.map((e) => e.getAttribute("aria-pressed")))).toEqual(["true", "false", "false", "false", "false"]);
      expect(await ui.page.getAttribute(".m-sscopes", "aria-label")).toBe("Scope");
      // Recents, from this device.
      await seedSearchRecents(ui.page);
      await sleep(300);
      expect(await focused(ui)).toBe(false);
      expect(await texts(ui, ".m-srecents h2")).toEqual(["Recent searches"]);
      expect(await texts(ui, ".m-srecents .m-srow-title")).toEqual(["hostkey", "mobileNav", "cargo test"]);
      expect(await texts(ui, ".m-sopened .m-srow-title")).toEqual(["term.hut · claude", "keyRow.js", "vtparse", "New agent in hut-server"]);
      expect(await texts(ui, ".m-sopened time")).toEqual(["2m", "1h", "3h", "Yesterday"]);
      // Each names its kind in words; the session carries its live state.
      expect(await texts(ui, '.m-sopened .m-srow[data-kind="session"] .m-state')).toEqual(["Waiting on you"]);
      expect(await ui.page.getAttribute('.m-sopened .m-srow[data-kind="session"]', "aria-label")).toBe("Session: claude in term.hut, waiting on you, studio");
      expect(await texts(ui, '.m-sopened .m-srow[data-kind="file"] .m-srow-meta > span')).toEqual(["File", "·", "ui/src", "·", "term.hut"]);
      // A recent search runs again with one tap, without raising the keyboard.
      await ui.page.click('.m-srecent:has-text("hostkey")');
      await ui.page.waitForSelector('.m-srow[data-kind="file"]');
      expect(await ui.page.inputValue(".m-sinput")).toBe("hostkey");
      expect(await focused(ui)).toBe(false);
      expect(await texts(ui, '.m-srow[data-kind="file"] .m-srow-title')).toEqual(["hostkey.rs"]);
      // Clear forgets them.
      await ui.page.fill(".m-sinput", "");
      await ui.page.dispatchEvent(".m-sinput", "input");
      await ui.page.click('.m-srecents .m-ssec-more');
      await ui.page.waitForFunction(() => !document.querySelector(".m-srecents"));
      expect(await stored(ui, "searchRecents")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("search B: typing filters — counts on the scopes, a kind with none dimmed in place; sessions → commands → files, the match marked; files from every connected project, none from pi", async () => {
    const ui = await openSearch();
    try {
      await type(ui, "key");
      await ui.page.waitForSelector('.m-srow[data-kind="file"]');
      expect(await focused(ui)).toBe(true);
      // Typing: the title steps aside, Close takes the folded tabs' place, Clear is in the field.
      expect(await ui.page.isVisible(".m-srch .m-ltitle")).toBe(false);
      expect(await ui.page.isVisible(".m-sclose")).toBe(true);
      expect(await ui.page.isVisible(".m-tfold")).toBe(false);
      expect(await ui.page.isVisible(".m-sclear")).toBe(true);
      // The scopes keep their order; each counts.
      expect(await ui.page.$$eval(".m-sscope", (els) => els.map((e) => [e.dataset.scope, e.querySelector("small")?.textContent ?? null, e.classList.contains("none")])))
        .toEqual([["all", "6", false], ["sessions", "1", false], ["projects", null, true], ["files", "2", false], ["commands", "3", false]]);
      expect(await ui.page.getAttribute('.m-sscope[data-scope="projects"]', "aria-label")).toBe("Projects, none");
      expect(await texts(ui, ".m-ssec h2")).toEqual(["Sessions", "Commands", "Files"]);
      // A session: project · agent · server, its state as shape + word, the line it said.
      expect(await texts(ui, '.m-srow[data-kind="session"] .m-srow-title')).toEqual(["term.hut · claude · studio"]);
      expect(await texts(ui, '.m-srow[data-kind="session"] .m-state')).toEqual(["Done"]);
      expect(await texts(ui, '.m-srow[data-kind="session"] mark')).toEqual(["key"]);
      expect(await texts(ui, '.m-srow[data-kind="command"] .m-srow-title')).toEqual(["Customize key rows", "Copy this iPhone's key", "Keyboard"]);
      // Two keyRow.js-like names can't be confused: each says where it lives.
      expect(await texts(ui, '.m-srow[data-kind="file"] .m-srow-title')).toEqual(["keyRow.js", "hostkey.rs"]);
      expect(await texts(ui, '.m-srow[data-kind="file"] .m-srow-meta')).toEqual(["ui/src·term.hut", "src/ssh·hut-server"]);
      expect(await texts(ui, '.m-srow[data-kind="file"] mark')).toEqual(["key", "key"]);
      // Files: asked of each project on a connected server; pi is down.
      const roots = ui.backend.callsOf("fs_search").filter((c) => c.query === "key").map((c) => c.root).sort();
      expect(roots).toEqual(["/Users/hutson/code/dotfiles", "/Users/hutson/code/hut-docs", "/Users/hutson/code/term.hut", "/home/dev/code/hut-server", "/home/dev/code/vtparse"]);
      expect(ui.backend.callsOf("fs_search").some((c) => c.conn?.host === connOf("pi").host)).toBe(false);
      // A scope narrows; the counts stay; a kind's whole list.
      await ui.page.click('.m-sscope[data-scope="files"]');
      expect(await texts(ui, ".m-ssec h2")).toEqual(["Files"]);
      expect(await ui.page.getAttribute('.m-sscope[data-scope="files"]', "aria-pressed")).toBe("true");
      expect(await ui.page.$eval('.m-sscope[data-scope="all"] small', (e) => e.textContent)).toBe("6");
      // The field stands on the keyboard.
      await ui.page.evaluate(() => {
        document.documentElement.style.setProperty("--m-kb", "336px");
        document.body.toggleAttribute("data-mkb", true);
      });
      const f = await box(ui, ".m-tsfield");
      expect(Math.round(f.y + f.height)).toBe(844 - 336 - 10);
      const c = await box(ui, ".m-sclose");
      expect([Math.round(c.width), Math.round(c.height), Math.round(390 - c.x - c.width)]).toEqual([50, 50, 21]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Show all narrows to the kind; Clear empties the field and keeps the keyboard; Close puts it down and clears", async () => {
    const ui = await openSearch();
    try {
      await type(ui, "e");
      await ui.page.waitForSelector(".m-ssec-more");
      const before = await ui.page.$$eval(".m-ssec", (els) => els.map((e) => e.querySelector("h2").textContent));
      const g = await ui.page.$eval(".m-ssec:has(.m-ssec-more)", (e) => e.querySelector("h2").textContent);
      expect(before.length).toBeGreaterThan(1);
      await ui.page.click(".m-ssec:has(.m-ssec-more) .m-ssec-more");
      expect(await texts(ui, ".m-ssec h2")).toEqual([g]);
      expect(await ui.page.getAttribute(".m-sscope.on", "data-scope")).toBe(g.toLowerCase());
      // Clear: the field empties, still focused.
      await ui.page.click(".m-sclear");
      expect(await ui.page.inputValue(".m-sinput")).toBe("");
      expect(await focused(ui)).toBe(true);
      // Close: the keyboard goes down, the field empties, the tabs fold back.
      await ui.page.keyboard.type("vt");
      await ui.page.click(".m-sclose");
      expect(await focused(ui)).toBe(false);
      expect(await ui.page.inputValue(".m-sinput")).toBe("");
      expect(await ui.page.isVisible(".m-tfold")).toBe(true);
      expect(await ui.page.isVisible(".m-srch .m-ltitle")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Return opens the first result (Q24) on its own tab, with Back to Search; the search is saved, and so is the place", async () => {
    const ui = await openSearch();
    try {
      await type(ui, "hut-docs");
      await ui.page.waitForSelector('.m-srow[data-kind="project"]');
      // No Top hit row: the first group's first row is what Return opens.
      expect(await texts(ui, ".m-ssec h2")).toEqual(["Projects", "Commands"]);
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => document.body.dataset.mview === "project");
      expect((await view(ui)).tab).toBe("projects");
      const nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(nav.route).toMatchObject({ view: "project", id: "hutdocs" });
      expect(await stored(ui, "searchRecents")).toEqual(["hut-docs"]);
      expect((await stored(ui, "searchOpened"))[0]).toMatchObject({ kind: "project", key: "hutdocs" });
      // Back: Search, as you left it, the keyboard down.
      const back = ui.page.locator(".m-nav .m-back");
      expect(await back.getAttribute("aria-label")).toBe("Back to Search");
      await back.click();
      await ui.page.waitForSelector(".m-srch");
      expect(await view(ui)).toEqual({ tab: "search", view: "search" });
      expect(await ui.page.inputValue(".m-sinput")).toBe("hut-docs");
      await sleep(300);
      expect(await focused(ui)).toBe(false);
      // A session opens too, by its ref, with Back to Search.
      await type(ui, "codex");
      await ui.page.waitForSelector('.m-srow[data-kind="session"]');
      await ui.page.click('.m-srow[data-kind="session"]');
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
      expect((await view(ui)).tab).toBe("projects");
      expect(await stored(ui, "searchRecents")).toEqual(["codex", "hut-docs"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("search C: no results says what was searched and why — pi is down — with Reconnect pi; Return put the keyboard down", async () => {
    const ui = await openSearch();
    try {
      await type(ui, "deploy-staging");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".m-sempty");
      expect(await focused(ui)).toBe(false);
      expect(await view(ui)).toEqual({ tab: "search", view: "search" });
      expect(await ui.page.textContent(".m-sempty h2")).toBe("No results for “deploy-staging”");
      expect(await ui.page.textContent(".m-sempty-searched")).toBe("Searched sessions, projects and commands on studio and box, and file names in 5 projects.");
      expect(await ui.page.textContent(".m-sempty-why")).toBe("pi is disconnected, so its 2 projects weren't searched.");
      expect(await ui.page.textContent(".m-sempty-why b")).toBe("pi is disconnected,");
      expect(await ui.page.getAttribute(".m-sempty-why .m-glyph", "class")).toBe("m-glyph error");
      expect(await ui.page.$$eval(".m-sscope", (els) => els.map((e) => [e.textContent, e.classList.contains("none")])))
        .toEqual([["All0", false], ["Sessions", true], ["Projects", true], ["Files", true], ["Commands", true]]);
      expect(await stored(ui, "searchRecents")).toEqual(["deploy-staging"]);
      const btn = await box(ui, ".m-sempty-btn");
      expect(btn.height).toBeGreaterThanOrEqual(50);
      expect(await ui.page.textContent(".m-sempty-btn")).toBe("Reconnect pi");
      await ui.page.click(".m-sempty-btn");
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("pi back: its projects are searched too, and nothing is the reason", async () => {
    const ui = await openSearch();
    try {
      ui.backend.emit("remote://state", { conn: connOf("pi"), state: "connected" });
      await type(ui, "deploy-staging");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".m-sempty");
      expect(await ui.page.textContent(".m-sempty-searched")).toBe("Searched sessions, projects and commands on studio, box and pi, and file names in 7 projects.");
      expect(await ui.page.locator(".m-sempty-why").count()).toBe(0);
      expect(await ui.page.locator(".m-sempty-btn").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, one sentence per row, Reduce Motion, Reduce Transparency, contrast dark and light", async () => {
    const ui = await openSearch();
    try {
      await seedSearchRecents(ui.page);
      await assertTargets(ui.page, ".m-screen");
      await assertTargets(ui.page, ".m-tabbar");
      await assertNames(ui.page.locator(".m-screen"));
      await assertNames(ui.page.locator(".m-tabbar"));
      const snap = await ui.page.locator(".m-sopened .m-slist").ariaSnapshot();
      expect(snap).toContain('button "Session: claude in term.hut, waiting on you, studio"');
      expect(snap).not.toContain("Waiting on you\n");
      await assertContrast(ui.page, [".m-srch .m-ltitle", ".m-ssec-head h2", ".m-ssec-more", ".m-srow-title", ".m-srow-meta .m-kind", ".m-srow-meta .m-state", ".m-srow-trail time", ".m-sscope.on", ".m-sscope:not(.on)"]);
      await type(ui, "codex");
      await ui.page.waitForSelector('.m-srow[data-kind="session"] .m-glyph.working');
      await assertTargets(ui.page, ".m-screen");
      await assertTargets(ui.page, ".m-tabbar");
      await assertNames(ui.page.locator(".m-tabbar"));
      await assertContrast(ui.page, [".m-srow-title", ".m-srow-q", ".m-sscope small", ".m-sinput"]);
      await withIncreaseContrast(ui.page, () => assertContrast(ui.page, [".m-srow-title", ".m-srow-meta .m-state"]));
      await assertReducedMotion(ui.page, ['.m-srow[data-kind="session"] .m-glyph.working']);
      // (Reduce Motion's 0.01ms transitions would catch the glass mid-change.)
      await ui.page.emulateMedia({ reducedMotion: null });
      await assertReducedTransparency(ui.page, [".m-sclose", ".m-tsfield"]);
      await ui.page.click(".m-sclose");
      await assertReducedTransparency(ui.page, [".m-tfold", ".m-tsfield"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await type(ui, "deploy-staging");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".m-sempty");
      await assertTargets(ui.page, ".m-screen");
      await assertContrast(ui.page, [".m-sempty h2", ".m-sempty-searched", ".m-sempty-why"]);
      // The primary is the tint: a11yChecks.js's light source sets no accent
      // (themes.js makeTheme leaves --accent "undefined"), so it's measured
      // in Default (dark) only, as mobileProject.test.js does.
      await assertContrast(ui.page, [".m-sempty-btn span"], 4.5, { appearances: ["dark"] });
      // Nothing here answers, stops or removes an agent.
      const labels = await ui.page.$$eval(".m-screen button, .m-tabbar button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      for (const l of labels) expect(l).not.toMatch(/approve|stop|kill|delete|remove/i);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Larger Text: the rows' text grows with --m-type and wraps at the AX sizes", async () => {
    const ui = await openSearch();
    try {
      await type(ui, "key");
      await ui.page.waitForSelector('.m-srow[data-kind="command"]');
      const size = () => ui.page.$eval('.m-srow[data-kind="command"] .m-srow-title', (e) => parseFloat(getComputedStyle(e).fontSize));
      expect(await size()).toBe(17);
      await ui.page.evaluate(() => {
        document.documentElement.style.setProperty("--m-type", "2");
        document.documentElement.dataset.ax = "AX3";
      });
      expect(await size()).toBe(34);
      expect(await ui.page.$eval('.m-srow[data-kind="command"] .m-srow-title', (e) => getComputedStyle(e).whiteSpace)).toBe("normal");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
