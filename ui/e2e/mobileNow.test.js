// The iPhone's Now tab (ui/src/mobileNow.js over mobileNowModel.js;
// design/iphone/now.html A, B; accessibility.html A, F, H), on the fake
// backend with the iPhone world at 390×844. Pinned: every agent on every
// connected server in Waiting on you · Working · Done recently (an error
// agent never, an exited one as Ended under Done recently; pi, unreachable,
// lists nothing, Q14); a row is one element read by VoiceOver as one
// sentence and a tap opens its session; the server strip filters (kept in
// mobileStore `nowServerFilter`) and is one adjustable (role slider, Q19);
// Filter by server; the tab's badge; the inline title's counts (now B); the
// keyboard never opens by itself; the rows stack at AX3; 44pt targets,
// names, Reduce Motion (the ring stands still), Reduce Transparency and
// contrast, dark and light.
//
// The old Now root's tests (the Servers list, Recent projects) were
// rewritten in mobileShell.test.js for this screen.
//
// The pure parts are pinned in ui/test/mobileNowModel.test.js. The world's
// screens give some agents their real last lines rather than the mockups'
// (slice D1b), so rows are asserted by project, state and order, and the
// lines only where the world already says the mockup's words.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, setAppearance,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const view = (ui) => ui.page.evaluate(() => ({ tab: document.body.dataset.mtab, view: document.body.dataset.mview }));
const SEC = (id) => `.m-now-sec[data-group="${id}"]`;
const STUDIO = "hutson@studio:0";
const BOX = "dev@box.tail3c1e.ts.net:0";

/// Boot on Now with the mockup's insets, once the agents' first read is in.
async function openNow(opts = {}) {
  const ui = await bootPhone(pw, { world: "iphone", ...opts });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 5, null, { timeout: 15000 });
  return ui;
}

const rowsOf = (ui, id) => texts(ui, `${SEC(id)} .m-now-title`);

