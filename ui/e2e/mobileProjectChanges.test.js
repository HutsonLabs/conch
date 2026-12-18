// The iPhone's Changes segment (design/iphone/project.html C; PJ3), driven
// on harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world (iphoneWorld.js CHANGES: ios-now ↑2 ↓1 against origin/ios-now, two
// staged, four unstaged). The repo here answers the git commands the way
// the real one would (stage moves a file to Staged, discard drops it, pull
// and push move ↑ ↓) and sends the status service's next snapshot.
//
// Pinned: the upstream line and the one branch button (Q12: Sync, Push N,
// none), Staged then Unstaged with counts and bulk actions, a swipe that
// stages or unstages (Q13, the git invoke asserted), Discard asking first
// and only then discarding, the segment's count following, the row's
// actions as buttons for VoiceOver, a tap opening the diff, and the
// accessibility checks in dark and light.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import { CHANGES, PROJECTS } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, setAppearance,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TERMHUT = PROJECTS.find((p) => p.id === "termhut");
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));

/// term.hut's repo as the commands change it.
function repo() {
  const files = [
    ...CHANGES.staged.map((f) => ({ ...f, side: "staged" })),
    ...CHANGES.unstaged.map((f) => ({ ...f, side: "unstaged" })),
  ];
  const s = { files, ahead: CHANGES.ahead, behind: CHANGES.behind };
  s.snapshot = () => ({
    branch: CHANGES.branch, upstream: CHANGES.upstream, ahead: s.ahead, behind: s.behind,
    detached: false, dirty: s.files.length > 0, op: null, error: null,
    entries: s.files.map((f) => ({
      path: f.path, status: f.status, index: f.side === "staged" ? f.status : "", work: f.side === "unstaged" ? f.status : "",
      conflicted: false, orig: null,
    })),
    stats: { files: s.files.map((f) => ({ path: f.path, added: f.added, deleted: f.deleted })) },
  });
  return s;
}

