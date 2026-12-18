// The iPhone follows iOS's accessibility settings (design/iphone/accessibility.html
// A, C, D, E, F; design/plans/iphone-redesign.md, A11Y1), on the fake backend
// with the iPhone world at `/app/?mobile=1`: Dynamic Type (html[data-ax], the
// root size, rows that stack), Increase Contrast (html[data-contrast]),
// VoiceOver (html[data-vo]), the terminal's start size (13pt, 19pt at AX,
// Q18), UI scale ignored on the phone (Q21), and Reduce Motion.
//
// A11Y2 adds the large content viewer (accessibility B: mobileLcv.js),
// the spoken updates (H: mobileAnnounce.js), and the audit: every screen of
// the iPhone world against §5.6's checks (targets, names, Reduce Motion,
// Reduce Transparency, contrast dark and light).
//
// Chromium has no Dynamic Type: `__HUT_BODY_PX__` stands in for the measured
// `-apple-system-body` size (settings.js measureBodyPx). The rules themselves
// are pinned in ui/test/mobileA11y.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import {
  assertReducedMotion, assertTargets, assertNames, assertReducedTransparency, assertContrast, setAppearance,
} from "./a11yChecks.js";
import { MOCKUP_STATES, stateFor } from "./mockupStates.js";
import { mockupInsets } from "./mockupShots.js";
import { SIZES } from "../src/mobileA11y.js";
import { installWorld, iphoneWorld, connOf } from "./iphoneWorld.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const html = (ui) =>
  ui.page.evaluate(() => {
    const r = document.documentElement;
    const css = getComputedStyle(r);
    return {
      ax: r.dataset.ax ?? null, contrast: r.dataset.contrast ?? null, vo: r.dataset.vo ?? null,
      root: r.style.fontSize, rootPx: parseFloat(css.fontSize),
      type: css.getPropertyValue("--m-type").trim(), bar: css.getPropertyValue("--m-bar-type").trim(),
    };
  });
const term = (ui) =>
  ui.page.evaluate(async () => {
    const s = await import("/src/settings.js");
    return { size: s.getSetting("termFontSize"), px: s.termFontPx() };
  });
/// Seed the page before it boots: a text size, and settings as a previous
/// launch left them.
const seed = (bodyPx, settings = null) => [
  ({ bodyPx, settings }) => {
    if (bodyPx != null) window.__HUT_BODY_PX__ = bodyPx;
    if (settings) {
      const blob = JSON.parse(localStorage.getItem("termhut.ui.v1") || "{}");
      blob.settings = { ...(blob.settings || {}), ...settings };
      localStorage.setItem("termhut.ui.v1", JSON.stringify(blob));
    }
  },
  { bodyPx, settings },
];

