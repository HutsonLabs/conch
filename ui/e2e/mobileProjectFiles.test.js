// The iPhone's Files segment (design/iphone/project.html B; PJ2), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world (iphoneWorld.js FILES: term.hut/ui/src with themes 14 items and
// workers 3, then the files with their sizes and ages; the git letters from
// CHANGES' status: keyRow.js and mobileNav.js modified).
//
// Pinned: the folder in the route (`path`), breadcrumbs (each 44pt, the last
// where you are; a tap goes up), folders first with their counts, files with
// size · age and the git letter, a tap on a folder going in, a tap on a file
// opening it in today's editor with Back coming back to the folder, the
// field finding files by name, the language server's label and state, and
// the accessibility checks in dark and light.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import { iphoneWorld, PROJECTS } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMHUT = PROJECTS.find((p) => p.id === "termhut");
const STUDIO_TAG = "hutson@studio:0"; // hostPaths.js hostKey: no port is 0
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const route = async (ui) => (await navNow(ui)).route;
const row = (path) => `.m-fl-row[data-path="${path}"]`;
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.("input, textarea, .xterm-helper-textarea"));

/// Boot on term.hut's Files at `path`, the status service answering a poke
/// with the world's snapshot.
async function openFiles({ path = "ui/src", wait = ".m-fl .m-fl-row" } = {}) {
  let backend = null;
  const nav = { v: 2, tab: "projects", route: { view: "project", id: "termhut", seg: "files", ...(path ? { path } : {}) }, last: null };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.getItem("hut.mobile.nav") || localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), nav],
    extra: (b) => {
      backend = b;
      b.on("git_status_poke", ({ root }) => {
        if (root === TERMHUT.path) setTimeout(() => backend.emit("git://status", { root, snapshot: iphoneWorld().snapshot(TERMHUT) }), 20);
      });
    },
  });
  await phoneInsets(ui.page);
  await ui.page.waitForSelector(wait);
  return ui;
}

