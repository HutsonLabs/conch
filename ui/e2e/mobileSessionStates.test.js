// The session screen's states (design/iphone/states.html B, C, F; SES4),
// driven on harness.js's fake backend with `?mobile=1` at 390×844 on the
// mockups' world: a server connecting (or reconnecting through the connect
// stages) folds into three stages over the session with "Step x of 3" and
// Cancel; a link that drops gets the glass banner, the terminal dims and
// typing waits, with Retry now / Reconnect; an ended agent's session keeps
// its transcript read-only under "Ended", with New claude session (a new
// agent in the same project) and Review. No approve, stop or delete
// controls; 44pt targets, names, Reduce Motion, Reduce Transparency and
// contrast in dark and light.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, phoneInsets, OSC } from "./mobileFixture.js";
import { SCREENS, connOf } from "./iphoneWorld.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STUDIO = connOf("studio");
const STUDIO_KEY = "hutson@studio:0";
const REF = (tab) => `${STUDIO_KEY}/termhut/term:${tab}`;
const navNow = (ui) => ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
const typing = (ui) => ui.page.evaluate(() => !!document.activeElement?.matches?.(".xterm-helper-textarea"));
const phase = (ui) => ui.page.evaluate(() => document.body.dataset.msst ?? "live");
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const state = (ui, s) => ui.backend.emit("remote://state", { conn: STUDIO, ...s });

/// Boot on Now with conch's first shell (studio) as the last session,
/// and open it from the accessory; pi is up, so nothing else is down.
async function openSession() {
  const last = { view: "session", id: "termhut/term:tab1", ref: REF("tab1") };
  const ui = await bootPhone(pw, {
    world: "iphone",
    worldOpts: { states: { pi: "connected" } },
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)), { v: 2, tab: "now", route: null, last }],
  });
  await phoneInsets(ui.page);
  await ui.page.click(".m-tacc");
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  await ui.page.waitForSelector(".m-ses-title");
  return ui;
}

/// The ended conch-server session on box (iphoneWorld.js hutserver-ended, a
/// legacy pane listed dead): Projects › conch-server › its Ended row, as a
/// person gets there; its transcript painted on the tab it attached.
async function openEnded() {
  const ui = await bootPhone(pw, {
    world: "iphone",
    worldOpts: { states: { pi: "connected" } },
    init: [(nav) => localStorage.setItem("hut.mobile.nav", JSON.stringify(nav)),
      { v: 2, tab: "projects", route: { view: "project", id: "hutserver", seg: "sessions" } }],
  });
  await phoneInsets(ui.page);
  await ui.page.waitForSelector('.m-pj-row[data-state="ended"]', { timeout: 15000 });
  await ui.page.click('.m-pj-row[data-state="ended"]');
  await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
  await ui.page.waitForSelector(".m-sst-end", { timeout: 8000 });
  ui.out(ui.ids().at(-1), SCREENS.hut_mac0001_sh_hutserverended.replace(/\n/g, "\r\n"));
  return ui;
}