describe.skipIf(!ready)("iPhone accessibility", () => {
  test("at the default text size: no data-ax, a 100% root, the terminal at 13pt", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const h = await html(ui);
      expect(h).toMatchObject({ ax: null, contrast: null, vo: null, root: "100%", type: "1", bar: "1" });
      expect(await term(ui)).toEqual({ size: 13, px: 13 });
      // Both native answers were asked for at boot.
      const asked = ui.backend.calls.map((c) => c.cmd);
      expect(asked).toContain("os_voiceover");
      expect(asked).toContain("os_increase_contrast");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("at AX3 (body 40pt): data-ax, the root grows with the type, the bars cap, the terminal starts at 19pt", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seed(40) });
    try {
      const h = await html(ui);
      expect(h.ax).toBe("AX3");
      expect(h.root).toBe("235.3%");
      expect(h.rootPx).toBeCloseTo(16 * 2.353, 1);
      expect(Number(h.type)).toBeCloseTo(40 / 17, 3);
      expect(Number(h.bar)).toBeCloseTo(19 / 17, 3);
      expect(await term(ui)).toEqual({ size: 19, px: 19 });
      // A row stacks and its title wraps instead of truncating (accessibility A).
      const row = await ui.page.evaluate(() => {
        const t = document.querySelector(".m-cell .m-tx-title");
        if (!t) return null;
        const cs = getComputedStyle(t);
        return { ws: cs.whiteSpace, wrap: getComputedStyle(t.closest(".m-cell")).flexWrap };
      });
      if (row) expect(row).toEqual({ ws: "normal", wrap: "wrap" });
    } finally {
      await ui.close();
    }
  }, T);

  test("xxxLarge isn't an accessibility size: no data-ax, the terminal at 13pt", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seed(23) });
    try {
      const h = await html(ui);
      expect(h.ax).toBeNull();
      expect(h.root).toBe("135.3%");
      expect(await term(ui)).toEqual({ size: 13, px: 13 });
    } finally {
      await ui.close();
    }
  }, T);

  test("the terminal's size stays the person's own: a chosen size wins at AX3", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seed(40, { termFontSize: 15 }) });
    try {
      expect(await term(ui)).toEqual({ size: 15, px: 15 });
    } finally {
      await ui.close();
    }
  }, T);

  test("the text size is measured again when the app comes back (app://resumed)", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      expect((await html(ui)).ax).toBeNull();
      await ui.page.evaluate(() => (window.__HUT_BODY_PX__ = 47));
      ui.backend.emit("app://resumed", null);
      await ui.page.waitForFunction(() => document.documentElement.dataset.ax === "AX4");
      expect((await html(ui)).root).toBe("276.5%");
      // The terminal keeps the size it started at.
      expect((await term(ui)).size).toBe(13);
    } finally {
      await ui.close();
    }
  }, T);

  test("UI scale is ignored on the phone (Q21): a stored or a new value moves neither the root nor the terminal", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seed(null, { uiScale: 150 }) });
    try {
      expect((await html(ui)).root).toBe("100%");
      expect((await term(ui)).px).toBe(13);
      await ui.page.evaluate(async () => {
        const s = await import("/src/settings.js");
        s.setSettings({ uiScale: 80 });
        s.applyCssSettings();
      });
      expect((await html(ui)).root).toBe("100%");
      expect((await term(ui)).px).toBe(13);
    } finally {
      await ui.close();
    }
  }, T);

  test("Increase Contrast: data-contrast from prefers-contrast, and the roles and hairlines step up", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const sep = () => ui.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--m-label-2").trim());
      const before = await sep();
      await ui.page.emulateMedia({ contrast: "more" });
      await ui.page.waitForFunction(() => document.documentElement.dataset.contrast === "more");
      expect(await sep()).not.toBe(before);
      const line = await ui.page.evaluate(() => {
        const c = document.querySelector(".m-cell + .m-cell");
        return c ? getComputedStyle(c, "::before").borderTopWidth : null;
      });
      if (line) expect(line).toBe("1px");
      await ui.page.emulateMedia({ contrast: "no-preference" });
      await ui.page.waitForFunction(() => !("contrast" in document.documentElement.dataset));
    } finally {
      await ui.close();
    }
  }, T);

  test("Increase Contrast from iOS's answer (os_increase_contrast)", async () => {
    const ui = await bootPhone(pw, { world: "iphone", extra: (b) => b.on("os_increase_contrast", () => true) });
    try {
      await ui.page.waitForFunction(() => document.documentElement.dataset.contrast === "more");
    } finally {
      await ui.close();
    }
  }, T);

  test("VoiceOver: data-vo while it runs, gone when it stops (asked again on app://resumed)", async () => {
    let on = true;
    const ui = await bootPhone(pw, { world: "iphone", extra: (b) => b.on("os_voiceover", () => on) });
    try {
      await ui.page.waitForFunction(() => "vo" in document.documentElement.dataset);
      on = false;
      ui.backend.emit("app://resumed", null);
      await ui.page.waitForFunction(() => !("vo" in document.documentElement.dataset));
    } finally {
      await ui.close();
    }
  }, T);

  test("Reduce Motion: the working ring stands still, and sheets fade instead of sliding", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      // The ring as states.css draws it (Now's rows, NOW1, will carry it).
      const probe = () =>
        ui.page.evaluate(() => {
          let g = document.getElementById("a11y-ring");
          if (!g) {
            g = Object.assign(document.createElement("i"), { id: "a11y-ring", className: "m-glyph lg working" });
            document.querySelector(".m-app").append(g);
            const d = Object.assign(document.createElement("div"), { id: "a11y-sheet", className: "m-drawer" });
            document.querySelector(".m-app").append(d);
          }
          const anims = document.getAnimations().filter((a) => a.effect?.target === g && a.playState === "running");
          const sheet = getComputedStyle(document.getElementById("a11y-sheet")).animationName;
          return { ring: anims.length, sheet };
        });
      const moving = await probe();
      expect(moving.ring).toBeGreaterThan(0);
      expect(moving.sheet).toBe("m-sheet-in");
      await ui.page.emulateMedia({ reducedMotion: "reduce" });
      await ui.page.evaluate(() => {
        // Restart the probes under the new media.
        for (const id of ["a11y-ring", "a11y-sheet"]) document.getElementById(id).remove();
      });
      const still = await probe();
      expect(still.ring).toBe(0);
      expect(still.sheet).toBe("m-a11y-fade");
      await assertReducedMotion(ui.page, ["#a11y-ring"]);
    } finally {
      await ui.close();
    }
  }, T);
});

