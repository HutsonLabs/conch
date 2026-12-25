// The iPhone's project screen (design/iphone/project.html A; PJ1), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world: pushed (no tab bar), the name as the large title, the branch
// capsule with ↑ / ↓ and the server with its health, Sessions · Files ·
// Changes (remembered per project), the agents then the shells (shape, word,
// last line, one sentence each for VoiceOver), a row opening its session,
// New shell and New agent at the bottom (New agent the primary, Q11), Files
// and Changes as their own segments (PJ2, PJ3), and the accessibility checks
// in dark and light.
//
// Moved here from mobile.test.js / mobileShell.test.js: "a project opens on
// its terminal" (a project now opens on its sessions; a shell's row opens
// the terminal) and the panel's mixed strip (the project's sessions are
// listed here, in the strip's order, with their states).
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import { SCREENS, iphoneWorld, PROJECTS } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO = { host: "studio", user: "hutson" };
const STUDIO_KEY = "hutson@studio:0";
const TERMHUT = PROJECTS.find((p) => p.id === "termhut");
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));
const ptys = (ui) => [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];
const enc = (s) => [...new TextEncoder().encode(s)];
const OSC = (s) => `\x1b]133;${s}\x07`;

/// Boot on conch's project screen, pushed onto Projects (as a tap on
/// Projects would leave it), with its first shell up.
async function openProject({ seg = "sessions" } = {}) {
  const nav = { v: 2, tab: "projects", route: { view: "project", id: "termhut", seg }, last: null };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.getItem("hut.mobile.nav") || localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), nav],
  });
  await phoneInsets(ui.page);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-pj-title");
  return ui;
}

/// The world's git status for conch: ios-now, ↑2 ↓1, six changes.
const gitStatus = (ui) => ui.backend.emit("git://status", { root: TERMHUT.path, snapshot: iphoneWorld().snapshot(TERMHUT) });