/// Boot on term.hut's Changes, the repo answering the git commands.
async function openChanges({ ahead, behind } = {}) {
  const r = repo();
  if (ahead != null) r.ahead = ahead;
  if (behind != null) r.behind = behind;
  let backend = null;
  const send = () => backend.emit("git://status", { root: TERMHUT.path, snapshot: r.snapshot() });
  const nav = { v: 2, tab: "projects", route: { view: "project", id: "termhut", seg: "changes" }, last: null };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.getItem("hut.mobile.nav") || localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), nav],
    extra: (b) => {
      backend = b;
      const at = (file) => r.files.find((f) => f.path === file);
      b.on("git_status_watch", ({ root }) => (root === TERMHUT.path ? r.snapshot() : null));
      b.on("git_status_poke", ({ root }) => {
        if (root === TERMHUT.path) setTimeout(send, 20);
      });
      b.on("git_stage", ({ file }) => {
        for (const f of r.files) if (file === "." || f.path === file) f.side = "staged";
      });
      b.on("git_unstage", ({ file }) => {
        for (const f of r.files) if (file === "." || f.path === file) f.side = "unstaged";
      });
      b.on("git_discard", ({ file }) => {
        r.files = r.files.filter((f) => f !== at(file));
      });
      b.on("fs_trash", ({ path }) => {
        r.files = r.files.filter((f) => `${TERMHUT.path}/${f.path}` !== path);
      });
      b.on("git_pull", () => {
        r.behind = 0;
        return "Merge made by the 'ort' strategy.";
      });
      b.on("git_push", () => {
        r.ahead = 0;
        return { fallback: false };
      });
      b.on("git_file_diff", ({ file }) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`);
    },
  });
  await phoneInsets(ui.page);
  await ui.page.waitForSelector(".m-ch .m-ch-row");
  // The status service's event, as the watch sends it: the header and the
  // segment's count read it too.
  send();
  await ui.page.waitForFunction(() => document.querySelector('.m-pj-seg [data-seg="changes"] .m-pj-n')?.textContent);
  return { ui, r, send };
}

/// Drag a row sideways by `dx` (a finger: down, move in steps, up).
async function swipe(ui, sel, dx) {
  // Clear of the bottom actions, which float over the list.
  await ui.page.locator(sel).evaluate((e) => e.scrollIntoView({ block: "center" }));
  await sleep(50);
  const b = await ui.page.locator(sel).boundingBox();
  const y = b.y + b.height / 2;
  const x = b.x + b.width - 30;
  await ui.page.mouse.move(x, y);
  await ui.page.mouse.down();
  for (let i = 1; i <= 8; i++) await ui.page.mouse.move(x + (dx * i) / 8, y);
  await ui.page.mouse.up();
}
const row = (path) => `.m-ch-row[data-path="${path}"] .m-ch-main`;

describe.skipIf(!ready)("a project's Changes (project C)", () => {
  test("the upstream line, the one branch button, Staged then Unstaged with counts; a row is letter, name, folder, +/−", async () => {
    const { ui } = await openChanges();
    try {
      const p = ui.page;
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBe("changes");
      expect(await p.textContent(".m-ch-upt")).toBe("ios-now");
      expect(await p.textContent(".m-ch-upmeta")).toBe("against origin/ios-now");
      expect(await texts(ui, ".m-ch-ab span")).toEqual(["↑2", "↓1"]);
      expect(await p.getAttribute(".m-ch-uprow", "aria-label")).toBe("ios-now, 2 commits ahead of origin/ios-now, 1 behind");
      // Behind and ahead at once: Sync, and what it does beside it.
      expect(await p.textContent(".m-ch-branch")).toBe("Sync");
      expect(await p.getAttribute(".m-ch-branch", "aria-label")).toBe("Sync: pull 1, then push 2");
      expect(await p.textContent(".m-ch-note")).toBe("Pull 1, then push 2");
      // Staged, then Unstaged, each with its count and bulk action.
      expect(await texts(ui, ".m-ch-st")).toEqual(["Staged", "Unstaged"]);
      expect(await texts(ui, ".m-ch-count")).toEqual(["2", "4"]);
      expect(await texts(ui, ".m-ch-bulk")).toEqual(["Unstage all", "Stage all"]);
      const rows = await p.$$eval(".m-ch-sec", (secs) => secs.map((s) => [...s.querySelectorAll(".m-ch-main")].map((b) => [
        b.querySelector(".m-ch-gs").textContent, b.querySelector(".m-ch-rt").textContent,
        b.querySelector(".m-ch-path")?.textContent ?? "", b.querySelector(".m-ch-delta")?.textContent ?? b.querySelector(".m-ch-word")?.textContent ?? "",
      ])));
      expect(rows).toEqual([
        [["M", "mobileNav.js", "ui/src", "+24 −8"], ["A", "projects.html", "design/iphone", "+312"]],
        [["M", "keyRow.js", "ui/src", "+6 −3"], ["M", "mobile.css", "ui", "+41 −17"], ["D", "mobileTabs.js", "ui/src", "−208"], ["?", "project.html", "design/iphone", "untracked"]],
      ]);
      // One sentence per row, in the order VoiceOver reads it.
      expect(await p.$$eval(".m-ch-main", (els) => els.map((e) => e.getAttribute("aria-label")))).toEqual([
        "mobileNav.js, in ui/src, modified, 24 lines added, 8 removed",
        "projects.html, in design/iphone, added, 312 lines added",
        "keyRow.js, in ui/src, modified, 6 lines added, 3 removed",
        "mobile.css, in ui, modified, 41 lines added, 17 removed",
        "mobileTabs.js, in ui/src, deleted, 208 lines removed",
        "project.html, in design/iphone, untracked",
      ]);
      // The segment's count: every changed path once.
      expect(await p.textContent('.m-pj-seg [data-seg="changes"] .m-pj-n')).toBe("6");
      // Rows at least 60; the bottom actions stay.
      const heights = await p.$$eval(".m-ch-main", (els) => els.map((e) => e.getBoundingClientRect().height));
      expect(heights.every((h) => h >= 60)).toBe(true);
      expect(await p.isVisible(".m-pj-act[data-act=agent]")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a full swipe stages an unstaged file and unstages a staged one (the git invoke); a short one rests open on its buttons", async () => {
    const { ui } = await openChanges();
    try {
      const p = ui.page;
      await swipe(ui, row("ui/src/keyRow.js"), -300);
      await p.waitForFunction(() => document.querySelector('.m-ch-row[data-path="ui/src/keyRow.js"]')?.dataset.staged === "true");
      expect(ui.backend.callsOf("git_stage")).toEqual([{ path: TERMHUT.path, file: "ui/src/keyRow.js", conn: { host: "studio", user: "hutson" } }]);
      expect(await texts(ui, ".m-ch-count")).toEqual(["3", "3"]);
      await swipe(ui, row("ui/src/mobileNav.js"), -300);
      await p.waitForFunction(() => document.querySelector('.m-ch-row[data-path="ui/src/mobileNav.js"]')?.dataset.staged === "false");
      expect(ui.backend.callsOf("git_unstage").map((a) => a.file)).toEqual(["ui/src/mobileNav.js"]);
      // A short swipe rests open: Stage and Discard showing, nothing run.
      await swipe(ui, row("ui/mobile.css"), -120);
      await p.waitForSelector('.m-ch-row.open[data-path="ui/mobile.css"]');
      await sleep(350);
      const front = await p.locator(row("ui/mobile.css")).boundingBox();
      const acts = await p.locator('.m-ch-row[data-path="ui/mobile.css"] .m-ch-act').evaluateAll((els) => els.map((e) => {
        const b = e.getBoundingClientRect();
        return [e.dataset.act, Math.round(b.width), b.height >= 60];
      }));
      expect(acts).toEqual([["stage", 80, true], ["discard", 80, true]]);
      expect(Math.round(front.x)).toBe(16 - 160);
      expect(ui.backend.callsOf("git_stage").length).toBe(1);
      await p.click('.m-ch-row[data-path="ui/mobile.css"] .m-ch-act[data-act=stage]');
      await p.waitForFunction(() => document.querySelector('.m-ch-row[data-path="ui/mobile.css"]')?.dataset.staged === "true");
      expect(ui.backend.callsOf("git_stage").map((a) => a.file)).toEqual(["ui/src/keyRow.js", "ui/mobile.css"]);
      // A vertical drag is a scroll, not a swipe.
      await p.locator(row("ui/src/mobileTabs.js")).evaluate((e) => e.scrollIntoView({ block: "center" }));
      const b = await p.locator(row("ui/src/mobileTabs.js")).boundingBox();
      await p.mouse.move(b.x + 200, b.y + 20);
      await p.mouse.down();
      for (let i = 1; i <= 5; i++) await p.mouse.move(b.x + 196, b.y + 20 + i * 8);
      await p.mouse.up();
      await sleep(300);
      expect(await p.locator(".m-ch-row.open").count()).toBe(0);
      // Stage all / Unstage all.
      await p.click('.m-ch-sec[data-group="unstaged"] .m-ch-bulk');
      await p.waitForFunction(() => !document.querySelector('.m-ch-sec[data-group="unstaged"]'));
      expect(ui.backend.callsOf("git_stage").at(-1)).toMatchObject({ file: "." });
      expect(await texts(ui, ".m-ch-count")).toEqual(["6"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Discard asks first, and only then discards; the segment's count follows", async () => {
    const { ui } = await openChanges();
    try {
      const p = ui.page;
      await swipe(ui, row("ui/src/keyRow.js"), -120);
      await p.waitForSelector('.m-ch-row.open[data-path="ui/src/keyRow.js"]');
      await sleep(350);
      await p.click('.m-ch-row[data-path="ui/src/keyRow.js"] .m-ch-act[data-act=discard]');
      await p.waitForSelector(".m-sheet .m-ch-confirm");
      expect(await p.textContent(".m-sheet .m-sheet-title")).toBe("Discard changes to keyRow.js?");
      expect(await p.textContent(".m-ch-why")).toBe("keyRow.js goes back to its staged state. This can't be undone.");
      expect(ui.backend.callsOf("git_discard")).toEqual([]);
      // Cancel: nothing.
      await p.click(".m-ch-no");
      await p.waitForSelector(".m-sheet", { state: "detached" });
      await sleep(200);
      expect(ui.backend.callsOf("git_discard")).toEqual([]);
      // A long press offers it too; this time, Discard.
      await p.locator(row("ui/src/keyRow.js")).evaluate((e) => e.scrollIntoView({ block: "center" }));
      const b = await p.locator(row("ui/src/keyRow.js")).boundingBox();
      await p.mouse.move(b.x + 120, b.y + b.height / 2);
      await p.mouse.down();
      await sleep(650);
      await p.mouse.up();
      await p.waitForSelector(".m-menu");
      expect(await texts(ui, ".m-menu [role=menuitem]")).toEqual(["Stage", "Discard"]);
      expect(ui.backend.callsOf("git_discard")).toEqual([]);
      await p.click('.m-menu [role=menuitem]:has-text("Discard")');
      await p.waitForSelector(".m-sheet .m-ch-confirm");
      expect(ui.backend.callsOf("git_discard")).toEqual([]);
      await p.click(".m-ch-yes");
      await p.waitForFunction(() => !document.querySelector('.m-ch-row[data-path="ui/src/keyRow.js"]'));
      expect(ui.backend.callsOf("git_discard")).toEqual([{ path: TERMHUT.path, file: "ui/src/keyRow.js", conn: { host: "studio", user: "hutson" } }]);
      await p.waitForFunction(() => document.querySelector('.m-pj-seg [data-seg="changes"] .m-pj-n')?.textContent === "5");
      // Untracked: a delete on the server, said so, behind the same ask.
      await swipe(ui, row("design/iphone/project.html"), -120);
      await p.waitForSelector('.m-ch-row.open[data-path="design/iphone/project.html"]');
      await sleep(350);
      expect(await p.getAttribute('.m-ch-row[data-path="design/iphone/project.html"] .m-ch-act[data-act=discard]', "aria-label")).toBe("Delete project.html");
      await p.click('.m-ch-row[data-path="design/iphone/project.html"] .m-ch-act[data-act=discard]');
      await p.waitForSelector(".m-sheet .m-ch-confirm");
      expect(await p.textContent(".m-ch-why")).toBe("It's untracked, so git has no copy: it's deleted on studio. This can't be undone.");
      expect(ui.backend.callsOf("fs_trash")).toEqual([]);
      await p.click(".m-ch-yes");
      await p.waitForFunction(() => !document.querySelector('.m-ch-row[data-path="design/iphone/project.html"]'));
      expect(ui.backend.callsOf("fs_trash")).toEqual([{ path: `${TERMHUT.path}/design/iphone/project.html`, conn: { host: "studio", user: "hutson" } }]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the branch button: Sync pulls (merging) then pushes, and goes away in step; ahead only it's Push N, and pushes", async () => {
    const { ui, r, send } = await openChanges();
    try {
      const p = ui.page;
      await p.click(".m-ch-branch");
      await p.waitForFunction(() => !document.querySelector(".m-ch-branch"));
      const order = ui.backend.calls.filter((c) => c.cmd === "git_pull" || c.cmd === "git_push").map((c) => [c.cmd, c.args.merge ?? null]);
      expect(order).toEqual([["git_pull", true], ["git_push", null]]);
      expect(await p.getAttribute(".m-ch-uprow", "aria-label")).toBe("ios-now, up to date with origin/ios-now");
      expect(await p.locator(".m-ch-ab span").count()).toBe(0);
      // The capsule up top follows.
      await p.waitForFunction(() => !document.querySelector(".m-pj-ab"));
      // Two local commits: Push 2, a push alone.
      r.ahead = 2;
      send();
      await p.waitForSelector(".m-ch-branch");
      expect(await p.textContent(".m-ch-branch")).toBe("Push 2");
      expect(await p.getAttribute(".m-ch-branch", "aria-label")).toBe("Push 2 commits to origin/ios-now");
      expect(await p.textContent(".m-ch-note")).toBe("2 commits to origin/ios-now");
      await p.click(".m-ch-branch");
      await p.waitForFunction(() => !document.querySelector(".m-ch-branch"));
      expect(ui.backend.callsOf("git_pull").length).toBe(1);
      expect(ui.backend.callsOf("git_push").length).toBe(2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("VoiceOver: each row is one sentence with its actions as buttons (the swipe's, without swiping); a tap opens the diff", async () => {
    const { ui } = await openChanges();
    try {
      const p = ui.page;
      const snap = await p.locator('.m-ch-row[data-path="ui/src/keyRow.js"]').ariaSnapshot();
      expect(snap).toContain('button "keyRow.js, in ui/src, modified, 6 lines added, 3 removed"');
      expect(snap).toContain('button "Stage keyRow.js"');
      expect(snap).toContain('button "Discard changes to keyRow.js"');
      expect(await p.locator('.m-ch-row[data-path="ui/src/mobileNav.js"]').ariaSnapshot()).toContain('button "Unstage mobileNav.js"');
      // The row's own button runs it: a VoiceOver double-tap on the action.
      await p.locator('.m-ch-row[data-path="ui/src/keyRow.js"] .m-ch-act[data-act=stage]').dispatchEvent("click");
      await p.waitForFunction(() => document.querySelector('.m-ch-row[data-path="ui/src/keyRow.js"]')?.dataset.staged === "true");
      // The upstream line reads as one sentence; the counts' arrows don't.
      expect(await p.locator(".m-ch-up").ariaSnapshot()).toContain('img "ios-now, 2 commits ahead of origin/ios-now, 1 behind"');
      // A tap: the file's diff, unified and wrapped, on a large sheet; closing comes back.
      await p.click(row("ui/mobile.css"));
      await p.waitForSelector(".m-sheet .m-ch-diff");
      expect(ui.backend.callsOf("git_file_diff").at(-1)).toMatchObject({ path: TERMHUT.path, file: "ui/mobile.css", staged: false });
      expect(await p.textContent(".m-sheet .m-sheet-title")).toBe("mobile.cssui · unstaged");
      expect(await p.$$eval(".m-ch-dl", (els) => els.map((e) => [e.className.split(" ")[1], e.textContent])))
        .toEqual([["hunk", "@@ -1 +1 @@"], ["del", "-old"], ["add", "+new"]]);
      await p.click('.m-sheet [aria-label="Close"]');
      await p.waitForSelector(".m-sheet", { state: "detached" });
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBe("changes");
      // Nothing here approves, stops or deletes an agent.
      const names = await p.$$eval(".m-ch button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.filter((n) => /approve|allow|deny|stop|kill|agent/i.test(n))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const { ui } = await openChanges();
    try {
      const p = ui.page;
      await assertTargets(p, ".m-ch");
      await assertNames(p.locator(".m-ch"));
      await assertContrast(p, [
        ".m-ch-upt", ".m-ch-upmeta", ".m-ch-ab span", ".m-ch-note", ".m-ch-st", ".m-ch-count", ".m-ch-bulk",
        ".m-ch-rt", ".m-ch-path", ".m-ch-delta .p", ".m-ch-delta .m", ".m-ch-word", ".m-ch-gs",
      ]);
      // The tint's own button: a11yChecks.js's light source sets no accent
      // (as mobileProject.test.js notes), so it's measured in Default only.
      await assertContrast(p, [".m-ch-branch"], 4.5, { appearances: ["dark"] });
      // Reduce Motion: a row resting open got there without sliding.
      await p.emulateMedia({ reducedMotion: "reduce" });
      await swipe(ui, row("ui/src/keyRow.js"), -120);
      await p.waitForSelector(".m-ch-row.open");
      await assertReducedMotion(p, [".m-ch-main", ".m-ch-branch"]);
      await p.emulateMedia({ reducedMotion: null });
      // The revealed actions read too (the stage colour is the tint, which
      // the light source leaves unset: Discard is measured in both).
      await assertContrast(p, [".m-ch-row.open .m-ch-act[data-act=discard]"]);
      await assertContrast(p, [".m-ch-row.open .m-ch-act[data-act=stage]"], 4.5, { appearances: ["dark"] });
      // The Discard sheet is glass: solid under Reduce Transparency.
      await p.click('.m-ch-row.open .m-ch-act[data-act=discard]');
      await p.waitForSelector(".m-sheet .m-ch-confirm");
      await assertTargets(p, ".m-ch-confirm");
      await assertNames(p.locator(".m-sheet"));
      await assertReducedTransparency(p, [".m-sheet"]);
      // Measured solid (the checker can't see through the glass's blur), and
      // once the sheet's background-color transition has run, in each.
      for (const ap of ["dark", "light"]) {
        await setAppearance(p, ap);
        await sleep(400);
        await assertContrast(p, [".m-ch-why", ".m-ch-no", ".m-ch-yes"], 4.5, { appearances: [null] });
      }
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
