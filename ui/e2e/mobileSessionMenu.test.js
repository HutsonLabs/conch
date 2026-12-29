// The session's ⋯ menu (design/iphone/session.html C, L; SES2), driven on
// harness.js's fake backend with `?mobile=1` at 390×844 on the mockups'
// world: A− · 13 pt · A+ steps the terminal's own text size and the pty
// takes the new size; Rename, Copy screen, Select text, Customize keys and
// the D-pad each do their thing; Review changes opens an agent's review;
// Close session asks first — Cancel leaves everything, confirming ends this
// phone's own holder through shellPersist.stopSessions (pane_kill_remote,
// as the desktop's Shell sessions panel, Q8), closes the tab and goes back — and
// another device's session can't be closed from here. No row approves,
// stops or deletes an agent. 44pt targets, names, Reduce Motion, Reduce
// Transparency, contrast in dark and light.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets, OSC } from "./mobileFixture.js";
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
const REF = (tab) => `${STUDIO_KEY}/termhut/${tab}`;
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const ptys = (ui) => [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));
const rows = (p) => p.$$eval('.m-menu [role^="menuitem"]', (els) => els.map((e) => e.getAttribute("aria-label") ?? e.querySelector(".txt")?.firstChild?.textContent?.trim() ?? e.textContent.trim()));
const row = (p, label) => p.locator(".m-menu .m-menu-row", { has: p.locator(".txt", { hasText: label }) }).first();

/// Boot on conch's first shell as a session. `holders`: studio holds this
/// phone's panes (conch-server there), so each tab's shell is a holder of its
/// own that stopSessions can end.
async function openSession({ holders = false } = {}) {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("term:tab1") };
  const ui = await bootPhone(pw, {
    world: "iphone",
    extra: holders ? (b) => b.on("holders_probe_remote", () => ({ available: true })) : null,
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  await phoneInsets(ui.page);
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-title");
  return ui;
}

/// Session A's project: claude asking in the first shell, then a shell and
/// a claude at work; back on the first.
async function threeSessions(ui) {
  const p = ui.page;
  await p.evaluate(async () => {
    const t = await import("/src/terminals.js");
    await t.newTab();
    await t.newTab();
  });
  await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 3);
  const [a, b, c] = ptys(ui);
  ui.out(a, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
  ui.out(b, "\x1b]0;zsh\x07");
  ui.out(c, "\x1b]0;⠂ Claude Code\x07⏺ Writing project.html\r\n");
  await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("term:tab3"));
  for (const want of ["term:tab2", "term:tab1"]) {
    await p.getByRole("slider", { name: "Sessions" }).focus();
    await p.keyboard.press("ArrowLeft");
    await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF(want));
  }
  await p.evaluate(() => document.activeElement?.blur());
  return [a, b, c];
}

async function openMenu(ui) {
  await ui.page.click(".m-ses-more");
  await ui.page.waitForSelector('.m-menu[role="menu"]');
  // Grown out of ⋯ (its animation ends before its rows are measured).
  await ui.page.waitForFunction(() => document.querySelector(".m-menu")?.getAnimations({ subtree: true }).every((a) => a.playState !== "running"));
}
async function closeMenu(ui) {
  await ui.page.keyboard.press("Escape");
  await ui.page.waitForFunction(() => !document.querySelector(".m-menu"));
}