describe.skipIf(!ready)("the iPhone's Now tab", () => {
  test("now A: every agent on every connected server, grouped by what you do next; errors and pi's left out (Q14)", async () => {
    const ui = await openNow();
    try {
      expect(await view(ui)).toEqual({ tab: "now", view: "now" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("Now");
      expect(await texts(ui, ".m-now-sec h2")).toEqual(["Waiting on you", "Working", "Done recently"]);
      expect(await texts(ui, ".m-now-count")).toEqual(["2", "2", "1"]);
      // Waiting newest first; studio's and box's.
      expect(await rowsOf(ui, "waiting")).toEqual(["term.hut", "hut-server"]);
      expect((await rowsOf(ui, "working")).sort()).toEqual(["term.hut", "vtparse"]);
      // The exited agent under Done recently, reading Ended (Q20); the done
      // ones an hour and more ago are past "recently" (the cards' 10 minutes).
      expect(await rowsOf(ui, "done")).toEqual(["hut-server"]);
      expect(await ui.page.getAttribute(`${SEC("done")} .m-now-row`, "data-state")).toBe("ended");
      expect(await ui.page.textContent(`${SEC("done")} .m-now-trail`)).toMatch(/^Ended/);
      // Nothing of pi's (the sensors agent waits there; homelab's errored).
      expect(await ui.page.locator('.m-now-row:has(.m-now-title:text-is("sensors"))').count()).toBe(0);
      expect(await ui.page.locator('.m-now-row:has(.m-now-title:text-is("homelab"))').count()).toBe(0);
      // A row: the shape in the lead (the head carries the word), the words
      // (a waiting one quoted), agent · branch · server, the time.
      const hs = `${SEC("waiting")} .m-now-row:nth-child(2)`;
      expect(await ui.page.getAttribute(`${hs} .m-glyph`, "class")).toBe("m-glyph lg waiting");
      expect(await ui.page.textContent(`${hs} .m-now-line.quote`)).toBe("Run cargo test -p hut-proto? (y/n)");
      expect(await texts(ui, `${hs} .m-now-meta > *`)).toEqual(["claude", "·", "fix/attach-resize", "·", "box"]);
      expect(await ui.page.textContent(`${hs} .m-now-trail`)).toBe("6m");
      expect(await texts(ui, `${SEC("waiting")} .m-now-trail`)).toEqual(["2m", "6m"]);
      // Rows are ≥ 60pt, full width of the list.
      const b = await ui.page.locator(".m-now-row").first().boundingBox();
      expect(b.height).toBeGreaterThanOrEqual(60);
      // The badge: every agent waiting on you.
      expect(await ui.page.textContent("#m-tab-now .m-badge, #m-tab-now [class*=badge]")).toBe("2");
      // The keyboard never opens by itself (Q28).
      expect(await ui.page.evaluate(() => {
        const a = document.activeElement;
        return { typing: !!a && /^(INPUT|TEXTAREA)$/.test(a.tagName), kb: document.body.hasAttribute("data-mkb") };
      })).toEqual({ typing: false, kb: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility H: a row is one element, read as one sentence in a fixed order; branch and server are more content", async () => {
    const ui = await openNow();
    try {
      const labels = await ui.page.$$eval(".m-now-row", (els) => els.map((e) => e.getAttribute("aria-label")));
      expect(labels[1]).toBe("claude, hut-server, Waiting on you: Run cargo test -p hut-proto? y or n. 6 minutes ago.");
      expect(labels[0]).toMatch(/^claude, term\.hut, Waiting on you: .+ 2 minutes ago\.$/);
      expect(labels.find((l) => l.startsWith("codex"))).toMatch(/^codex, vtparse, Working: Rewriting Parser advance as a table-driven state machine\./);
      expect(labels.at(-1)).toMatch(/^claude, hut-server, Ended/);
      expect(await ui.page.getAttribute(`${SEC("waiting")} .m-now-row:nth-child(2)`, "aria-description")).toBe("Branch fix/attach-resize. Server box.");
      // The section heads: "Waiting on you, 2. Heading."
      expect(await ui.page.$$eval(".m-now-sec h2", (els) => els.map((e) => e.getAttribute("aria-label")))).toEqual([
        "Waiting on you, 2", "Working, 2", "Done recently, 1",
      ]);
      // The order: Filter, the title, the strip, then each head and its rows.
      const snap = await ui.page.locator("#m-screen").ariaSnapshot();
      expect(snap).toMatch(/- heading "Now" \[level=1\]/);
      expect(snap.indexOf('slider "Servers"')).toBeLessThan(snap.indexOf('heading "Waiting on you, 2"'));
      expect(snap.indexOf('heading "Waiting on you, 2"')).toBeLessThan(snap.indexOf('button "claude, term.hut, Waiting on you'));
      expect(await ui.page.getAttribute(".m-nav .m-now-filter", "aria-label")).toBe("Filter by server");
      // No approve, stop or delete control anywhere on Now.
      const names = await ui.page.$$eval("#m-screen button, .m-nav button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.some((n) => /\b(approve|allow|deny|stop|kill|delete)\b/i.test(n.replace(/Allow edit[^.]*\?/, "")))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a tap opens the session: a pane by its holder, a background agent as a new shell (no keyboard)", async () => {
    const ui = await openNow();
    try {
      await ui.page.click(`${SEC("waiting")} .m-now-row:nth-child(1)`);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
      let nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(nav.route.view).toBe("session");
      // Opened by its holder: the pane studio's desktop holds, attached here
      // (the route's ref then names the tab it landed on).
      expect(nav.route.ref).toMatch(new RegExp(`^${STUDIO}/termhut/`));
      expect(JSON.stringify(ui.backend.calls.filter((c) => /pty|attach|watch/.test(c.cmd)))).toContain("hut_sh_termhutwait");
      expect(await ui.page.evaluate(() => /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? ""))).toBe(false);
      // Back on Now: hut-server's background claude has no pane — its own
      // shell, running the agents command.
      // It opened on Projects, over its project: back down, then Now.
      expect((await view(ui)).tab).toBe("projects");
      await ui.page.click(".m-ses-back");
      await ui.page.click(".m-nav .m-back");
      await ui.page.click("#m-tab-now");
      await ui.page.waitForSelector(`${SEC("waiting")} .m-now-row:nth-child(2)`);
      await ui.page.click(`${SEC("waiting")} .m-now-row:nth-child(2)`);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
      nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect(nav.route.ref.startsWith(`${BOX}/hutserver/term:`)).toBe(true);
      await sleep(300);
      const ran = JSON.stringify([...ui.backend.callsOf("pty_spawn"), ...ui.backend.callsOf("pty_write")]);
      const typed = ui.backend.callsOf("pty_write").map((w) => (Array.isArray(w.data) ? String.fromCharCode(...w.data) : String(w.data ?? ""))).join("");
      expect(ran.includes("claude agents") || typed.includes("claude agents")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server strip: a chip per server with its health; a tap filters to it, kept on this device; again shows all", async () => {
    const ui = await openNow();
    try {
      expect(await texts(ui, ".m-now-chip")).toEqual(["studio", "box", "pi · Disconnected"]);
      expect(await ui.page.$$eval(".m-now-chip .m-glyph", (els) => els.map((e) => e.className))).toEqual([
        "m-glyph ok", "m-glyph ok", "m-glyph error",
      ]);
      // 30pt drawn, 44pt to the finger (Q17).
      const chip = await ui.page.locator(".m-now-chip").first().boundingBox();
      expect(Math.round(chip.height)).toBe(30);
      const slop = await ui.page.$eval(".m-now-chip", (e) => {
        const s = getComputedStyle(e, "::after");
        return [parseFloat(s.width), parseFloat(s.height)];
      });
      expect(Math.min(...slop)).toBeGreaterThanOrEqual(44);
      await ui.page.click('.m-now-chip[data-server="dev@box.tail3c1e.ts.net:0"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 3);
      expect(await texts(ui, ".m-now-meta > :last-child")).toEqual(["box", "box", "box"]);
      expect(await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nowServerFilter")))).toBe(BOX);
      expect(await ui.page.getAttribute(".m-now-strip", "aria-valuetext")).toBe("box, connected, filtered");
      // The badge still counts every server's.
      expect(await ui.page.textContent("#m-tab-now [class*=badge]")).toBe("2");
      // Kept across a trip away and back.
      await ui.page.click("#m-tab-settings");
      await ui.page.click("#m-tab-now");
      await ui.page.waitForSelector(".m-now-row");
      expect(await ui.page.locator(".m-now-row").count()).toBe(3);
      await ui.page.click('.m-now-chip[data-server="dev@box.tail3c1e.ts.net:0"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 5);
      expect(await ui.page.evaluate(() => localStorage.getItem("hut.mobile.nowServerFilter"))).toBeNull();
      // Filter by server: All servers, then each; choosing one filters.
      await ui.page.click(".m-nav .m-now-filter");
      await ui.page.waitForSelector('.m-menu [role^="menuitem"]');
      expect((await texts(ui, '.m-menu [role^="menuitem"]')).map((t) => t.replace(/\s+/g, " "))).toEqual([
        "All servers", "studio", "box", "piDisconnected",
      ]);
      await ui.page.click('.m-menu [role^="menuitem"]:has-text("studio")');
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 2);
      expect(await texts(ui, ".m-now-meta > :last-child")).toEqual(["studio", "studio"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the strip is one adjustable for VoiceOver (Q19): swipe up or down chooses, a double-tap filters", async () => {
    const ui = await openNow();
    try {
      const s = ".m-now-strip";
      const attrs = () => ui.page.$eval(s, (e) => ({
        role: e.getAttribute("role"), label: e.getAttribute("aria-label"), now: e.getAttribute("aria-valuenow"),
        text: e.getAttribute("aria-valuetext"), min: e.getAttribute("aria-valuemin"), max: e.getAttribute("aria-valuemax"),
      }));
      expect(await attrs()).toEqual({ role: "slider", label: "Servers", now: "0", text: "studio, connected", min: "0", max: "2" });
      expect(await ui.page.getAttribute(s, "aria-description")).toBe("Swipe up or down to choose a server, double-tap to filter.");
      // One stop: the chips aren't separate elements.
      expect(await ui.page.locator(`${s} button, ${s} [tabindex]`).count()).toBe(0);
      await ui.page.focus(s);
      await ui.page.keyboard.press("ArrowUp");
      await ui.page.keyboard.press("ArrowUp");
      expect((await attrs()).text).toBe("pi, disconnected");
      await ui.page.keyboard.press("ArrowUp"); // the end
      expect((await attrs()).now).toBe("2");
      await ui.page.keyboard.press("ArrowDown");
      expect((await attrs()).text).toBe("box, connected");
      // Choosing isn't filtering.
      expect(await ui.page.locator(".m-now-row").count()).toBe(5);
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 3);
      expect((await attrs()).text).toBe("box, connected, filtered");
      // Focus stays on the strip across the repaint.
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("m-now-strip"))).toBe(true);
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 5);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("now B: scrolled, the title goes inline with the counts under it", async () => {
    const ui = await openNow();
    try {
      await ui.page.addStyleTag({ content: "html.mobile .m-screen::after { content: ''; display: block; height: 2000px; }" });
      await ui.page.evaluate(() => {
        const s = document.getElementById("m-screen");
        s.scrollTop = 352;
        s.dispatchEvent(new Event("scroll"));
      });
      await sleep(400);
      expect(await ui.page.evaluate(() => document.body.hasAttribute("data-mtitle"))).toBe(true);
      expect(await texts(ui, ".m-nav .m-ntitle > *")).toEqual(["Now", "2 waiting · 2 working"]);
      expect(await ui.page.getAttribute(".m-tabbar", "data-min")).toBe("1");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility A: at AX3 the rows stack, the time in words beside the glyph, the agent's words in full", async () => {
    const ui = await openNow({ init: [() => (window.__HUT_BODY_PX__ = 40)] });
    try {
      expect(await ui.page.evaluate(() => document.documentElement.dataset.ax)).toBe("AX3");
      const r = `${SEC("waiting")} .m-now-row:nth-child(2)`;
      expect(await ui.page.isVisible(`${r} .m-now-ax`)).toBe(true);
      expect(await ui.page.textContent(`${r} .m-now-ax`)).toBe("6 min ago");
      expect(await ui.page.isVisible(`${r} .m-now-trail`)).toBe(false);
      // The lead sits above the title.
      const lead = await ui.page.locator(`${r} .m-now-lead`).boundingBox();
      const title = await ui.page.locator(`${r} .m-now-title`).boundingBox();
      expect(lead.y + lead.height).toBeLessThanOrEqual(title.y + 1);
      // No clamp: the line is as tall as it needs.
      expect(await ui.page.$eval(`${r} .m-now-line`, (e) => getComputedStyle(e).webkitLineClamp)).toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("44pt targets, names, contrast dark and light; Reduce Motion stills the ring (accessibility F); Reduce Transparency", async () => {
    const ui = await openNow();
    try {
      await assertTargets(ui.page, "#m-screen");
      await assertTargets(ui.page, ".m-nav-right");
      await assertNames(ui.page.locator("#m-screen"));
      await assertNames(ui.page.locator(".m-nav"));
      // (before the contrast pass: a painted theme's inline roles outrank the glass switch)
      await assertReducedTransparency(ui.page, [".m-nav .m-now-filter"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await assertContrast(ui.page, [
        ".m-now-head h2", ".m-now-count", ".m-now-title", ".m-now-line", ".m-now-meta", ".m-now-trail time", ".m-now-chip",
      ]);
      await setAppearance(ui.page, "dark");
      await assertReducedMotion(ui.page, [".m-now-row .m-glyph.working"]);
      expect(await ui.page.$eval(".m-now-row .m-glyph.working", (e) => getComputedStyle(e, "::before").borderTopColor))
        .not.toBe(await ui.page.$eval(".m-now-row .m-glyph.working", (e) => getComputedStyle(e, "::before").borderLeftColor));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
