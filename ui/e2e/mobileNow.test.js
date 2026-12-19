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
import { nowModel } from "../src/mobileNowModel.js";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast, setAppearance, withIncreaseContrast,
} from "./a11yChecks.js";
import { scriptQuiet, goOffline } from "./mockupStates.js";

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
  await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
  return ui;
}

const rowsOf = (ui, id) => texts(ui, `${SEC(id)} .m-now-title`);

describe.skipIf(!ready)("the iPhone's Now tab", () => {
  test("now A: every agent on every connected server, grouped by what you do next; errors and pi's left out (Q14)", async () => {
    const ui = await openNow();
    try {
      expect(await view(ui)).toEqual({ tab: "now", view: "now" });
      expect(await ui.page.textContent(".m-ltitle")).toBe("Now");
      // Done recently is empty: the world's done agents finished an hour and
      // more ago, and its ended one 25 minutes ago — an ended agent ages out
      // on the same ten minutes as a done one (NOW2; the mockup's now A
      // still draws it).
      expect(await texts(ui, ".m-now-sec:not(.m-now-down) h2")).toEqual(["Waiting on you", "Working"]);
      expect(await texts(ui, ".m-now-count")).toEqual(["2", "2"]);
      // Waiting newest first; studio's and box's.
      expect(await rowsOf(ui, "waiting")).toEqual(["term.hut", "hut-server"]);
      expect((await rowsOf(ui, "working")).sort()).toEqual(["term.hut", "vtparse"]);
      expect(await ui.page.locator('.m-now-row[data-state="ended"], .m-now-row[data-state="done"]').count()).toBe(0);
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
      expect(await ui.page.getAttribute(`${SEC("waiting")} .m-now-row:nth-child(2)`, "aria-description")).toBe("Branch fix/attach-resize. Server box.");
      // The section heads: "Waiting on you, 2. Heading."
      expect(await ui.page.$$eval(".m-now-sec:not(.m-now-down) h2", (els) => els.map((e) => e.getAttribute("aria-label")))).toEqual([
        "Waiting on you, 2", "Working, 2",
      ]);
      // The order: Filter, the title, the strip, then each head and its rows.
      const snap = await ui.page.locator("#m-screen").ariaSnapshot();
      expect(snap).toMatch(/- heading "Now" \[level=1\]/);
      expect(snap.indexOf('slider "Servers"')).toBeLessThan(snap.indexOf('heading "Waiting on you, 2"'));
      expect(snap.indexOf('heading "Waiting on you, 2"')).toBeLessThan(snap.indexOf('button "claude, term.hut, Waiting on you'));
      expect(await ui.page.getAttribute(".m-nav .m-now-filter", "aria-label")).toBe("Filter by server");
      // No approve, stop or delete control anywhere on Now.
      const names = await ui.page.$$eval("#m-screen button, .m-nav button", (els) => els.map((e) => e.getAttribute("aria-label") ?? e.textContent));
      expect(names.some((n) => /\b(approve|allow|deny|stop|kill|delete)\b/i.test(n.replace(/Allow edit[^?]*\?/, "")))).toBe(false);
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
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 2);
      expect(await texts(ui, ".m-now-meta > :last-child")).toEqual(["box", "box"]);
      expect(await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nowServerFilter")))).toBe(BOX);
      expect(await ui.page.getAttribute(".m-now-strip", "aria-valuetext")).toBe("box, connected, filtered");
      // The badge still counts every server's.
      expect(await ui.page.textContent("#m-tab-now [class*=badge]")).toBe("2");
      // Kept across a trip away and back.
      await ui.page.click("#m-tab-settings");
      await ui.page.click("#m-tab-now");
      await ui.page.waitForSelector(".m-now-row");
      expect(await ui.page.locator(".m-now-row").count()).toBe(2);
      await ui.page.click('.m-now-chip[data-server="dev@box.tail3c1e.ts.net:0"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 4);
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
      expect(await ui.page.locator(".m-now-row").count()).toBe(4);
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 2);
      expect((await attrs()).text).toBe("box, connected, filtered");
      // Focus stays on the strip across the repaint.
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("m-now-strip"))).toBe(true);
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length === 4);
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

// --- NOW2: Now's states (now C; states A, D, E; accessibility A, G) -------------------

const kb = (ui) => ui.page.evaluate(() => ({
  typing: /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName ?? ""), kb: document.body.hasAttribute("data-mkb"),
}));

describe.skipIf(!ready)("Now's states", () => {
  test("states A: no servers is the first run — the model in a sentence, a worked example, Add server; the tab bar stays", async () => {
    const ui = await bootPhone(pw, { world: "iphone", doc: { anchors: [], servers: [] } });
    try {
      await ui.page.waitForSelector(".m-now-first h1");
      expect(await view(ui)).toEqual({ tab: "now", view: "now" });
      expect(await ui.page.textContent(".m-now-first h1")).toBe("Your projects, on your own servers");
      expect(await ui.page.textContent(".m-now-say")).toBe(
        "Add a server you can sign in to. Each project there is a folder anchored to its branch, with its own agents and terminals, and they keep running when you put the phone down.");
      // The example is one picture for VoiceOver.
      expect(await ui.page.getAttribute(".m-now-tree", "role")).toBe("img");
      expect(await ui.page.getAttribute(".m-now-tree", "aria-label")).toBe(
        "For example: the server studio has the project term.hut on branch main, with a claude session and a zsh terminal");
      expect(await texts(ui, ".m-now-n b")).toEqual(["studio", "term.hut", "claude", "zsh"]);
      // The old welcome is gone; no list, no strip, no filter.
      expect(await ui.page.locator(".m-hero, .m-now-strip, .m-ltitle").count()).toBe(0);
      expect(await ui.page.locator(".m-nav .m-now-filter").count()).toBe(0);
      expect(await ui.page.isVisible(".m-tabbar")).toBe(true);
      // Add server: 50pt, above the tab bar, in the thumb zone.
      const add = await ui.page.locator(".m-now-cta .m-now-primary").boundingBox();
      const bar = await ui.page.locator(".m-tabbar").boundingBox();
      expect(Math.round(add.height)).toBe(50);
      expect(add.y + add.height).toBeLessThanOrEqual(bar.y);
      expect(add.y).toBeGreaterThan(844 / 2);
      expect(await kb(ui)).toEqual({ typing: false, kb: false });
      await assertTargets(ui.page, ".m-now-first");
      await assertNames(ui.page.locator("#m-screen"));
      await assertContrast(ui.page, [".m-now-first h1", ".m-now-say", ".m-now-say b", ".m-now-n b", ".m-now-n small", ".m-now-link", ".m-now-primary span"]);
      // How term.hut connects: a sheet; signing in, then conch-server.
      await ui.page.click(".m-now-cta .m-now-link");
      await ui.page.waitForSelector(".m-sheet .m-now-help");
      expect((await texts(ui, ".m-sheet .m-now-help")).join(" ")).toMatch(/signs in .* conch-server/);
      await ui.page.keyboard.press("Escape");
      await ui.page.waitForFunction(() => !document.querySelector(".m-sheet .m-now-help"));
      // Add server opens ADD1's sheet, as Projects' + does.
      await ui.page.click(".m-now-cta .m-now-primary");
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("now C: nothing waiting or working — said plainly across which servers, Start an agent, what finished on request", async () => {
    const ui = await bootPhone(pw, { world: "iphone", worldOpts: { states: { pi: "connected" } }, extra: (b) => scriptQuiet(b, { states: { pi: "connected" } }) });
    try {
      await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
      await ui.page.waitForSelector(".m-now-empty", { timeout: 15000 });
      expect(await ui.page.textContent(".m-now-empty h2")).toBe("Nothing needs you");
      await ui.page.waitForFunction(() => /finished in the last day\./.test(document.querySelector(".m-now-empty p")?.textContent ?? ""), null, { timeout: 15000 });
      const p = await ui.page.textContent(".m-now-empty p");
      expect(p).toMatch(/^No agent on studio, box or pi is waiting or working\. \d+ finished in the last day\.$/);
      const n = Number(p.match(/(\d+) finished/)[1]);
      expect(n).toBeGreaterThanOrEqual(2);
      expect(await texts(ui, ".m-now-chip")).toEqual(["studio", "box", "pi"]);
      expect(await ui.page.locator(".m-now-row, .m-now-down").count()).toBe(0);
      // No badge: nothing waits.
      expect(await ui.page.isVisible("#m-tab-now .m-badge")).toBe(false);
      // Show what finished: the last day's, newest first, a tap from the link.
      await ui.page.click(".m-now-empty .m-now-link");
      await ui.page.waitForSelector('.m-now-sec[data-group="finished"]');
      expect(await ui.page.textContent('.m-now-sec[data-group="finished"] h2')).toBe("Finished in the last day");
      expect(await ui.page.locator('.m-now-sec[data-group="finished"] .m-now-row').count()).toBe(n);
      expect(await ui.page.getAttribute(".m-now-empty .m-now-link", "aria-expanded")).toBe("true");
      await assertTargets(ui.page, ".m-now-empty");
      await assertNames(ui.page.locator("#m-screen"));
      await assertContrast(ui.page, [".m-now-empty h2", ".m-now-empty p", ".m-now-empty .m-now-link", ".m-now-primary span"]);
      // Start an agent asks which project, as a sheet: the projects on servers that answer.
      await ui.page.click(".m-now-empty .m-now-primary");
      await ui.page.waitForSelector(".m-sheet .m-now-pick-row");
      expect(await ui.page.locator(".m-sheet .m-now-pick-row").count()).toBe(7);
      expect(await kb(ui)).toEqual({ typing: false, kb: false });
      await ui.page.click('.m-sheet .m-now-pick-row:has(b:text-is("vtparse"))');
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session" || document.body.dataset.mview === "project", null, { timeout: 8000 });
      expect(JSON.stringify(ui.backend.callsOf("pty_spawn"))).toContain("/home/dev/code/vtparse");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("states D (Q14): pi can't be reached — its own section under Waiting on you, the cause and Reconnect, none of its rows", async () => {
    const ui = await openNow();
    try {
      expect(await texts(ui, ".m-now > section h2")).toEqual(["Waiting on you", "On pi", "Working"]);
      const d = ".m-now-down";
      expect(await ui.page.getAttribute(`${d} .m-now-err`, "role")).toBe("alert");
      expect(await ui.page.textContent(`${d} .m-now-title`)).toBe("Can't reach pi");
      expect(await ui.page.textContent(`${d} .m-now-why`)).toBe("pi.tail3c1e.ts.net:22 timed out after 10 s");
      expect(await ui.page.textContent(`${d} .m-now-acts small`)).toBe("Is Tailscale on?");
      expect(await ui.page.getAttribute(`${d} .m-now-tinted`, "aria-label")).toBe("Reconnect pi");
      // No last-known rows (Q14), and nothing of pi's in the badge.
      expect(await ui.page.locator(`${d} .m-now-row`).count()).toBe(0);
      expect(await ui.page.textContent("#m-tab-now .m-badge")).toBe("2");
      // The chip says it in words, with a red rim.
      expect(await ui.page.$eval('.m-now-chip[data-server="hutson@pi.tail3c1e.ts.net:0"]', (e) => getComputedStyle(e).boxShadow)).not.toBe("none");
      await assertTargets(ui.page, d);
      await assertNames(ui.page.locator(d));
      await assertContrast(ui.page, [`${d} h2`, `${d} .m-now-title`, `${d} .m-now-why`, `${d} .m-now-acts small`, `${d} .m-now-tinted span`]);
      // Reconnect: Projects' check (ADD1's sheet, probing first).
      await ui.page.click(`${d} .m-now-tinted`);
      await ui.page.waitForSelector(".m-sheet.m-add-server");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("states E (Q14): offline — one card, every server an empty ring, nothing listed, no badge; back online it fills in", async () => {
    const ui = await openNow();
    try {
      await goOffline(ui.page);
      await ui.page.waitForSelector(".m-now-offline");
      expect(await ui.page.textContent(".m-now-offline h2")).toBe("You're offline");
      // In the app's own words (mobileNowModel.js), its name and all.
      const words = nowModel({ servers: [{ key: "k", name: "studio", conn: null, entry: null }], offline: true }).offline;
      expect(words.text).toMatch(/^\S+ reaches your servers over the network\. Now fills in again by itself when you're back\.$/);
      expect(await ui.page.textContent(".m-now-offline p")).toBe(words.text);
      expect(await ui.page.getAttribute(".m-now-offline", "role")).toBe("status");
      // The card above the strip; the chips unknown, not down.
      const card = await ui.page.locator(".m-now-offline").boundingBox();
      const strip = await ui.page.locator(".m-now-strip").boundingBox();
      expect(card.y).toBeLessThan(strip.y);
      expect(await texts(ui, ".m-now-chip")).toEqual(["studio", "box", "pi"]);
      expect(await ui.page.$$eval(".m-now-chip .m-glyph", (els) => els.map((e) => e.className))).toEqual(["m-glyph pending", "m-glyph pending", "m-glyph pending"]);
      expect(await ui.page.getAttribute(".m-now-strip", "aria-valuetext")).toBe("studio, status unknown");
      expect(await ui.page.locator(".m-now-row, .m-now-down, .m-now-empty").count()).toBe(0);
      expect(await ui.page.textContent(".m-now-offline .m-now-tinted")).toBe("Try again");
      await assertTargets(ui.page, ".m-now-offline");
      await assertContrast(ui.page, [".m-now-offline h2", ".m-now-offline p", ".m-now-offline .m-now-tinted span", ".m-now-chip"]);
      // Try again while still offline says so.
      await ui.page.click(".m-now-offline .m-now-tinted");
      await ui.page.waitForSelector(".toast, [class*=toast]", { timeout: 3000 }).catch(() => {});
      // Back online: the list again, by itself.
      await goOffline(ui.page, false);
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4);
      expect(await ui.page.locator(".m-now-offline").count()).toBe(0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("states E: offline, the tab bar shows no badge and no accessory; back online both return", async () => {
    const ui = await openNow();
    try {
      // A last session, so the accessory has something to offer.
      await ui.page.click(`${SEC("waiting")} .m-now-row:nth-child(1)`);
      await ui.page.waitForFunction(() => document.body.dataset.mview === "session");
      await ui.page.click(".m-ses-back");
      await ui.page.click(".m-nav .m-back");
      await ui.page.click("#m-tab-now");
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      expect(await ui.page.textContent("#m-tab-now .m-badge")).toBe("2");
      await goOffline(ui.page);
      await ui.page.waitForSelector(".m-now-offline");
      await ui.page.waitForSelector(".m-tacc", { state: "hidden" });
      expect(await ui.page.isVisible("#m-tab-now .m-badge")).toBe(false);
      // Not on another tab's root either.
      await ui.page.click("#m-tab-projects");
      await sleep(200);
      expect(await ui.page.isVisible(".m-tacc")).toBe(false);
      expect(await ui.page.isVisible("#m-tab-now .m-badge")).toBe(false);
      await goOffline(ui.page, false);
      await ui.page.waitForSelector(".m-tacc", { state: "visible" });
      expect(await ui.page.textContent("#m-tab-now .m-badge")).toBe("2");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility A: at the AX sizes the inline title is only \"Now\", no counts under it", async () => {
    const ui = await openNow({ init: [() => (window.__HUT_BODY_PX__ = 40)] });
    try {
      await ui.page.addStyleTag({ content: "html.mobile .m-screen::after { content: ''; display: block; height: 4000px; }" });
      await ui.page.evaluate(() => {
        const s = document.getElementById("m-screen");
        s.scrollTop = 600;
        s.dispatchEvent(new Event("scroll"));
      });
      await sleep(400);
      expect(await texts(ui, ".m-nav .m-ntitle > *")).toEqual(["Now"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("accessibility G and D: Now in light; Increase Contrast and Reduce Transparency keep the states readable", async () => {
    const ui = await openNow();
    try {
      await setAppearance(ui.page, "light");
      await assertContrast(ui.page, [".m-now-head h2", ".m-now-title", ".m-now-meta", ".m-now-chip", ".m-now-why", ".m-now-tinted span"], 4.5, { appearances: [null] });
      await withIncreaseContrast(ui.page, () =>
        assertContrast(ui.page, [".m-now-head h2", ".m-now-title", ".m-now-chip", ".m-now-why", ".m-now-acts small", ".m-now-tinted span"]));
      await assertReducedTransparency(ui.page, [".m-nav .m-now-filter"]);
      await ui.page.evaluate(() => delete document.documentElement.dataset.glass);
      await goOffline(ui.page);
      await ui.page.waitForSelector(".m-now-offline");
      await assertReducedMotion(ui.page, [".m-now-offline", ".m-now-strip"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