describe.skipIf(!ready)("the session's states (states B, C, F)", () => {
  test("B: connecting folds into three stages, Step x of 3, each a shape, a word and a time; Cancel goes back; connected clears it", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      state(ui, { state: "connecting", status: "connecting" });
      await p.waitForSelector(".m-sst-stages");
      expect(await phase(ui)).toBe("stages");
      expect(await p.textContent(".m-sst-stages h2")).toBe("Opening zsh on studio".replace("zsh", await p.textContent(".m-ses-now b")));
      expect(await p.textContent(".m-sst-sub")).toBe("Step 1 of 3 · usually a couple of seconds");
      // The title's state (mobileSession.js repaints it on its own beat).
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Connecting");
      for (const status of ["authenticating", "probing", "starting_proxy", "handshaking"]) {
        state(ui, { state: "connecting", status });
        await sleep(120);
      }
      await p.waitForFunction(() => document.querySelector(".m-sst-sub")?.textContent.startsWith("Step 2 of 3"));
      expect(await texts(ui, ".m-sst-row b")).toEqual(["Signed in over SSH", "Starting conch-server", "Attach to the session"]);
      expect(await p.$$eval(".m-sst-row", (els) => els.map((e) => e.dataset.state))).toEqual(["done", "active", "pending"]);
      expect(await p.$$eval(".m-sst-row .m-glyph", (els) => els.map((e) => e.className.replace("m-glyph lg ", "")))).toEqual(["done", "working", "pending"]);
      expect(await texts(ui, ".m-sst-row small")).toEqual(["studio · this phone's key", "Already installed · handshaking", "Restore the scrollback, then go live"]);
      expect(await p.textContent(".m-sst-row .m-sst-t")).toMatch(/^\d+\.\d s$/);
      // VoiceOver: a polite live region; each row one sentence.
      expect(await p.getAttribute(".m-sst-stages", "aria-live")).toBe("polite");
      expect(await p.getAttribute('.m-sst-row[data-stage="start"]', "aria-label")).toBe("Starting conch-server, in progress");
      // No terminal yet: a still skeleton; the session bar gives way to Cancel.
      expect(await p.isVisible(".m-sst-skel")).toBe(true);
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      expect(await p.textContent(".m-sst-cancel button")).toBe("Cancel");
      await assertTargets(p, ".m-sst-cancel");
      await assertNames(p.locator(".m-ses"));
      await assertReducedMotion(p, [".m-sst-row .m-glyph.working"]);
      await p.emulateMedia({ reducedMotion: null });
      await assertReducedTransparency(p, [".m-sst-cancel .m-glass"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      await assertContrast(p, [".m-sst-stages h2", ".m-sst-sub", ".m-sst-row b", ".m-sst-row small", ".m-sst-t", ".m-sst-cancel button"]);
      // Typing waits.
      await p.click("#terminal-pane", { force: true }).catch(() => {});
      expect(await typing(ui)).toBe(false);
      // Connected: gone, the bar back.
      state(ui, { state: "connected" });
      await p.waitForFunction(() => !document.querySelector(".m-sst-stages"));
      expect(await phase(ui)).toBe("live");
      expect(await p.isVisible(".m-ses-bar")).toBe(true);
      expect(await p.getAttribute(".m-ses-kbd", "aria-label")).toBe("Show keyboard");
      // Again, then Cancel: back to the project.
      state(ui, { state: "connecting", status: "connecting" });
      await p.waitForSelector(".m-sst-cancel button");
      await p.click(".m-sst-cancel button");
      await p.waitForFunction(() => document.body.dataset.mview !== "session");
      expect((await navNow(ui)).route.view).toBe("project");
      expect(await phase(ui)).toBe("live");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("B: a reconnect walks the same three; a failed stage becomes a triangle with the cause, and Retry takes Cancel's place", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      state(ui, { state: "reconnecting" });
      state(ui, { state: "reconnecting", status: "connecting" });
      await p.waitForSelector(".m-sst-stages");
      expect(await p.textContent(".m-sst-stages h2")).toMatch(/^Reconnecting .+ on studio$/);
      state(ui, { state: "reconnecting", status: "authenticating" });
      state(ui, { state: "disconnected", error: { stage: "auth", status: "authenticating", kind: "auth", detail: "Permission denied (publickey)" } });
      await p.waitForSelector('.m-sst-row[data-state="failed"]');
      expect(await p.textContent(".m-sst-stages h2")).toMatch(/^Couldn't open .+ on studio$/);
      expect(await p.textContent(".m-sst-sub")).toBe("Step 1 of 3 · stopped");
      expect(await p.textContent('.m-sst-row[data-state="failed"] small')).toBe("Permission denied (publickey)");
      expect(await p.locator('.m-sst-row[data-state="failed"] .m-glyph.error').count()).toBe(1);
      expect(await p.textContent(".m-sst-cancel button")).toBe("Retry");
      await p.evaluate(() => window.addEventListener("reconnect-workspace", () => (window.__reconnects = (window.__reconnects ?? 0) + 1)));
      await p.click(".m-sst-cancel button");
      expect(await p.evaluate(() => window.__reconnects ?? 0)).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("C: the link drops — the banner under the title, the terminal dimmed but kept, typing waits; Retry now, then Reconnect once it gave up", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      const [pty] = ui.ids();
      ui.out(pty, `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
      await sleep(300);
      state(ui, { state: "reconnecting" });
      await p.waitForSelector(".m-sst-banner");
      expect(await phase(ui)).toBe("dropped");
      await p.waitForFunction(() => document.querySelector(".m-ses-state")?.textContent === "Disconnected");
      expect(await p.textContent(".m-sst-body b")).toBe("Reconnecting to studio…");
      expect(await p.textContent(".m-sst-body span")).toMatch(/^Lost (just now|\d+ s ago)\. Your scrollback is kept, and claude keeps working on studio\.$/);
      expect(await p.getAttribute(".m-sst-banner", "role")).toBe("status");
      expect(await p.locator(".m-sst-banner .m-glyph.working").count()).toBe(1);
      // Under the title, glass.
      const [title, ban] = await Promise.all([".m-ses-title", ".m-sst-banner"].map((s) => p.locator(s).boundingBox()));
      expect(ban.y).toBeGreaterThan(title.y + title.height);
      expect(Math.round(ban.x)).toBe(12);
      // The terminal dims, it doesn't vanish; its scrollback is still there.
      expect(await p.evaluate(() => getComputedStyle(document.getElementById("terminal-pane")).opacity)).toBe("0.6");
      expect(await p.isVisible("#terminal-pane")).toBe(true);
      // Typing waits: the keyboard button says why and does nothing; a tap
      // on the terminal doesn't take the caret either.
      expect(await p.getAttribute(".m-ses-kbd", "aria-disabled")).toBe("true");
      expect(await p.getAttribute(".m-ses-kbd", "aria-label")).toBe("Show keyboard, unavailable until reconnected");
      await p.click(".m-ses-kbd", { force: true });
      expect(await typing(ui)).toBe(false);
      await p.evaluate(() => document.querySelector("#terminal-pane .xterm-helper-textarea")?.focus());
      expect(await typing(ui)).toBe(false);
      await assertTargets(p, ".m-sst-banner");
      await assertNames(p.locator(".m-ses"));
      await assertReducedMotion(p, [".m-sst-banner .m-glyph.working"]);
      await p.emulateMedia({ reducedMotion: null }); // (its 0.01ms transitions would still be running)
      await assertReducedTransparency(p, [".m-sst-banner"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      await assertContrast(p, [".m-sst-body b", ".m-sst-body span", ".m-sst-banner button"]);
      // Retry now: reconnects the session's server.
      await p.evaluate(() => window.addEventListener("reconnect-workspace", () => (window.__reconnects = (window.__reconnects ?? 0) + 1)));
      expect(await p.textContent(".m-sst-banner button")).toBe("Retry now");
      await p.click(".m-sst-banner button");
      expect(await p.evaluate(() => window.__reconnects ?? 0)).toBe(1);
      // It gave up: the cause, a triangle, Reconnect.
      state(ui, { state: "disconnected", error: { stage: "connect", kind: "transient", detail: "studio:22 timed out after 10 s" } });
      await p.waitForFunction(() => document.querySelector(".m-sst-body b")?.textContent === "Can't reach studio");
      expect(await p.textContent(".m-sst-body span")).toMatch(/^Lost (just now|\d+ s ago): studio:22 timed out after 10 s\. Your scrollback is kept\.$/);
      expect(await p.locator(".m-sst-banner .m-glyph.error").count()).toBe(1);
      expect(await p.textContent(".m-sst-banner button")).toBe("Reconnect");
      await p.click(".m-sst-banner button");
      expect(await p.evaluate(() => window.__reconnects ?? 0)).toBe(2);
      // Back: full strength, typing again.
      state(ui, { state: "connected" });
      await p.waitForFunction(() => !document.querySelector(".m-sst-banner"));
      expect(await p.evaluate(() => getComputedStyle(document.getElementById("terminal-pane")).opacity)).toBe("1");
      expect(await p.getAttribute(".m-ses-kbd", "aria-disabled")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("C: the world's \"Lost connection\" toast doesn't cover the session screen", async () => {
    const ui = await openSession();
    try {
      const p = ui.page;
      state(ui, { state: "reconnecting" });
      state(ui, { state: "disconnected", error: { stage: "connect", kind: "transient", detail: "timed out" } });
      await p.waitForSelector(".m-sst-banner");
      await sleep(300);
      const shown = await p.$$eval("#toasts .toast", (els) => els.filter((e) => /^Lost connection to /.test(e.textContent) && getComputedStyle(e).display !== "none").length);
      expect(shown).toBe(0);
    } finally {
      await ui.close();
    }
  }, T);
  test("F: an ended agent — Ended in the title, the transcript read-only at full strength, New claude session and Review; nothing stops or deletes", async () => {
    const ui = await openEnded();
    try {
      const p = ui.page;
      expect(await phase(ui)).toBe("ended");
      // The title: Done's check and "Ended" (no end time on record here),
      // the capsule's own state line, read from the session's agent card.
      await p.waitForFunction(() => document.querySelector(".m-ses-title")?.getAttribute("aria-label") === "claude in conch-server, ended");
      expect(await p.textContent(".m-ses-name")).toBe("claude · conch-server");
      expect(await p.isVisible(".m-ses-state")).toBe(true);
      expect(await p.textContent(".m-ses-state")).toBe("Ended");
      expect(await p.locator(".m-ses-state .m-glyph.done").count()).toBe(1);
      expect(await p.locator(".m-ses-title .m-state").count()).toBe(1); // one state, not two
      expect(await p.locator(".m-sst-word").count()).toBe(0);
      // It stays so: nothing redraws the label away from the state.
      await sleep(1500);
      expect(await p.getAttribute(".m-ses-title", "aria-label")).toBe("claude in conch-server, ended");
      expect(await p.textContent(".m-ses-state")).toBe("Ended");
      // The transcript stays at full strength; no keyboard, no session bar.
      expect(await p.evaluate(() => getComputedStyle(document.getElementById("terminal-pane")).opacity)).toBe("1");
      expect(await p.isVisible(".m-ses-bar")).toBe(false);
      await p.evaluate(() => document.querySelector("#terminal-pane .xterm-helper-textarea")?.focus());
      expect(await typing(ui)).toBe(false);
      expect(await p.textContent(".m-sst-why")).toBe("claude exited. This scrollback is read-only.");
      expect(await p.textContent(".m-sst-btn.primary")).toBe("New claude session");
      expect(await p.getAttribute(".m-sst-round", "aria-label")).toBe("Review what it changed");
      // 50pt in the thumb zone; Review beside it.
      const [nu, rv] = await Promise.all([".m-sst-btn.primary", ".m-sst-round"].map((s) => p.locator(s).boundingBox()));
      expect([nu.height, rv.width, rv.height]).toEqual([50, 50, 50]);
      expect(nu.y + nu.height).toBeGreaterThan(844 - 100);
      // Nothing here approves, stops or deletes an agent.
      const words = (await texts(ui, ".m-sst button, .m-sst [aria-label]")).join(" ")
        + (await p.$$eval(".m-sst [aria-label]", (els) => els.map((e) => e.getAttribute("aria-label")).join(" ")));
      expect(words).not.toMatch(/\b(approve|allow|stop|kill|delete|remove)\b/i);
      await assertTargets(p, ".m-sst-end");
      await assertNames(p.locator(".m-ses"));
      await assertContrast(p, [".m-sst-why span", ".m-sst-btn.primary span"]);
      await assertReducedTransparency(p, [".m-sst-end"]);
      await p.evaluate(() => delete document.documentElement.dataset.glass);
      // Review: the review of this agent's card.
      await p.click(".m-sst-round");
      await p.waitForFunction(() => document.body.dataset.mview === "review");
      expect((await navNow(ui)).route).toMatchObject({ view: "review", target: "dev@box.tail3c1e.ts.net:0|hut_mac0001_sh_hutserverended" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("F: New claude session starts a new agent in the same project and opens it", async () => {
    const ui = await openEnded();
    try {
      const p = ui.page;
      const before = (await navNow(ui)).route.ref;
      await p.click(".m-sst-btn.primary");
      await p.waitForFunction((ref) => {
        const r = JSON.parse(localStorage.getItem("hut.mobile.nav")).route;
        return r?.view === "session" && r.ref !== ref;
      }, before);
      const route = (await navNow(ui)).route;
      expect(route.ref.startsWith("dev@box.tail3c1e.ts.net:0/hutserver/term:")).toBe(true);
      expect(ui.backend.callsOf("pty_spawn").at(-1)).toMatchObject({ cwd: "/home/dev/code/conch-server", conn: connOf("box") });
      // Claude Code, typed into the new shell once it listens (agentTab.js,
      // as Project's New agent); nothing written anywhere else.
      const agentPty = ui.ids().at(-1);
      ui.out(agentPty, `${OSC("A")}$ ${OSC("B")}`);
      for (let i = 0; i < 30 && !ui.backend.callsOf("pty_write").some((w) => w.termId === agentPty); i++) await sleep(100);
      expect(ui.backend.callsOf("pty_write").filter((w) => w.termId === agentPty).map((w) => w.data).join("")).toBe("claude\r");
      expect(ui.backend.callsOf("pty_write").every((w) => w.termId === agentPty)).toBe(true);
      // A live session: the ended state is gone.
      await p.waitForFunction(() => !document.querySelector(".m-sst-end"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
