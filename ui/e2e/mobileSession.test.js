// The iPhone's session screen (design/iphone/session.html A; SES1), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world: the terminal full bleed under a glass top (Back, the title capsule
// with the session's state, ⋯) and the session bar — the project's sessions
// in order, swiped sideways to move between them (Q9), a slider with value
// text for VoiceOver — with the pty claiming its size as a session comes to
// the front, the edge swipe and the terminal's own drags left alone, no
// keyboard by itself, the hooks the next slices use, and the accessibility
// checks in dark and light.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets } from "./mobileFixture.js";
import { SCREENS } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO_KEY = "hutson@studio:0";
const REF = (tab) => `${STUDIO_KEY}/termhut/term:${tab}`;
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const routeRef = async (ui) => (await navNow(ui)).route?.ref ?? null;
const box = (ui, sel) => ui.page.locator(sel).first().boundingBox();
/// Is the keyboard up (the caret in a terminal)?
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));

/// Boot on Now with conch's first shell as the last session, and open it
/// from the accessory: pushed onto Projects under its project.
async function openSession() {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
  const ui = await bootPhone(pw, {
    world: "iphone",
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  await phoneInsets(ui.page);
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-title");
  return ui;
}

/// The pty ids, one per tab, in the order the tabs opened.
const ptys = (ui) => [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];

/// Make it session A's project: claude asking in the first shell, then a
/// shell and a claude at work, opened after it.
async function threeSessions(ui) {
  await ui.page.evaluate(async () => {
    const t = await import("/src/terminals.js");
    await t.newTab();
    await t.newTab();
  });
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 3);
  const [a, b, c] = ptys(ui);
  ui.out(a, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
  ui.out(b, "\x1b]0;zsh\x07");
  ui.out(c, "\x1b]0;⠂ Claude Code\x07⏺ Writing project.html\r\n");
  await sleep(300);
  return [a, b, c];
}

/// A finger drag through CDP's touch events, `ms` long.
async function touchDrag(ui, from, to, { steps = 12, ms = 240 } = {}) {
  const cdp = await ui.page.context().newCDPSession(ui.page);
  const at = (p) => [{ x: p.x, y: p.y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await sleep(ms / steps);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(p) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
  await sleep(150);
}

/// Swipe the bar: "next" (leftward) or "prev".
async function swipeBar(ui, dir) {
  const b = await box(ui, ".m-ses-pages");
  const y = b.y + b.height / 2;
  const [x0, x1] = dir === "next" ? [b.x + b.width - 30, b.x + 40] : [b.x + 40, b.x + b.width - 30];
  await touchDrag(ui, { x: x0, y }, { x: x1, y });
}

describe.skipIf(!ready)("the session screen (session A)", () => {
  test("a session opens on its terminal under the glass top: Back, the title capsule with its state, ⋯; no tab bar, no keyboard; Back pops", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      expect(await p.evaluate(() => [document.body.dataset.mtab, document.body.dataset.mview])).toEqual(["projects", "session"]);
      expect(await p.isVisible("#terminal-pane")).toBe(true);
      expect(await p.isVisible(".m-tabbar")).toBe(false);
      expect(await p.isVisible(".m-nav")).toBe(false); // the router's bar steps aside for the session's own
      expect(await p.isVisible(".m-ptabs")).toBe(false); // so does the old panel's tab strip
      ui.out(ptys(ui)[0], `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Waiting on you");
      expect(await p.textContent(".m-ses-name")).toBe("claude · conch");
      expect(await p.getAttribute(".m-ses-state", "class")).toContain("waiting");
      expect(await p.locator(".m-ses-state .m-glyph.waiting").count()).toBe(1); // shape + word, not colour alone
      expect(await p.getAttribute(".m-ses-title", "aria-label")).toBe("claude in conch, waiting on you");
      expect(await p.getAttribute(".m-ses-back", "aria-label")).toBe("Back to conch");
      expect(await p.getAttribute(".m-ses-more", "aria-label")).toBe("Session menu");
      // The geometry: the top row 16 in under the status bar, 44pt circles
      // and capsule; the bar 21 in, 50 tall, the keyboard circle beside it.
      const [back, title, more] = await Promise.all([".m-ses-back", ".m-ses-title", ".m-ses-more"].map((s) => box(ui, s)));
      expect([back.x, back.width, back.height, title.height, Math.round(390 - more.x - more.width)]).toEqual([16, 44, 44, 44, 16]);
      const [pages, kbd] = await Promise.all([".m-ses-pages", ".m-ses-kbd"].map((s) => box(ui, s)));
      expect([pages.x, pages.height, kbd.width, kbd.height, Math.round(390 - kbd.x - kbd.width)]).toEqual([21, 50, 50, 50, 21]);
      // The terminal's rows end above the bar.
      const stack = await box(ui, "#terminal-stack");
      expect(stack.y + stack.height).toBeLessThanOrEqual(pages.y);
      // It never took the focus by itself.
      expect(await typing(ui)).toBe(false);
      // Back: the project under it.
      await p.click(".m-ses-back");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      expect(await p.isVisible(".m-ses")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an agent's session titles itself from its agent card: the agent · the project, its state and how long it's been waiting", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const p = ui.page;
      await phoneInsets(p);
      // Now's first waiting row: studio's claude in conch, waiting 2m
      // (another device's pane, attached here: its tab calls itself a shared shell).
      await p.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
      await p.click('.m-now-sec[data-group="waiting"] .m-now-row:nth-child(1)');
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Waiting on you · 2m", null, { timeout: 8000 });
      expect(await p.textContent(".m-ses-name")).toBe("claude · conch");
      expect(await p.locator(".m-ses-state .m-glyph.waiting").count()).toBe(1);
      expect(await p.getAttribute(".m-ses-title", "aria-label")).toBe("claude in conch, waiting on you");
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the bar: the sessions in order, the current one long and the next peeking in; a swipe moves between them and the pty claims its size", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      const [a, b, c] = await threeSessions(ui);
      // A new session comes to the front, and the screen follows it.
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab3"));
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Working");
      expect(await p.textContent(".m-ses-now b")).toBe("claude");
      expect(await p.textContent(".m-ses-now small")).toBe("ios-now · studio");
      // The last one: the one before peeks in from the left.
      expect(await p.getAttribute(".m-ses-peek", "data-dir")).toBe("prev");
      expect(await p.textContent(".m-ses-peek")).toBe("zsh");
      expect(await p.$$eval(".m-ses-dots i", (is) => is.map((i) => i.className === "on"))).toEqual([false, false, true]);
      // Past the end: it springs back.
      await swipeBar(ui, "next");
      expect(await routeRef(ui)).toBe(REF("tab3"));
      // Another client (the Mac) takes the first shell's size meanwhile.
      ui.backend.emit(`pty://size/${a}`, { gen: 1, cols: 140, rows: 50 });
      await sleep(200);
      // Swipe right: the one before.
      await swipeBar(ui, "prev");
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab2"));
      expect(await p.textContent(".m-ses-name")).toBe("zsh · conch");
      expect(await p.isVisible(".m-ses-state")).toBe(false); // a shell at its prompt says nothing
      expect(await p.textContent(".m-ses-peek")).toBe("claude"); // the next peeks in now
      expect(await p.getAttribute(".m-ses-peek", "data-dir")).toBe("next");
      expect(await p.evaluate(() => document.querySelector(".term-tab.active")?.contains(document.querySelector(".term-tab.active .xterm")))).toBe(true);
      // And again: the first, which takes its size back from the Mac.
      const before = ui.backend.callsOf("pty_resize").filter((r) => r.termId === a).length;
      await swipeBar(ui, "prev");
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab1"));
      await sleep(400);
      const claims = ui.backend.callsOf("pty_resize").filter((r) => r.termId === a);
      expect(claims.length).toBeGreaterThan(before);
      expect(claims.at(-1).cols).not.toBe(140); // the phone's own width
      expect(await p.textContent(".m-ses-name")).toBe("claude · conch");
      expect(await p.textContent(".m-ses-state")).toBe("Waiting on you");
      // Swiping never raised the keyboard.
      expect(await typing(ui)).toBe(false);
      // Back still goes to the project: a swipe replaces the session, it doesn't stack.
      expect(await p.getAttribute(".m-ses-back", "aria-label")).toBe("Back to conch");
      await p.click(".m-ses-back");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      expect([b, c].every(Boolean)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the app reopening on a session draws it once, on its own tab, and moves between sessions from there", async () => {
    const route = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
    const ui = await bootPhone(pw, {
      world: "iphone",
      init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "projects", route, last: route }],
    });
    try {
      const p = ui.page;
      await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      await p.waitForSelector(".m-ses-title");
      await threeSessions(ui);
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab3"));
      for (const want of ["tab2", "tab1"]) {
        await p.getByRole("slider", { name: "Sessions" }).focus();
        await p.keyboard.press("ArrowLeft");
        await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF(want));
      }
      await sleep(1500); // a pass of the screen's own repaint
      expect(await routeRef(ui)).toBe(REF("tab1"));
      expect(await p.locator(".m-ses").count()).toBe(1);
      expect(await p.evaluate(() => document.body.dataset.mview)).toBe("session");
      expect(await p.textContent(".m-ses-state")).toBe("Waiting on you");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the only session closed on another device: the screen goes back to its project, and no new shell starts", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      const spawns = ptys(ui).length;
      await p.evaluate(async () => {
        const t = await import("/src/terminals.js");
        t.closeTabQuietly([...t.tabStates().keys()][0]);
      });
      await p.waitForFunction(() => document.body.dataset.mview === "project");
      await p.waitForSelector(".m-pj-body");
      await sleep(500);
      expect(ptys(ui).length).toBe(spawns);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the app reopening on a session that is gone, in a project without shells, goes back, offers no way to it, and starts none", async () => {
    const route = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
    const ui = await bootPhone(pw, {
      world: "iphone",
      shells: false,
      init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "projects", route, last: route }],
    });
    try {
      const p = ui.page;
      await p.waitForFunction(() => document.body.dataset.mview === "projects", null, { timeout: 15_000 });
      await p.waitForFunction(() => !document.body.hasAttribute("data-macc"));
      expect(ptys(ui)).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("gestures keep to their owners: the left edge is Back even on the bar; a drag on the terminal never switches sessions", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab3"));
      // Sideways and up and down on the terminal: its own (scroll, select).
      const t = await box(ui, "#terminal-stack");
      await touchDrag(ui, { x: t.x + t.width - 40, y: t.y + t.height / 2 }, { x: t.x + 60, y: t.y + t.height / 2 });
      await touchDrag(ui, { x: t.x + t.width / 2, y: t.y + t.height - 80 }, { x: t.x + t.width / 2, y: t.y + 80 });
      expect(await routeRef(ui)).toBe(REF("tab3"));
      expect(await p.evaluate(() => document.body.dataset.mview)).toBe("session");
      // A mostly vertical drag on the bar is no swipe either.
      const b = await box(ui, ".m-ses-pages");
      await touchDrag(ui, { x: b.x + 80, y: b.y + 10 }, { x: b.x + 130, y: b.y - 200 });
      expect(await routeRef(ui)).toBe(REF("tab3"));
      // From the left edge, across the bar: Back, and the session stays the same.
      await touchDrag(ui, { x: 22, y: b.y + b.height / 2 }, { x: 300, y: b.y + b.height / 2 }, { ms: 200 });
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      const nav = await navNow(ui);
      expect(nav.route.view).toBe("project");
      expect(nav.last.ref).toBe(REF("tab3"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("VoiceOver: the bar is an adjustable — a slider named Sessions with the position, the session and its state as value text", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("tab3"));
      const slider = p.getByRole("slider", { name: "Sessions" });
      await p.waitForFunction(() => document.querySelector(".m-ses-pages")?.getAttribute("aria-valuetext") === "3 of 3, claude · conch, working");
      expect([await slider.getAttribute("aria-valuenow"), await slider.getAttribute("aria-valuemin"), await slider.getAttribute("aria-valuemax")]).toEqual(["3", "1", "3"]);
      // Swipe down (decrement): the one before; up (increment): the next.
      await slider.focus();
      await p.keyboard.press("ArrowDown");
      await p.waitForFunction(() => document.querySelector(".m-ses-pages")?.getAttribute("aria-valuetext") === "2 of 3, zsh · conch");
      await p.getByRole("slider", { name: "Sessions" }).focus();
      await p.keyboard.press("ArrowDown");
      await p.waitForFunction(() => document.querySelector(".m-ses-pages")?.getAttribute("aria-valuetext") === "1 of 3, claude · conch, waiting on you");
      await p.getByRole("slider", { name: "Sessions" }).focus();
      await p.keyboard.press("ArrowUp");
      await p.waitForFunction(() => document.querySelector(".m-ses-pages")?.getAttribute("aria-valuetext") === "2 of 3, zsh · conch");
      expect(await routeRef(ui)).toBe(REF("tab2"));
      // The rest of the bar's drawing is hidden from it: one element, one value.
      expect(await p.$$eval(".m-ses-pages > .m-ses-track > *", (els) => els.map((e) => e.getAttribute("aria-hidden")))).toEqual(["true", "true", "true"]);
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the keyboard comes up only on purpose: the keyboard button; and the hooks — the top folds to a 30pt capsule, ⋯ calls the menu handler", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      ui.out(ptys(ui)[0], "\x1b]0;✳ Claude Code\x07");
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Waiting on you");
      // Folded (SES3 typing, DP2's pad): the capsule under the island.
      await p.evaluate(async () => (await import("/src/mobileSession.js")).collapseTop("test", true));
      expect(await p.isVisible(".m-ses-top")).toBe(false);
      const mini = await box(ui, ".m-ses-mini");
      expect([mini.height, Math.round(mini.x + mini.width / 2)]).toEqual([30, 195]);
      expect(await p.textContent(".m-ses-mini")).toBe("claude · conch");
      expect(await p.getAttribute(".m-ses-mini", "aria-label")).toBe("claude in conch, waiting on you");
      await p.evaluate(async () => (await import("/src/mobileSession.js")).collapseTop("test", false));
      expect(await p.isVisible(".m-ses-top")).toBe(true);
      expect(await p.isVisible(".m-ses-mini")).toBe(false);
      // ⋯: SES2's menu (mobileSessionMenu.js, session C) in F6's pull-down
      // menu (ctx.menu); nothing in it approves, stops or deletes an agent.
      await p.click(".m-ses-more");
      await p.waitForSelector('.m-menu[role="menu"]');
      const rows = await p.$$eval('.m-menu [role^="menuitem"] .txt', (els) => els.map((e) => e.firstChild.textContent.trim()));
      expect(rows).toEqual(["Rename", "Copy screen", "Select text", "Customize keys", "D-pad", "Close session"]);
      expect(await p.getAttribute(".m-menu-palette", "aria-label")).toBe("Font size, 13 points");
      await p.keyboard.press("Escape");
      await p.waitForFunction(() => !document.querySelector(".m-menu"));
      // Closed by a tap off it — on the title, not the terminal: a tap in the
      // terminal raises the keyboard, and typing folds the top (SES3).
      await p.click(".m-ses-title");
      // SES2's handler: it gets the button and the session.
      await p.evaluate(async () => (await import("/src/mobileSession.js")).setSessionMenu((btn, s) => {
        window.__menu = { label: btn.getAttribute("aria-label"), ref: s.ref, tab: s.tab, title: s.title };
      }));
      await p.click(".m-ses-more");
      expect(await p.evaluate(() => window.__menu)).toEqual({ label: "Session menu", ref: REF("tab1"), tab: "term:tab1", title: "claude" });
      expect(await typing(ui)).toBe(false);
      // The keyboard button raises it.
      await p.click(".m-ses-kbd");
      await p.waitForFunction(() => document.activeElement?.matches?.(".xterm-helper-textarea"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every control named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Working");
      await assertTargets(p, ".m-ses");
      await assertNames(p.locator(".m-ses"));
      await assertContrast(p, [".m-ses-name", ".m-ses-name .lo", ".m-ses-state", ".m-ses-now b", ".m-ses-now small", ".m-ses-peek"]);
      await assertReducedMotion(p, [".m-ses-state .m-glyph", ".m-ses-track"]);
      // (Reduce Motion off again: its 0.01ms transitions on everything would
      // still be running when the solid glass is read.)
      await p.emulateMedia({ reducedMotion: null });
      await assertReducedTransparency(p, [".m-ses-back", ".m-ses-title", ".m-ses-more", ".m-ses-pages", ".m-ses-kbd"]);
      await p.evaluate(async () => (await import("/src/mobileSession.js")).collapseTop("test", true));
      await assertReducedTransparency(p, [".m-ses-mini"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