describe.skipIf(!ready)("the session's ⋯ menu (session C)", () => {
  test("session C's rows in order — the text size inline, Rename, Copy screen, Select text, Customize keys, the D-pad, Close session last and red; nothing approves, stops or deletes an agent", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Waiting on you");
      await openMenu(ui);
      expect(await p.getAttribute(".m-menu", "aria-label")).toBe("Session");
      expect(await p.getAttribute(".m-ses-more", "aria-expanded")).toBe("true");
      expect(await p.getAttribute(".m-menu-palette", "aria-label")).toBe("Font size, 13 points");
      expect(await p.$$eval(".m-menu-pal", (bs) => bs.map((b) => b.getAttribute("aria-label")))).toEqual(["Smaller text", "Larger text"]);
      expect(await p.textContent(".m-menu-palette .val")).toBe("Font size13 pt");
      expect(await rows(p)).toEqual([
        "Smaller text", "Larger text", "Rename", "Copy screen", "Select text", "Customize keys", "D-pad", "Close session",
      ]);
      expect(await p.textContent(".m-menu .m-menu-row.destructive .txt")).toBe("Close sessionEnds the shell claude runs in");
      expect(await p.getAttribute('.m-menu [role="menuitemcheckbox"]', "aria-checked")).toBe("false");
      // Nothing in it is an agent control.
      expect(await p.textContent(".m-menu")).not.toMatch(/approve|allow|deny|stop|delete|kill/i);
      // The menu hangs off ⋯, under it, at its right edge (session C: top 118, right 14).
      const [more, m] = await Promise.all([".m-ses-more", ".m-menu"].map((s) => p.locator(s).boundingBox()));
      expect(m.y).toBeGreaterThan(more.y + more.height - 1);
      expect(Math.abs(m.x + m.width - (more.x + more.width))).toBeLessThanOrEqual(4);
      expect(await typing(ui)).toBe(false);
      await closeMenu(ui);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("A− and A+ step the terminal's own text size inside the menu, and the pty takes the new size", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      const [a] = ptys(ui);
      await sleep(400);
      const sizeNow = () => p.evaluate(async () => (await import("/src/settings.js")).getSetting("termFontSize"));
      expect(await sizeNow()).toBe(13);
      const resizes = () => ui.backend.callsOf("pty_resize").filter((r) => r.termId === a);
      const before = resizes().length;
      const colsBefore = await p.evaluate(async () => (await import("/src/terminals.js")).activeTerm().cols);
      await openMenu(ui);
      await p.click('.m-menu-pal[aria-label="Larger text"]');
      await p.click('.m-menu-pal[aria-label="Larger text"]');
      // The menu stays open, and says the new size.
      expect(await p.isVisible(".m-menu")).toBe(true);
      expect(await p.textContent(".m-menu-palette .val b")).toBe("15 pt");
      expect(await p.getAttribute(".m-menu-palette", "aria-label")).toBe("Font size, 15 points");
      expect(await sizeNow()).toBe(15);
      await p.waitForFunction(() => document.querySelector(".xterm")?.closest(".term-shell") && true);
      await sleep(500);
      const colsAfter = await p.evaluate(async () => (await import("/src/terminals.js")).activeTerm().cols);
      expect(colsAfter).toBeLessThan(colsBefore);
      expect(resizes().length).toBeGreaterThan(before);
      expect(resizes().at(-1).cols).toBe(colsAfter);
      // A− brings it back down.
      await p.click('.m-menu-pal[aria-label="Smaller text"]');
      expect(await sizeNow()).toBe(14);
      await closeMenu(ui);
      // At the top bound, A+ does nothing more and says so.
      await p.evaluate(async () => (await import("/src/settings.js")).setSettings({ termFontSize: 32 }));
      await openMenu(ui);
      expect(await p.getAttribute('.m-menu-pal[aria-label="Larger text"]', "aria-disabled")).toBe("true");
      await p.locator('.m-menu-pal[aria-label="Larger text"]').click({ force: true });
      expect(await sizeNow()).toBe(32);
      // Greyed by the menu's stylesheet (sheet.css), as a disabled row is:
      // no inline style; A+ drawn in the row's disabled colour, A− not.
      const look = (label) => p.$eval(`.m-menu-pal[aria-label="${label}"]`, (b) => {
        const row = document.createElement("button");
        row.className = "m-menu-row";
        row.disabled = true;
        b.closest(".m-menu").append(row);
        const out = { inline: b.getAttribute("style"), color: getComputedStyle(b).color, greyed: getComputedStyle(row).color };
        row.remove();
        return out;
      });
      const [larger, smaller] = [await look("Larger text"), await look("Smaller text")];
      expect([larger.inline, smaller.inline]).toEqual([null, null]);
      expect(larger.color).toBe(larger.greyed);
      expect(smaller.color).not.toBe(smaller.greyed);
      await closeMenu(ui);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Rename, Copy screen, Select text, Customize keys and the D-pad each do their thing", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      // Rename: the tab's name on this phone, in the title.
      await openMenu(ui);
      await row(p, "Rename").click();
      await p.waitForSelector(".confirm-modal input");
      await p.fill(".confirm-modal input", "the ask");
      await p.click(".confirm-modal .modal-btn.primary");
      await p.waitForFunction(() => document.querySelector(".m-ses-name")?.textContent === "the ask · conch");
      // Copy screen: the rows in view, as text.
      await p.evaluate(() => {
        window.__copied = null;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => void (window.__copied = t) } });
      });
      await openMenu(ui);
      await row(p, "Copy screen").click();
      await p.waitForFunction(() => window.__copied != null);
      const copied = await p.evaluate(() => window.__copied);
      expect(copied).toContain("Do you want to make this edit to attach.rs?");
      // Select text: the screen in a sheet iOS selects in.
      await openMenu(ui);
      await row(p, "Select text").click();
      await p.waitForSelector(".m-select");
      expect(await p.textContent(".m-select")).toContain("attach.rs");
      await p.evaluate(() => document.querySelector(".m-select .m-select-done, .m-select button")?.click());
      await p.waitForFunction(() => !document.querySelector(".m-select"));
      // Customize keys: the key row editor, on the terminal row.
      await openMenu(ui);
      await row(p, "Customize keys").click();
      await p.waitForSelector(".m-sheet.m-keysheet");
      expect(await p.getAttribute('.m-ke-segb[data-kind="terminal"]', "aria-pressed")).toBe("true");
      await p.click('.m-keysheet [aria-label="Cancel"]');
      await p.waitForSelector(".m-sheet.m-keysheet", { state: "detached" });
      // The D-pad: checked on, and the pad shows.
      await openMenu(ui);
      await row(p, "D-pad").click();
      await p.waitForFunction(async () => (await import("/src/settings.js")).getSetting("mobile.dpad") === true);
      // The pad shows, and the top stays up — ⋯ right where it was — until
      // the first press on the pad (session L).
      await p.waitForSelector(".m-dpad", { state: "visible" });
      await sleep(400);
      expect(await p.evaluate(() => document.body.hasAttribute("data-mses-mini"))).toBe(false);
      expect(await p.isVisible(".m-ses-more")).toBe(true);
      await openMenu(ui);
      expect(await p.getAttribute('.m-menu [role="menuitemcheckbox"]', "aria-checked")).toBe("true");
      await row(p, "D-pad").click();
      await p.waitForFunction(async () => (await import("/src/settings.js")).getSetting("mobile.dpad") === false);
      expect(await typing(ui)).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an agent another device runs: Review changes opens its review; Close session ends it on every device, after asking", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const p = ui.page;
      await phoneInsets(p);
      // Now's first waiting row: studio's own desktop's claude, attached here
      // (once the agents' first read is in: the waiting, the working, and
      // Done recently's last ten minutes).
      await p.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
      expect(await p.textContent('.m-now-sec[data-group="waiting"] .m-now-row:nth-child(1) .m-now-title')).toBe("conch");
      await p.click('.m-now-sec[data-group="waiting"] .m-now-row:nth-child(1)');
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      await p.waitForSelector(".m-ses-title");
      await openMenu(ui);
      expect(await rows(p)).toEqual([
        "Smaller text", "Larger text", "Rename", "Copy screen", "Select text", "Customize keys", "D-pad", "Review changes", "Close tab", "Close session",
      ]);
      const close = row(p, "Close session");
      expect(await close.isDisabled()).toBe(false);
      expect(await close.locator("small").textContent()).toBe("Ends the shell claude runs in, on every device");
      await close.click();
      await p.waitForSelector(".confirm-modal");
      expect(await p.textContent(".confirm-modal .confirm-body")).toContain("It was started on another device, and ends there too.");
      await p.click(".confirm-modal .modal-btn:not(.primary)");
      await p.waitForFunction(() => !document.querySelector(".confirm-modal"));
      expect(ui.backend.callsOf("pane_kill_remote")).toEqual([]);
      await openMenu(ui);
      await row(p, "Close session").click();
      await p.click(".confirm-modal .modal-btn.primary");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect(ui.backend.callsOf("pane_kill_remote").map((c) => c.sessions)).toEqual([["hut_sh_termhutwait"]]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Review changes on another device's agent opens its review and ends nothing", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const p = ui.page;
      await phoneInsets(p);
      await p.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
      await p.click('.m-now-sec[data-group="waiting"] .m-now-row:nth-child(1)');
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      await p.waitForSelector(".m-ses-title");
      await openMenu(ui);
      await row(p, "Review changes").click();
      await p.waitForFunction(() => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.view === "review");
      expect((await navNow(ui)).route).toEqual({ view: "review", target: `${STUDIO_KEY}|hut_sh_termhutwait` });
      expect(ui.backend.callsOf("pane_kill_remote")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Close tab on another device's session attached here: the tab closes on this phone, the screen goes back, and the session goes on — nothing stops or kills it", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const p = ui.page;
      await phoneInsets(p);
      await p.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
      await p.click('.m-now-sec[data-group="waiting"] .m-now-row:nth-child(1)');
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      await p.waitForSelector(".m-ses-title");
      const tabs = await p.evaluate(async () => (await import("/src/terminals.js")).tabStates().size);
      await openMenu(ui);
      const detach = row(p, "Close tab");
      expect(await detach.isDisabled()).toBe(false);
      expect(await detach.locator("small").textContent()).toBe("The session keeps running");
      // Not red: it ends nothing.
      expect(await detach.getAttribute("class")).not.toContain("destructive");
      await detach.click();
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      // No question: nothing goes but this phone's view of it.
      expect(await p.$(".confirm-modal")).toBe(null);
      expect((await navNow(ui)).route.view).toBe("project");
      await p.waitForFunction((n) => import("/src/terminals.js").then((t) => t.tabStates().size === n - 1), tabs);
      await sleep(500);
      for (const cmd of ["pane_kill_remote", "pane_kill", "agent_stop", "claude_stop"]) expect(ui.backend.callsOf(cmd)).toEqual([]);
      expect(await p.$(".confirm-modal")).toBe(null);
      // Its agent is still there, waiting.
      expect(await p.evaluate(async () => (await import("/src/agentStore.js")).agentCards()
        .filter((c) => c.session === "hut_sh_termhutwait").map((c) => c.status))).toEqual(["waiting"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Close session on this phone's own session asks first: Cancel does nothing; Close ends its holder through stopSessions, closes the tab and goes back", async () => {
    const ui = await openSession({ holders: true });
    try {
      const p = ui.page;
      const [a] = await threeSessions(ui);
      const holder = ui.backend.callsOf("pty_spawn")[0].session;
      expect(holder).toMatch(/^hut_[a-z0-9]+_sh_/);
      // A command running in it: the tab looks busy until its shell is gone.
      ui.out(a, `${OSC("A")}$ ${OSC("B")}make watch\r\n${OSC("C")}`);
      await p.waitForFunction(() => import("/src/terminals.js").then((t) => [...t.tabStates().values()][0]?.running === true));
      await openMenu(ui);
      expect(await row(p, "Close session").locator("small").textContent()).toBe("Ends the shell claude runs in");
      // Cancel: nothing ends, nothing closes.
      await row(p, "Close session").click();
      await p.waitForSelector(".confirm-modal");
      expect(await p.textContent(".confirm-modal .modal-title")).toBe("Close “claude”?");
      expect(await p.textContent(".confirm-modal .confirm-body")).toBe("This ends the shell claude runs in, in conch, and closes its tab.");
      expect(await p.textContent(".confirm-modal .modal-btn.primary")).toBe("Close session");
      // Destructive: Cancel has the focus.
      expect(await p.evaluate(() => document.activeElement?.textContent)).toBe("Cancel");
      await p.click(".confirm-modal .modal-btn:not(.primary)");
      await p.waitForFunction(() => !document.querySelector(".confirm-modal"));
      await sleep(300);
      expect(ui.backend.callsOf("pane_kill_remote")).toEqual([]);
      expect((await navNow(ui)).route.ref).toBe(REF("term:tab1"));
      expect(await p.locator(".term-shell .xterm").count()).toBe(3);
      // Close: its holder ends (shellPersist.stopSessions → pane_kill_remote),
      // the screen goes back to the project, and the tab goes.
      await openMenu(ui);
      await row(p, "Close session").click();
      await p.waitForSelector(".confirm-modal");
      await p.click(".confirm-modal .modal-btn.primary");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      const kills = ui.backend.callsOf("pane_kill_remote");
      expect(kills[0]).toMatchObject({ conn: { host: "studio" }, sessions: [holder] });
      // The tab goes at once, without its own busy question (claude was
      // asking in it): the menu asked, and one question is enough.
      await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2, null, { timeout: 1500 });
      expect(await p.$(".confirm-modal")).toBe(null);
      // Only that one: the others' holders are untouched.
      const others = ui.backend.callsOf("pty_spawn").slice(1).map((s) => s.session);
      expect(kills.flatMap((k) => k.sessions).some((n) => others.includes(n))).toBe(false);
      // No removed agent command was called.
      const gone = ["agent_stop", "agent_forget", "agents_stop_all", "agent_answer_permission", "session_delete"];
      expect(ui.backend.calls.filter((c) => gone.includes(c.cmd))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a plain shell (no holder): Close session asks, then closes its tab; the last one closes like any other", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      // The zsh in the middle, at its prompt.
      await p.getByRole("slider", { name: "Sessions" }).focus();
      await p.keyboard.press("ArrowRight");
      await p.waitForFunction((ref) => JSON.parse(localStorage.getItem("hut.mobile.nav")).route.ref === ref, REF("term:tab2"));
      await p.evaluate(() => document.activeElement?.blur());
      await openMenu(ui);
      expect(await row(p, "Close session").locator("small").textContent()).toBe("Ends this shell");
      await row(p, "Close session").click();
      await p.waitForSelector(".confirm-modal");
      expect(await p.textContent(".confirm-modal .confirm-body")).toBe("This ends the shell in conch and closes its tab.");
      await p.click(".confirm-modal .modal-btn.primary");
      await p.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      expect(await p.locator(".confirm-modal").count()).toBe(0); // asked once
      // A row's ✕ closes one from the project; the last leaves none, and none
      // comes back.
      // (This phone's tabs come before the agents other devices run.)
      for (const left of [1, 0]) {
        await p.locator(".m-pj-end:visible").first().click();
        await p.click(".confirm-modal .modal-btn.primary");
        await p.waitForFunction((n) => document.querySelectorAll(".term-shell .xterm").length === n, left);
      }
      await sleep(500);
      expect(await p.locator(".term-shell .xterm").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility: 44pt targets, every row named, Reduce Motion, Reduce Transparency, contrast in dark and light", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      await threeSessions(ui);
      await openMenu(ui);
      await assertTargets(p, ".m-menu");
      await assertNames(p.locator(".m-menu"));
      const snap = await p.locator(".m-menu").ariaSnapshot();
      expect(snap).toContain('group "Font size, 13 points"');
      expect(snap).toMatch(/menuitemcheckbox "D-pad/);
      await assertContrast(p, [".m-menu-row .txt", ".m-menu-row small", ".m-menu-palette .val", ".m-menu-palette .val b", ".m-menu-pal"]);
      await closeMenu(ui);
      // Reduce Motion: it fades in rather than growing out of ⋯, then stands still.
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.click(".m-ses-more");
      expect(await p.locator(".m-menu").evaluate((e) => getComputedStyle(e).animationName)).toBe("m-sheet-fade-in");
      await p.waitForFunction(() => document.querySelector(".m-menu")?.getAnimations({ subtree: true }).every((a) => a.playState !== "running"));
      await assertReducedMotion(p, [".m-menu"]);
      await p.emulateMedia({ reducedMotion: null });
      await closeMenu(ui);
      await openMenu(ui);
      await assertReducedTransparency(p, [".m-menu"]);
      await closeMenu(ui);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