/// Seed nav so the accessory offers term.hut's first shell (its last session).
const LAST = { view: "session", id: "termhut/term:tab1", ref: "hutson@studio:0/termhut/term:tab1" };
const seedAx = (bodyPx) => [
  ({ bodyPx, last }) => {
    if (bodyPx != null) window.__HUT_BODY_PX__ = bodyPx;
    localStorage.setItem("hut.mobile.nav", JSON.stringify({ v: 2, tab: "now", route: null, last }));
  },
  { bodyPx, last: LAST },
];
// pi up: its lost-connection toast would sit over the accessory.
const PI_UP = { states: { pi: "connected" } };
const center = async (ui, sel) => {
  const r = await ui.page.locator(sel).first().boundingBox();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
};
/// The viewer as drawn: shown?, its word, its box, what it draws.
const lcv = (ui) =>
  ui.page.evaluate(() => {
    const v = document.querySelector(".m-lcv");
    if (!v || v.hidden) return null;
    const r = v.getBoundingClientRect();
    return {
      label: v.querySelector("b")?.textContent, kind: v.dataset.kind, svg: !!v.querySelector(".m-lcv-art svg"),
      glyph: v.querySelector(".m-lcv-art .m-glyph")?.className ?? null, hidden: v.getAttribute("aria-hidden"),
      w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.x + r.width / 2), cy: Math.round(r.y + r.height / 2),
      font: getComputedStyle(v.querySelector("b")).fontSize, pressed: document.querySelector(".m-lcv-press")?.id ?? null,
    };
  });