describe.skipIf(!ready)("the Files segment (project B)", () => {
  test("ui/src: breadcrumbs, folders first with their counts, files with size · age and the git letter", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBe("files");
      expect(await p.locator(".m-pj-body .m-pj-phbtn").count()).toBe(0); // no placeholder: the segment is here
      expect(await texts(ui, ".m-fl-crumb")).toEqual(["term.hut", "ui", "src"]);
      expect(await p.getAttribute(".m-fl-crumb.here", "aria-current")).toBe("page");
      expect(await p.getAttribute(".m-fl-crumbs", "aria-label")).toBe("Folder path");
      expect(await p.$$eval(".m-fl-crumb", (els) => els.map((e) => e.getAttribute("aria-label")))).toEqual(["term.hut, up", "ui, up", "src"]);
      await p.waitForFunction(() => document.querySelector('.m-fl-row[data-path="ui/src/themes"] .m-fl-meta')?.textContent === "14 items");
      await p.waitForSelector(`${row("ui/src/keyRow.js")} .m-fl-gs`);
      expect(await p.$$eval(".m-fl-row", (els) => els.map((e) => [e.dataset.kind, e.querySelector(".m-fl-rt").textContent])))
        .toEqual([
          ["folder", "themes"], ["folder", "workers"],
          ["file", "keyRow.js"], ["file", "mobileNav.js"], ["file", "mobileStore.js"], ["file", "mobileUi.js"], ["file", "mobileViewport.js"],
        ]);
      expect(await p.textContent(`${row("ui/src/workers")} .m-fl-meta`)).toBe("3 items");
      expect(await p.textContent(`${row("ui/src/keyRow.js")} .m-fl-meta`)).toBe("11 KB·40m ago");
      expect(await p.textContent(`${row("ui/src/mobileNav.js")} .m-fl-meta`)).toBe("18 KB·2m ago");
      expect(await p.textContent(`${row("ui/src/mobileViewport.js")} .m-fl-meta`)).toBe("4 KB·3 days ago");
      // The git letters, from the status (CHANGES): keyRow.js and mobileNav.js.
      expect(await p.$$eval(".m-fl-row .m-fl-gs", (els) => els.map((e) => [e.closest(".m-fl-row").dataset.path, e.textContent, e.className])))
        .toEqual([["ui/src/keyRow.js", "M", "m-fl-gs m"], ["ui/src/mobileNav.js", "M", "m-fl-gs m"]]);
      // One sentence per row, in accessibility H's order.
      expect(await p.getAttribute(row("ui/src/keyRow.js"), "aria-label")).toBe("keyRow.js, modified, 11 KB, edited 40 minutes ago");
      expect(await p.getAttribute(row("ui/src/themes"), "aria-label")).toBe("themes, folder, 14 items");
      expect(await p.getAttribute(row("ui/src/mobileViewport.js"), "aria-label")).toBe("mobileViewport.js, 4 KB, edited 3 days ago");
      // Read on the project's server.
      expect(ui.backend.callsOf("fs_list").find((c) => c.path === `${TERMHUT.path}/ui/src`)?.conn).toMatchObject({ host: "studio" });
      expect(await typing(ui)).toBe(false); // the keyboard doesn't open by itself
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a folder goes in (the route's path), a breadcrumb goes up; Back leaves the project", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      await p.click(row("ui/src/themes"));
      await p.waitForFunction(() => document.querySelector(".m-fl-crumb.here")?.textContent === "themes");
      expect(await route(ui)).toMatchObject({ view: "project", id: "termhut", seg: "files", path: "ui/src/themes" });
      await p.waitForSelector(row("ui/src/themes/nord.json"));
      expect(await p.locator(".m-fl-row").count()).toBe(14);
      expect(await texts(ui, ".m-fl-crumb")).toEqual(["term.hut", "ui", "src", "themes"]);
      // Two levels up in one tap.
      await p.click('.m-fl-crumb:text-is("ui")');
      await p.waitForFunction(() => document.querySelector(".m-fl-crumb.here")?.textContent === "ui");
      expect((await route(ui)).path).toBe("ui");
      await p.waitForSelector(row("ui/index.html"));
      // The root.
      await p.click('.m-fl-crumb:text-is("term.hut")');
      await p.waitForFunction(() => document.querySelectorAll(".m-fl-crumb").length === 1);
      expect((await route(ui)).path).toBeUndefined();
      await p.waitForSelector(row("README.md"));
      // The segment and the folder are kept by the route across a reload.
      await p.click(row("ui"));
      await p.waitForFunction(() => document.querySelector(".m-fl-crumb.here")?.textContent === "ui");
      await p.reload();
      await p.waitForSelector(".m-fl-row");
      expect(await texts(ui, ".m-fl-crumb")).toEqual(["term.hut", "ui"]);
      // Back leaves the project (the mockup's note 3).
      await p.click(".m-nav .m-back");
      await p.waitForFunction(() => document.body.dataset.mview === "projects");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file opens in today's editor, over the folder: Back comes back to it", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      await p.click(row("ui/src/keyRow.js"));
      await p.waitForSelector("#editor-pane", { state: "visible" });
      expect(await route(ui)).toMatchObject({ view: "project", id: "termhut", pane: "editor", legacy: true, path: "ui/src" });
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBeUndefined();
      // The editor reads the file from its server.
      for (let i = 0; i < 40 && !ui.backend.callsOf("fs_read_text").some((c) => c.path === `${TERMHUT.path}/ui/src/keyRow.js`); i++) await sleep(50);
      expect(ui.backend.callsOf("fs_read_text").find((c) => c.path === `${TERMHUT.path}/ui/src/keyRow.js`)?.conn).toMatchObject({ host: "studio" });
      await sleep(300);
      await p.click(".m-nav .m-back");
      await p.waitForFunction(() => document.body.dataset.mpj === "files");
      await p.waitForSelector(row("ui/src/keyRow.js"));
      expect(await texts(ui, ".m-fl-crumb")).toEqual(["term.hut", "ui", "src"]);
      // Once more: Back leaves the project.
      await p.click(".m-nav .m-back");
      await p.waitForFunction(() => document.body.dataset.mview === "projects");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the field finds files across the project by name; Return opens the first", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      expect(await p.getAttribute(".m-fl-q", "aria-label")).toBe("Find a file in term.hut");
      await p.fill(".m-fl-q", "worker");
      await p.waitForSelector(row("ui/src/workers/lsp.worker.js"));
      expect(ui.backend.callsOf("fs_search").at(-1)).toMatchObject({ root: TERMHUT.path, query: "worker" });
      expect(await p.isVisible(".m-fl-crumbs")).toBe(false);
      expect(await p.getAttribute(row("ui/src/workers/grep.worker.js"), "aria-label")).toBe("grep.worker.js, in ui/src/workers");
      await p.fill(".m-fl-q", "zzz");
      await p.waitForFunction(() => document.querySelector(".m-fl-note")?.textContent.includes("No files match"));
      await p.fill(".m-fl-q", "");
      await p.waitForSelector(row("ui/src/themes"));
      expect(await p.isVisible(".m-fl-crumbs")).toBe(true);
      // Return before the answer: the first hit opens when it comes.
      await p.fill(".m-fl-q", "keyrow");
      await p.press(".m-fl-q", "Enter");
      await p.waitForSelector("#editor-pane", { state: "visible" });
      expect(await route(ui)).toMatchObject({ pane: "editor", legacy: true });
      for (let i = 0; i < 40 && !ui.backend.callsOf("fs_read_text").some((c) => c.path === `${TERMHUT.path}/ui/src/keyRow.js`); i++) await sleep(50);
      expect(ui.backend.callsOf("fs_read_text").some((c) => c.path === `${TERMHUT.path}/ui/src/keyRow.js`)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the language server: TS for a folder of scripts, a ring while it starts, a dot when it's ready", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      await p.waitForSelector(".m-fl-lsp:not([hidden])");
      expect(await p.textContent(".m-fl-lsp")).toBe("TS");
      expect(await p.getAttribute(".m-fl-lsp", "aria-label")).toBe("TypeScript language server, not running");
      // lsp_status was asked under the project's root, on its server.
      expect(ui.backend.callsOf("lsp_status").some((c) => c.root === TERMHUT.path && c.cmd[0] === "typescript-language-server")).toBe(true);
      const key = `typescript-language-server --stdio@${STUDIO_TAG}:${TERMHUT.path}`;
      ui.backend.emit("lsp://status", { key, state: "starting" });
      await p.waitForFunction(() => document.querySelector(".m-fl-lsp")?.dataset.kind === "starting");
      expect(await p.locator(".m-fl-lsp .m-fl-dot.starting").count()).toBe(1);
      ui.backend.emit("lsp://status", { key, state: "ready" });
      await p.waitForFunction(() => document.querySelector(".m-fl-lsp")?.dataset.kind === "ready");
      expect(await p.getAttribute(".m-fl-lsp", "aria-label")).toBe("TypeScript language server, ready");
      expect(await p.locator(".m-fl-lsp .m-fl-dot.ok").count()).toBe(1);
      // A folder with nothing a server reads keeps the project's last one.
      await p.click('.m-fl-crumb:text-is("term.hut")');
      await p.waitForSelector(row("README.md"));
      await p.waitForSelector(".m-fl-lsp:not([hidden])");
      expect(await p.getAttribute(".m-fl-lsp", "aria-label")).toBe("TypeScript language server, ready");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a folder that can't be read says why and offers Try again; nothing approves, stops or deletes an agent", async () => {
    const ui = await openFiles({ path: "nope", wait: ".m-fl-note .m-fl-retry" });
    try {
      const p = ui.page;
      expect(await p.textContent(".m-fl-note p")).toContain("Couldn't open nope");
      const names = await p.$$eval(".m-fl button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.filter((n) => /approve|allow|deny|stop|kill|delete|remove|agent/i.test(n))).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const ui = await openFiles();
    try {
      const p = ui.page;
      await p.waitForSelector(`${row("ui/src/keyRow.js")} .m-fl-gs`);
      await p.waitForSelector(".m-fl-lsp:not([hidden])");
      await assertTargets(p, ".m-fl");
      await assertNames(p.locator(".m-fl"));
      const crumb = await p.locator('.m-fl-crumb:text-is("ui")').boundingBox();
      expect(crumb.height).toBeGreaterThanOrEqual(44);
      await assertContrast(p, [".m-fl-crumb", ".m-fl-crumb.here", ".m-fl-rt", ".m-fl-meta", ".m-fl-gs", ".m-fl-lsp", ".m-fl-q"]);
      await assertReducedMotion(p, [".m-fl-row", ".m-fl-crumb", ".m-fl-lsp"]);
      await p.emulateMedia({ reducedMotion: null });
      await assertReducedTransparency(p, [".m-pj-act.m-glass", ".m-pj-more"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