describe.skipIf(!ready)("the project screen (project A)", () => {
  test("pushed: the name, the branch capsule with ↑ ↓, the server and its health; no tab bar, no keyboard; Back pops", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      expect(await p.evaluate(() => [document.body.dataset.mtab, document.body.dataset.mview, document.body.dataset.mpj]))
        .toEqual(["projects", "project", "sessions"]);
      expect(await p.isVisible(".m-tabbar")).toBe(false); // pushed (Q2)
      expect(await p.isVisible(".m-tacc")).toBe(false); // no accessory (Q10)
      expect(await p.isVisible("#terminal-pane")).toBe(false); // the old panel steps aside
      expect(await p.isVisible(".m-ptabs")).toBe(false);
      expect(await p.isVisible("#status-path")).toBe(false);
      expect(await p.textContent(".m-pj-title")).toBe("conch");
      expect(await p.evaluate(() => document.querySelector(".m-pj-title").tagName)).toBe("H1");
      gitStatus(ui);
      await p.waitForFunction(() => document.querySelector(".m-pj-ab")?.textContent === "↑2 ↓1");
      expect(await p.textContent(".m-pj-bname")).toBe("ios-now");
      expect(await p.getAttribute(".m-pj-branch", "aria-label")).toBe("Branch ios-now, 2 ahead, 1 behind. Branches and worktrees");
      // The server: its dot (a shape) and its name; the word is VoiceOver's.
      expect(await p.textContent(".m-pj-server")).toBe("studio");
      expect(await p.locator(".m-pj-server .m-glyph.ok").count()).toBe(1);
      expect(await p.getAttribute(".m-pj-server", "aria-label")).toBe("Server studio, connected to conch-server");
      // Back and ⋯, 44pt glass circles 16 in on the top row.
      expect(await p.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Projects");
      const more = await box(ui, ".m-pj-more");
      expect([more.width, more.height, Math.round(390 - more.x - more.width)]).toEqual([44, 44, 16]);
      expect(await typing(ui)).toBe(false);
      await p.click(".m-nav .m-back");
      await p.waitForFunction(() => document.body.dataset.mview === "projects");
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBeUndefined();
      expect(await p.isVisible(".m-pj-actions")).toBe(false); // the bottom actions go with the screen
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Sessions · Files · Changes: 40pt drawn, 44pt to the finger; the waiting badge on Sessions, the count on Changes", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      gitStatus(ui);
      // claude asking in the first shell: waiting on you.
      ui.out(ptys(ui)[0], `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      await p.waitForSelector('.m-pj-seg [data-seg="sessions"] .m-pj-badge');
      expect(await p.getAttribute(".m-pj-seg", "role")).toBe("tablist");
      expect(await texts(ui, ".m-pj-seg .m-pj-segt")).toEqual(["Sessions", "Files", "Changes"]);
      expect(await p.$$eval(".m-pj-seg [role=tab]", (els) => els.map((e) => [e.getAttribute("aria-selected"), e.getAttribute("aria-label")])))
        .toEqual([["true", "Sessions, 1 waiting"], ["false", "Files"], ["false", "Changes, 6 changes"]]);
      expect(await p.textContent('.m-pj-seg [data-seg="sessions"] .m-pj-badge')).toBe("1");
      expect(await p.textContent('.m-pj-seg [data-seg="changes"] .m-pj-n')).toBe("6");
      const track = await box(ui, ".m-pj-seg");
      expect([Math.round(track.height), Math.round(track.x), Math.round(390 - track.x - track.width)]).toEqual([40, 16, 16]);
      // Each segment hits at 44 (the .m-slop), drawn at 34 inside the track.
      const hit = await p.$eval('.m-pj-seg [data-seg="files"]', (b) => {
        const s = getComputedStyle(b, "::after");
        return [b.getBoundingClientRect().height, parseFloat(s.height)];
      });
      expect(hit).toEqual([34, 44]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the rows: agents in the session order, then the server's own agents, then the shells — shape, word, last line, one sentence each", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      gitStatus(ui);
      await p.evaluate(async () => {
        const t = await import("/src/terminals.js");
        await t.newTab();
        await t.newTab();
      });
      await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 3);
      const [a, b, c] = ptys(ui);
      ui.out(a, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      ui.out(b, `\x1b]0;cargo watch -x test\x07${OSC("A")}$ ${OSC("B")}cargo watch -x test\r\n${OSC("C")}`);
      ui.out(c, `\x1b]0;zsh\x07${OSC("A")}$ ${OSC("B")}`);
      // The world's agents on studio in conch come in with the cards.
      await p.waitForFunction(() => document.querySelectorAll('.m-pj-row[data-kind="agent"]').length === 4, null, { timeout: 15_000 });
      await p.waitForFunction(() => document.querySelector('.m-pj-row[data-kind="shell"] .m-state')?.textContent === "Running");
      expect(await texts(ui, ".m-pj-sh")).toEqual(["Agents4", "Shells2"]);
      // The tab's agent first (the session order), then studio's own, what
      // needs you first: working, then done by the newest.
      const agents = await p.$$eval('.m-pj-row[data-kind="agent"]', (els) => els.map((e) => [
        e.querySelector(".m-pj-rt").textContent, e.dataset.state, e.querySelector(".m-pj-meta .m-state").textContent,
        e.querySelector(".m-pj-lead .m-glyph").classList[2] ?? e.querySelector(".m-pj-lead .m-glyph").className,
        e.querySelector(".m-pj-line")?.textContent ?? null,
      ]));
      expect(agents.map((r) => r.slice(0, 3))).toEqual([
        ["claude", "waiting", "Waiting on you"],
        ["claude", "waiting", "Waiting on you"],
        ["claude", "working", "Working"],
        ["claude", "done", "Done"],
      ]);
      // The server's own (its desktop's panes, agentStore.js): their own
      // last lines; a waiting one quotes its question.
      expect(agents.slice(2).map((r) => r[4])).toEqual([
        "Reading ui/src/mobileNav.js", "Fixed: the key row no longer jumps when the keyboard docks",
      ]);
      expect(await p.$$eval('.m-pj-row[data-kind="agent"] .m-pj-line', (els) => els.map((e) => e.classList.contains("quote"))))
        .toEqual([true, false, false]);
      // Shape and word, never colour alone.
      expect(await p.$$eval('.m-pj-row[data-kind="agent"] .m-pj-lead .m-glyph', (els) => els.map((e) => e.classList.contains("lg") && [...e.classList].find((c) => ["waiting", "working", "done"].includes(c)))))
        .toEqual(["waiting", "waiting", "working", "done"]);
      // The tab's agent works on the project's branch.
      expect(await p.$eval('.m-pj-row[data-kind="agent"] .m-pj-bn', (e) => [e.textContent, !!e.parentElement.querySelector(".m-pj-wt")]))
        .toEqual(["ios-now", false]);
      // Shells: running with the ring and its command; idle at the prompt, no shape.
      const shells = await p.$$eval('.m-pj-row[data-kind="shell"]', (els) => els.map((e) => [
        e.querySelector(".m-pj-rt").textContent, e.querySelector(".m-pj-meta").textContent,
        !!e.querySelector(".m-pj-meta .m-glyph.working"), e.querySelector(".m-pj-line")?.textContent ?? null,
      ]));
      expect(shells).toEqual([
        ["Shell", "Running", true, "$ cargo watch -x test"],
        ["zsh", "At the prompt", false, null],
      ]);
      // One element per row; VoiceOver reads one sentence.
      const labels = await p.$$eval(".m-pj-row", (els) => els.map((e) => e.getAttribute("aria-label")));
      expect(labels[0]).toBe("claude, Waiting on you");
      expect(labels[2]).toBe("claude, Working: Reading ui/src/mobileNav.js. Just now");
      expect(labels[3]).toBe("claude, Done: Fixed: the key row no longer jumps when the keyboard docks. 2 hours ago");
      expect(labels.slice(4)).toEqual(["Shell, running: cargo watch -x test", "zsh, at the prompt"]);
      expect(await p.$$eval(".m-pj-row :is(.m-pj-rb, .m-pj-lead, .m-pj-trail)", (els) => els.every((e) => e.getAttribute("aria-hidden") === "true"))).toBe(true);
      // Rows are at least 60 tall.
      const heights = await p.$$eval(".m-pj-row", (els) => els.map((e) => e.getBoundingClientRect().height));
      expect(heights.every((h) => h >= 60)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a row opens its session, pushed over the project; Back comes back to it", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      await p.waitForSelector('.m-pj-row[data-kind="shell"]');
      expect(await texts(ui, '.m-pj-row[data-kind="shell"] .m-pj-rt')).toEqual(["Shell 1"]);
      await p.click('.m-pj-row[data-kind="shell"]');
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      const nav = await navNow(ui);
      expect(nav.tab).toBe("projects");
      expect(nav.route).toEqual({ view: "session", id: "termhut/term:tab1", ref: `${STUDIO_KEY}/termhut/term:tab1` });
      expect(await p.isVisible("#terminal-pane")).toBe(true);
      expect(await p.isVisible(".m-tabbar")).toBe(false);
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBeUndefined();
      expect(await p.isVisible(".m-pj-actions")).toBe(false);
      expect(await typing(ui)).toBe(false); // the keyboard never opens by itself (Q28)
      await p.click(".m-ses-back");
      await p.waitForSelector(".m-pj-title");
      expect(await p.evaluate(() => document.body.dataset.mview)).toBe("project");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("New shell opens a new terminal in the project, on its server, as its session; New agent starts the agent's TUI in one (Q11)", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      // New shell on glass, New agent filled: 54pt, side by side, in the thumb zone.
      expect(await texts(ui, ".m-pj-act")).toEqual(["New shell", "New agent"]);
      expect(await p.$$eval(".m-pj-act", (els) => els.map((e) => [e.dataset.act, e.classList.contains("primary"), e.classList.contains("m-glass")])))
        .toEqual([["shell", false, true], ["agent", true, false]]);
      const [sh, ag] = await Promise.all([".m-pj-act[data-act=shell]", ".m-pj-act[data-act=agent]"].map((s) => box(ui, s)));
      expect([sh.height, ag.height, Math.round(sh.x), Math.round(390 - ag.x - ag.width), Math.round(ag.x - sh.x - sh.width)]).toEqual([54, 54, 16, 16, 10]);
      expect(Math.round(844 - ag.y - ag.height)).toBe(Math.max(16, 34 - 9));

      const before = ptys(ui).length;
      await p.click(".m-pj-act[data-act=shell]");
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      expect(ptys(ui).length).toBe(before + 1);
      const spawn = ui.backend.callsOf("pty_spawn").at(-1);
      expect([spawn.cwd, spawn.conn]).toEqual([TERMHUT.path, STUDIO]);
      expect((await navNow(ui)).route.ref).toBe(`${STUDIO_KEY}/termhut/term:tab2`);

      await p.click(".m-ses-back");
      await p.waitForSelector(".m-pj-act[data-act=agent]");
      await p.click(".m-pj-act[data-act=agent]");
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      expect((await navNow(ui)).route.ref).toBe(`${STUDIO_KEY}/termhut/term:tab3`);
      const agentPty = ptys(ui).at(-1);
      expect(ui.backend.callsOf("pty_spawn").at(-1)).toMatchObject({ cwd: TERMHUT.path, conn: STUDIO });
      // Claude Code by default, typed into the new shell once it listens
      // (agentTab.js, ⌥⌘T's path); nothing written anywhere else.
      ui.out(agentPty, `${OSC("A")}$ ${OSC("B")}`);
      for (let i = 0; i < 30 && !ui.backend.callsOf("pty_write").some((w) => w.termId === agentPty); i++) await sleep(100);
      const typed = ui.backend.callsOf("pty_write").filter((w) => w.termId === agentPty).map((w) => w.data).join("");
      expect(typed).toBe("claude\r");
      expect(ui.backend.callsOf("pty_write").every((w) => w.termId === agentPty)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("⋯ › Close all sessions asks once, then ends every session of the project, other devices' too; Cancel ends nothing", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      await p.waitForFunction(() => document.querySelectorAll(".m-pj-end:not([hidden])").length > 1);
      const pick = async () => {
        await p.click(".m-pj-more");
        await p.locator(".m-menu .m-menu-row", { hasText: "Close all sessions" }).click();
        await p.waitForSelector(".confirm-modal");
      };
      await pick();
      expect(await p.textContent(".confirm-modal .modal-title")).toMatch(/^Close \d+ sessions\?$/);
      await p.click(".confirm-modal .modal-btn:not(.primary)");
      await p.waitForFunction(() => !document.querySelector(".confirm-modal"));
      expect(ui.backend.callsOf("pane_kill_remote")).toEqual([]);
      await pick();
      await p.click(".confirm-modal .modal-btn.primary");
      await p.waitForFunction(() => !document.querySelector(".term-shell .xterm"));
      expect(ui.backend.callsOf("pane_kill_remote").flatMap((c) => c.sessions)).toContain("hut_sh_termhutwait");
      expect(ptys(ui).length).toBe(1); // none started in their place
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a segment is remembered per project on this device; Files and Changes are their own segments", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      gitStatus(ui);
      await p.click('.m-pj-seg [data-seg="changes"]');
      await p.waitForFunction(() => document.body.dataset.mpj === "changes");
      expect((await navNow(ui)).route.seg).toBe("changes");
      expect(await p.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.projectSeg")))).toEqual({ termhut: "changes" });
      expect(await p.getAttribute('.m-pj-seg [data-seg="changes"]', "aria-selected")).toBe("true");
      expect(await p.getAttribute(".m-pj-body", "aria-labelledby")).toBe("m-pj-tab-changes");
      // The bottom actions stay on every segment.
      expect(await p.isVisible(".m-pj-act[data-act=agent]")).toBe(true);
      // Changes is its own segment now (PJ3; mobileProjectChanges.test.js
      // pins it): no placeholder, no drawer.
      await p.waitForSelector(".m-pj-body .m-ch");
      expect(await p.locator(".m-pj-body .m-pj-phbtn").count()).toBe(0);
      // So is Files (PJ2; mobileProjectFiles.test.js pins it): the project's
      // folder, no placeholder, no drawer.
      await p.click('.m-pj-seg [data-seg="files"]');
      await p.waitForFunction(() => document.body.dataset.mpj === "files");
      await p.waitForSelector(".m-pj-body .m-fl .m-fl-row");
      expect(await p.locator(".m-pj-body .m-pj-phbtn").count()).toBe(0);
      expect(await p.evaluate(() => document.body.dataset.mdrawer)).toBeUndefined();
      expect(await p.getAttribute(".m-pj-body", "aria-labelledby")).toBe("m-pj-tab-files");
      // Then a plain open again (the route says Sessions): it opens where it
      // was left.
      await p.evaluate(() => localStorage.setItem("hut.mobile.nav", JSON.stringify({
        v: 2, tab: "projects", route: { view: "project", id: "termhut", seg: "sessions" }, last: null,
      })));
      await p.reload();
      await p.waitForSelector(".m-pj-title");
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBe("files");
      expect(await p.getAttribute('.m-pj-seg [data-seg="files"]', "aria-selected")).toBe("true");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a file from Files opens in today's editor panel; the screen holds nothing that approves, stops or deletes an agent", async () => {
    const ui = await openProject({ seg: "files" });
    try {
      const p = ui.page;
      await p.waitForSelector('.m-fl-row[data-path="README.md"]');
      const names = await p.$$eval(".m-pj button, .m-pj-actions button, .m-pj-more", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.filter((n) => /approve|allow|deny|stop|kill|delete|remove/i.test(n))).toEqual([]);
      await p.click('.m-fl-row[data-path="README.md"]');
      await p.waitForSelector("#editor-pane", { state: "visible" });
      await sleep(500);
      expect((await navNow(ui)).route).toMatchObject({ view: "project", id: "termhut", pane: "editor" });
      expect(await p.evaluate(() => document.body.dataset.mpj)).toBeUndefined();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const ui = await openProject();
    try {
      const p = ui.page;
      gitStatus(ui);
      await p.evaluate(async () => (await import("/src/terminals.js")).newTab());
      await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      const [a, b] = ptys(ui);
      ui.out(a, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      ui.out(b, `\x1b]0;cargo watch\x07${OSC("A")}$ ${OSC("B")}cargo watch\r\n${OSC("C")}`);
      await p.waitForSelector('.m-pj-row[data-state="working"]', { timeout: 15_000 });
      await p.waitForSelector(".m-pj-seg .m-pj-badge");
      for (const s of [".m-pj", ".m-pj-actions", ".m-pj-more"]) await assertTargets(p, s);
      for (const s of [".m-pj", ".m-pj-actions", ".m-pj-more"]) await assertNames(p.locator(s));
      await assertContrast(p, [
        ".m-pj-title", ".m-pj-bname", ".m-pj-ab", ".m-pj-sname", ".m-pj-segt", ".m-pj-n", ".m-pj-sh", ".m-pj-count",
        ".m-pj-rt", ".m-pj-meta .m-state", ".m-pj-bn", ".m-pj-line", ".m-pj-trail time", ".m-pj-end", ".m-pj-act[data-act=shell]",
      ]);
      // The primary is the tint: a11yChecks.js's light source sets no accent
      // (themes.js makeTheme leaves --accent "undefined"), so it's measured
      // in Default (dark) only.
      await assertContrast(p, [".m-pj-act[data-act=agent]"], 4.5, { appearances: ["dark"] });
      await assertReducedMotion(p, [".m-pj .m-glyph.working", ".m-pj-seg button", ".m-pj-row"]);
      await p.emulateMedia({ reducedMotion: null });
      await assertReducedTransparency(p, [".m-pj-act.m-glass", ".m-pj-more"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