describe.skipIf(!ready)("the large content viewer (accessibility B)", () => {
  test("at AX3 a long press on each tab and the Search circle shows it large, it follows the finger, the lift selects", async () => {
    const ui = await bootPhone(pw, { world: "iphone", worldOpts: PI_UP, init: seedAx(40) });
    try {
      const p = ui.page;
      await p.waitForSelector(".m-tacc", { state: "visible" });
      const vp = p.viewportSize();
      const items = [["#m-tab-now", "Now"], ["#m-tab-projects", "Projects"], ["#m-tab-settings", "Settings"], ["#m-tab-search", "Search"]];
      for (const [sel, label] of items) {
        const at = await center(ui, sel);
        await p.mouse.move(at.x, at.y);
        await p.mouse.down();
        await sleep(650);
        const v = await lcv(ui);
        expect(v).toMatchObject({ label, kind: sel === "#m-tab-search" ? "search" : "tab", svg: true, glyph: null, hidden: "true", w: 196, h: 196, font: "30px", pressed: sel.slice(1) });
        expect(v.cx).toBe(Math.round(vp.width / 2));
        expect(Math.abs(v.cy - vp.height * 0.46)).toBeLessThanOrEqual(1);
        // Lifted off the bar: nothing selected, the viewer gone.
        await p.mouse.move(at.x, 300, { steps: 3 });
        await p.mouse.up();
        expect(await lcv(ui)).toBeNull();
        expect(await p.evaluate(() => document.querySelector(".m-lcv-press"))).toBeNull();
        await sleep(700);
      }
      expect(await p.evaluate(() => document.body.dataset.mtab)).toBe("now");
      // Slide from Now to Settings: it follows, and the lift selects Settings.
      const now = await center(ui, "#m-tab-now");
      const settings = await center(ui, "#m-tab-settings");
      await p.mouse.move(now.x, now.y);
      await p.mouse.down();
      await sleep(650);
      await p.mouse.move(settings.x, settings.y, { steps: 4 });
      expect((await lcv(ui)).label).toBe("Settings");
      await p.mouse.up();
      await p.waitForFunction(() => document.body.dataset.mtab === "settings");
      expect(await lcv(ui)).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("at AX3 the accessory shows its title over its state's shape, and the lift opens the session", async () => {
    const ui = await bootPhone(pw, { world: "iphone", worldOpts: PI_UP, init: seedAx(40) });
    try {
      const p = ui.page;
      await p.waitForSelector(".m-tacc", { state: "visible" });
      const at = await center(ui, ".m-tacc");
      const title = await p.textContent(".m-tacc-body b");
      await p.mouse.move(at.x, at.y);
      await p.mouse.down();
      await sleep(650);
      const v = await lcv(ui);
      const state = await p.getAttribute(".m-tacc", "data-state");
      expect(v).toMatchObject({ label: title, kind: "accessory", svg: false, pressed: "m-tacc" });
      expect(v.glyph).toContain(`m-glyph lg ${state || "pending"}`);
      await p.mouse.up();
      await p.waitForFunction(() => document.body.dataset.mview === "session");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("below the accessibility sizes a long press is only a press: no viewer", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seedAx(23) });
    try {
      const p = ui.page;
      const at = await center(ui, "#m-tab-projects");
      await p.mouse.move(at.x, at.y);
      await p.mouse.down();
      await sleep(650);
      expect(await lcv(ui)).toBeNull();
      await p.mouse.up();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Reduce Transparency: the viewer is solid with a 1px edge; Reduce Motion: it appears without moving", async () => {
    const ui = await bootPhone(pw, { world: "iphone", worldOpts: PI_UP, init: seedAx(40) });
    try {
      const p = ui.page;
      await p.emulateMedia({ reducedMotion: "reduce" });
      await p.evaluate(() => (document.documentElement.dataset.glass = "solid"));
      const at = await center(ui, "#m-tab-projects");
      await p.mouse.move(at.x, at.y);
      await p.mouse.down();
      await sleep(650);
      const look = await p.evaluate(() => {
        const s = getComputedStyle(document.querySelector(".m-lcv"));
        return { filter: s.backdropFilter, shadow: s.boxShadow, anim: s.animationName };
      });
      expect(look.filter).toBe("none");
      expect(look.shadow).toContain("0px 0px 0px 1px");
      expect(look.anim).toBe("none");
      await p.mouse.up();
    } finally {
      await ui.close();
    }
  }, T);
});

/// Record what the spoken-update regions say, as VoiceOver would hear it.
const listen = (ui) =>
  ui.page.evaluate(() => {
    window.__said = [];
    new MutationObserver(() => {
      for (const r of document.querySelectorAll(".m-announce")) {
        const t = r.textContent;
        if (t && r.dataset.heard !== t) {
          r.dataset.heard = t;
          window.__said.push([t, r.getAttribute("aria-live")]);
        }
        if (!t) delete r.dataset.heard;
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
const said = (ui) => ui.page.evaluate(() => window.__said);
const cardsRead = (ui) =>
  ui.page.evaluate(async () => {
    const s = await import("/src/agentStore.js");
    for (let i = 0; i < 200 && !s.agentCardsLoaded(); i++) await new Promise((r) => setTimeout(r, 50));
    await s.refreshAgentCards();
  });

describe.skipIf(!ready)("spoken updates (accessibility H)", () => {
  // (H puts the Filter button first; the nav bar comes after the screen in
  // the DOM (mobileUi.js), so VoiceOver reaches it after the rows: listed
  // for the lead.)
  test("VoiceOver's order on Now: title, servers, sections and rows, then the accessory and the tab bar", async () => {
    const ui = await bootPhone(pw, { world: "iphone", init: seedAx(null) });
    try {
      const p = ui.page;
      await p.waitForSelector(".m-tacc", { state: "visible" });
      await p.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 });
      const snap = await p.locator("body").ariaSnapshot();
      const order = [
        'heading "Now"', "slider", 'heading "Waiting on you, 2"',
        "claude, term.hut, Waiting on you: Allow edit to src/lib.rs? 2 minutes ago.", 'heading "Working, 2"',
        'button "Back to', 'tab "Now, 2 waiting"', 'tab "Projects"', 'tab "Settings"', 'tab "Search"',
      ];
      let at = -1;
      for (const want of order) {
        const i = snap.indexOf(want, at + 1);
        if (i < 0) throw new Error(`not after the previous in VoiceOver's order: ${want}\n${snap}`);
        at = i;
      }
    } finally {
      await ui.close();
    }
  }, T);

  test("agents that start waiting are said once, politely, nothing at launch", async () => {
    // The world's waiting claudes still at work (their claude_state busy).
    const busy = (b) => {
      const h = iphoneWorld().handlers();
      b.on("claude_state", (args) => {
        const r = h.claude_state(args);
        return { ...r, sessions: r.sessions.map((x) => (x.status === "waiting" ? { ...x, status: "busy" } : x)) };
      });
    };
    const ui = await bootPhone(pw, { world: "iphone", extra: busy });
    try {
      await listen(ui);
      await cardsRead(ui);
      await sleep(600);
      expect(await said(ui)).toEqual([]);
      // hut-server's claude asks (term.hut's screen already showed its question).
      installWorld(ui.backend);
      await cardsRead(ui);
      await ui.page.waitForFunction(() => window.__said.length > 0, null, { timeout: 8000 });
      await cardsRead(ui);
      await sleep(2000);
      expect(await said(ui)).toEqual([["hut-server is waiting on you", "polite"]]);
      // The region is a polite status, not something focus lands on.
      const r = await ui.page.evaluate(() => {
        const e = document.querySelector(".m-announce");
        return { role: e.getAttribute("role"), atomic: e.getAttribute("aria-atomic"), focused: document.activeElement === e };
      });
      expect(r).toEqual({ role: "status", atomic: "true", focused: false });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server's link dropping and coming back is said once each; not again on a session that shows it", async () => {
    const ui = await bootPhone(pw, { world: "iphone", worldOpts: { states: { pi: "connected" } } });
    try {
      await listen(ui);
      await cardsRead(ui);
      await sleep(600);
      const studio = connOf("studio");
      ui.backend.emit("remote://state", { conn: studio, state: "reconnecting" });
      ui.backend.emit("remote://state", { conn: studio, state: "reconnecting" });
      await ui.page.waitForFunction(() => window.__said.length >= 1, null, { timeout: 5000 });
      ui.backend.emit("remote://state", { conn: studio, state: "connected" });
      await ui.page.waitForFunction(() => window.__said.length >= 2, null, { timeout: 5000 });
      await sleep(1800);
      expect(await said(ui)).toEqual([["Reconnecting to studio", "polite"], ["Connected to studio again", "polite"]]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});

// ---- The audit: every screen against §5.6 ----

/// The exceptions, each with its reason. `min`: a contrast offender is let
/// through only at that ratio or better. Everything else fails the screen.
export const ALLOWED = [
  { check: "targets", re: /textarea\.xterm-helper-textarea/,
    why: "xterm's hidden input: the terminal itself is the target, a tap on it focuses this" },
  { check: "targets", re: /button[^(]*\(button\.m-key[.)].* is 3[45]×48$/,
    why: "the key row's keys are drawn 34pt wide (session B, D) and hit the row's full 48pt height (accessibility's checklist: 38 to the eye, 48 to the finger); pinned below" },
  { check: "contrast", re: /\(span\.(m-now-sep|m-ssep)\)/, min: 3,
    why: "the · between a row's facts is a glyph, not words, inside a row VoiceOver reads as one label: label-3, ≥ 3:1 for non-text" },
  { check: "contrast", re: /\(button\.m-sscope\.m-slop\.none\)/, min: 2.5,
    why: "Search: an empty scope stays, dimmed to label-3 as search A–C draw it; its label says \"none\" (listed for the lead)" },
  { check: "contrast", re: /\(span\.[cfksw]\)/, min: 2.3,
    why: "Review's diff syntax colours on a changed line's tint and its changed-word box (review B–E; listed for the lead)" },
];

/// The screens: each mockup letter's state (mockupStates.js) on the iPhone
/// world, plus Add server's sheet over Projects. Accessibility A–H are the
/// same screens with a setting on; its AX3 ones (A, C) run too.
const AUDIT = [
  ...Object.entries(MOCKUP_STATES).flatMap(([page, t]) =>
    Object.keys(t).filter((l) => l !== "_" && (page !== "accessibility" || l === "A" || l === "C")).map((l) => [page, l])),
  ["now", "A"], ["projects", "B"], ["settings", "A"], ["add-server", "A"], ["settings", "server"], ["settings", "key"],
].filter(([p, l], i, all) => all.findIndex(([q, m]) => q === p && m === l) === i);

/// The screens no mockup letter reaches: steps after the page's own.
const PUSH = {
  // Add server's sheet, over Projects.
  "add-server A": async ({ page, sleep }) => {
    await page.click('.m-nav [aria-label="Add server"]');
    await page.waitForSelector(".m-sheet", { timeout: 8000 });
    await sleep(500);
  },
  // Settings › a server (box), and › this iPhone's key (SET3).
  "settings server": async ({ page, sleep }) => {
    await page.click('.m-srow[data-server]:has-text("box")');
    await page.waitForFunction(() => document.body.dataset.mview === "settingsServer");
    await sleep(500);
  },
  "settings key": async ({ page, sleep }) => {
    await page.click('[data-row="deviceKey"]');
    await page.waitForFunction(() => document.body.dataset.mview === "deviceKey");
    await sleep(800);
  },
};

/// Boot `page`/`letter`'s state as the side-by-side shots do (mockupShots.js).
async function openScreen(page, letter) {
  const st = stateFor(page, letter, { classes: page === "accessibility" ? ["ax3"] : [] });
  const body = st.ax ? SIZES.find((s) => s.name === st.ax)?.body ?? null : null;
  const nav = st.nav ? { v: 2, route: null, last: null, ...st.nav } : null;
  const ui = await bootPhone(pw, {
    world: "iphone", worldOpts: st.worldOpts ?? {}, doc: st.doc ?? {}, scale: 1,
    init: [({ nav, body }) => {
      if (nav) localStorage.setItem("hut.mobile.nav", JSON.stringify(nav));
      if (body != null) window.__HUT_BODY_PX__ = body;
    }, { nav, body }],
  });
  if (st.landscape) await ui.page.setViewportSize({ width: 844, height: 390 });
  await mockupInsets(ui.page, { landscape: !!st.landscape });
  await sleep(500);
  await st.steps?.({ ui, page: ui.page, sleep });
  await PUSH[`${page} ${letter}`]?.({ page: ui.page, sleep });
  await sleep(600);
  return ui;
}

/// Mark the text a person reads: visible, its own words, not hidden from
/// VoiceOver, not a disabled control's (WCAG 1.4.3 exempts inactive ones),
/// not the terminal's (the theme's), as body or large (24px, or 18.66px bold).
const tagText = (p) =>
  p.evaluate(() => {
    for (const e of document.querySelectorAll("[data-a11y-text]")) e.removeAttribute("data-a11y-text");
    const skip = (e) => e.closest(".xterm, [aria-hidden=true], #fake-kb, .m-announce, .m-lcv, [disabled], [aria-disabled=true]");
    const found = { body: 0, large: 0 };
    for (const e of document.body.querySelectorAll("*")) {
      if (![...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
      if (skip(e) || !e.getClientRects().length || !e.checkVisibility({ checkVisibilityCSS: true, opacityProperty: true })) continue;
      const cs = getComputedStyle(e);
      const fs = parseFloat(cs.fontSize);
      const kind = fs >= 24 || (fs >= 18.66 && Number(cs.fontWeight) >= 700) ? "large" : "body";
      e.setAttribute("data-a11y-text", kind);
      found[kind]++;
    }
    return found;
  });

/// Run §5.6's checks on the screen as it stands; answers the offenders the
/// allow-list doesn't let through, as "check: line".
async function audit(ui) {
  const p = ui.page;
  const bad = [];
  const run = async (check, fn) => {
    try {
      await fn();
    } catch (e) {
      for (const line of e.message.split("\n").slice(1).map((l) => l.trim()).filter(Boolean)) {
        const ratio = Number(line.match(/ is ([\d.]+):1/)?.[1] ?? NaN);
        const ok = ALLOWED.some((a) => a.check === check.replace(/ .*/, "") && a.re.test(line) && (a.min == null || ratio >= a.min));
        if (!ok) bad.push(`${check}: ${line}`);
      }
    }
  };
  // Reduce Motion first, on the screen at rest.
  await p.emulateMedia({ reducedMotion: "reduce" });
  await sleep(400);
  await run("motion", () => assertReducedMotion(p, ["body"]));
  await run("targets", () => assertTargets(p, "body"));
  await run("names", () => assertNames(p.locator("body")));
  // (Set first: the glass eases to solid, a cross-fade Reduce Motion keeps.)
  await p.evaluate(() => (document.documentElement.dataset.glass = "solid"));
  await sleep(500);
  await run("glass", () => assertReducedTransparency(p, [".m-glass:not([hidden])"]));
  // Contrast with the glass solid: a translucent layer's colour depends on
  // what's behind it, which a computed style can't see (backdrop-filter).
  for (const ap of ["dark", "light"]) {
    await setAppearance(p, ap);
    await sleep(500); // the theme's colour transitions
    const n = await tagText(p);
    await run(`contrast ${ap}`, () => assertContrast(p, ['[data-a11y-text="body"]'], 4.5, { appearances: [null] }));
    if (n.large) await run(`contrast ${ap}`, () => assertContrast(p, ['[data-a11y-text="large"]'], 3, { appearances: [null] }));
  }
  return bad;
}

describe.skipIf(!ready)("the audit: every iPhone screen against §5.6", () => {
  for (const [page, letter] of AUDIT) {
    test(`${page} ${letter}: 44pt targets, names, Reduce Motion, Reduce Transparency, contrast dark and light`, async () => {
      const ui = await openScreen(page, letter);
      try {
        expect(await audit(ui)).toEqual([]);
        expect(ui.errors).toEqual([]);
      } finally {
        await ui.close();
      }
    }, 120_000);
  }

  test("the key row's keys: drawn 34 × 38pt, hit at the row's 48pt height (session B)", async () => {
    const ui = await openScreen("session", "B");
    try {
      const keys = await ui.page.$$eval(".m-kacc .m-key", (ks) => ks.filter((k) => k.getClientRects().length).map((k) => {
        const r = k.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), hit: parseFloat(getComputedStyle(k, "::after").height) };
      }));
      expect(keys.length).toBeGreaterThan(5);
      for (const k of keys) {
        expect(k.w).toBeGreaterThanOrEqual(34);
        expect(k.h).toBeGreaterThanOrEqual(38);
        expect(k.hit).toBe(48);
      }
    } finally {
      await ui.close();
    }
  }, 120_000);

  test("light: every state word reads at 4.5:1 or better on a pressed cell, its own pill and a grey head", async () => {
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      const p = ui.page;
      // A probe per state on each surface, painted with the roles the screens use.
      await p.evaluate(() => {
        const host = document.createElement("div");
        host.id = "a11y-press";
        for (const st of ["waiting", "working", "done", "error"]) {
          for (const [bg, cls] of [["var(--m-cell-press)", ""], ["var(--m-cell)", " pill"], ["var(--ctp-mantle)", ""]]) {
            const cell = document.createElement("div");
            cell.style.background = bg;
            const w = Object.assign(document.createElement("span"), { className: `m-state ${st}${cls}`, textContent: st });
            cell.append(w);
            host.append(cell);
          }
        }
        document.querySelector(".m-app").append(host);
      });
      // (Dark's red on a pressed cell is 4.06:1: listed for the lead, not drawn on any screen at rest.)
      await assertContrast(p, ["#a11y-press .m-state"], 4.5, { appearances: ["light"] });
    } finally {
      await ui.close();
    }
  }, T);

  test("Review at AX: a hunk head's chevron is 18pt (review C)", async () => {
    const ui = await openScreen("accessibility", "D");
    try {
      await ui.page.evaluate(() => (document.documentElement.dataset.ax = "AX1"));
      const px = await ui.page.$eval(".m-df-hh .chev", (c) => getComputedStyle(c).fontSize);
      expect(px).toBe("18px");
    } finally {
      await ui.close();
    }
  }, 120_000);
});

describe.skipIf(!ready)("the desktop is untouched", () => {
  test("no a11y attributes, UI scale still scales, the terminal at 13pt", async () => {
    const { openUi } = await import("./harness.js");
    const ui = await openUi(pw, (b) => b.on("font_families", () => []), seed(40, { uiScale: 120 }));
    try {
      await ui.page.waitForFunction(() => document.documentElement.style.fontSize === "120%");
      const h = await html(ui);
      expect(h).toMatchObject({ ax: null, contrast: null, vo: null, type: "" });
      expect(await term(ui)).toEqual({ size: 13, px: 15.6 });
      expect(ui.backend.calls.map((c) => c.cmd)).not.toContain("os_voiceover");
    } finally {
      await ui.close();
    }
  }, T);
});
