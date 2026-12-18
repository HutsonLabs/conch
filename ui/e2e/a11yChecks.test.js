// The shared accessibility checks (a11yChecks.js), pinned on tiny fixture
// pages: each helper passes on a page that does it right and fails, naming
// the element, on one that doesn't. The last block boots the phone once to
// see the light source (Q30) and the dark Default painted into the app.
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import {
  assertTargets, assertNames, assertReducedMotion, assertReducedTransparency, assertContrast,
  withIncreaseContrast, kitLightPalette, kitLightOwn, setAppearance, effectiveColors,
} from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 30_000;
let browser, page;

/// The error a check throws (null when it passes).
async function failure(p) {
  try {
    await p;
    return null;
  } catch (e) {
    return String(e?.message ?? e);
  }
}

describe.skipIf(!ready)("a11yChecks on fixture pages", () => {
  beforeAll(async () => {
    browser = await pw.chromium.launch({ executablePath: browserPath(), headless: true });
    page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  });
  afterAll(() => browser?.close());

  const set = (html) => page.setContent(`<!doctype html><html><body style="margin:0">${html}</body></html>`);
  // F3's slop, as ui/mobile/states.css draws it.
  const SLOP = `<style>.m-slop{position:relative}.m-slop::after{content:"";position:absolute;left:50%;top:50%;
    width:max(100%,44px);height:max(100%,44px);transform:translate(-50%,-50%)}</style>`;

  describe("assertTargets", () => {
    test("passes: a 44pt button, a 30pt chip with the 44pt slop, a hidden button, a 44pt link", async () => {
      await set(`${SLOP}<main>
        <button style="width:44px;height:44px">Go</button>
        <button class="m-slop" style="width:30px;height:30px;padding:0">pi</button>
        <button style="display:none;width:10px;height:10px">hidden</button>
        <a href="#" style="display:inline-block;width:60px;height:44px">Home</a></main>`);
      expect(await failure(assertTargets(page, "main"))).toBeNull();
    }, T);

    test("fails, naming the element and its size: a 30×20 button with no slop", async () => {
      await set(`${SLOP}<main><button style="width:44px;height:44px">Fine</button>
        <button aria-label="Filter by server" class="filter" style="width:30px;height:20px;padding:0"></button></main>`);
      const err = await failure(assertTargets(page, "main"));
      expect(err).toContain('"Filter by server"');
      expect(err).toContain("30×20");
      expect(err).toContain("44");
      expect(err).not.toContain("Fine");
    }, T);

    test("a role=tab, a role=slider and a tabindex element count; min is a parameter", async () => {
      await set(`<main><div role="tab" tabindex="0" style="width:40px;height:40px">Now</div>
        <div role="slider" aria-label="Size" tabindex="0" style="width:200px;height:40px"></div></main>`);
      expect(await failure(assertTargets(page, "main", 40))).toBeNull();
      const err = await failure(assertTargets(page, "main"));
      expect(err).toContain('tab "Now"');
      expect(err).toContain('slider "Size"');
    }, T);

    test("a scope that matches nothing fails rather than passing empty", async () => {
      await set(`<main></main>`);
      expect(await failure(assertTargets(page, ".nowhere"))).toContain(".nowhere");
    }, T);

    test("takes a locator as the scope", async () => {
      await set(`<main><button style="width:20px;height:20px">x</button></main><nav><button style="width:50px;height:50px">ok</button></nav>`);
      expect(await failure(assertTargets(page, page.locator("nav")))).toBeNull();
      expect(await failure(assertTargets(page, page.locator("main")))).toContain('"x"');
    }, T);
  });

  describe("assertNames", () => {
    test("passes when every button, link, tab and slider has a name", async () => {
      await set(`<main><button>Go</button><a href="#">Home</a><button aria-label="Back"><svg width="10" height="10"></svg></button>
        <div role="tablist"><div role="tab" aria-selected="true">Now</div></div>
        <div role="slider" aria-label="Size" aria-valuenow="3" aria-valuetext="Large"></div></main>`);
      expect(await failure(assertNames(page.locator("main")))).toBeNull();
    }, T);

    test("fails on an icon-only button, a link with no text, an unnamed slider", async () => {
      await set(`<main><button>Fine</button><button class="ic"><svg width="10" height="10"></svg></button>
        <a href="#x"><img alt=""></a><div role="slider" aria-valuenow="2"></div></main>`);
      const err = await failure(assertNames(page.locator("main")));
      expect(err).toContain("button");
      expect(err).toContain("link");
      expect(err).toContain("slider");
      expect(err).not.toContain("Fine");
    }, T);
  });

  describe("assertReducedMotion", () => {
    const CSS = `<style>@keyframes spin{to{transform:rotate(1turn)}}
      .ring,.bad,.ring::before{animation:spin 1s linear infinite}.ring::before{content:"";display:block;width:4px;height:4px}
      @media (prefers-reduced-motion: reduce){.ring,.ring::before{animation:none}}</style>`;

    test("passes when Reduce Motion stops the animation (its pseudo-elements too)", async () => {
      await set(`${CSS}<div class="ring" style="width:20px;height:20px"></div>`);
      expect(await failure(assertReducedMotion(page, [".ring"]))).toBeNull();
      expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    }, T);

    test("fails, naming the element and the animation, when it keeps running", async () => {
      await set(`${CSS}<div class="ring" style="width:20px;height:20px"></div><div class="bad" aria-label="Working" style="width:20px;height:20px"></div>`);
      const err = await failure(assertReducedMotion(page, [".ring", ".bad"]));
      expect(err).toContain("spin");
      expect(err).toContain(".bad");
      expect(err).not.toContain(".ring");
    }, T);

    test("a selector that matches nothing fails", async () => {
      await set(CSS);
      expect(await failure(assertReducedMotion(page, [".ring"]))).toContain(".ring");
    }, T);
  });

  describe("assertReducedTransparency", () => {
    const CSS = `<style>.g{backdrop-filter:blur(18px);width:40px;height:40px}
      html[data-glass="solid"] .g{backdrop-filter:none;box-shadow:inset 0 0 0 1px #555, 0 4px 14px #0004}
      html[data-glass="solid"] .g.bordered{box-shadow:none;border:1px solid #555}
      html[data-glass="solid"] .g.edgeless{box-shadow:none}</style>`;

    test("passes: solid glass with an inset 1px edge, or a 1px border", async () => {
      await set(`${CSS}<div class="g one"></div><div class="g bordered"></div>`);
      expect(await failure(assertReducedTransparency(page, [".one", ".bordered"]))).toBeNull();
      expect(await page.evaluate(() => document.documentElement.dataset.glass)).toBe("solid");
    }, T);

    test("fails when the blur stays", async () => {
      await set(`${CSS}<style>html[data-glass="solid"] .g.keeps{backdrop-filter:blur(4px)}</style><div class="g keeps" aria-label="Tab bar"></div>`);
      const err = await failure(assertReducedTransparency(page, [".keeps"]));
      expect(err).toContain('"Tab bar"');
      expect(err).toContain("backdrop-filter");
    }, T);

    test("fails when the solid glass has no 1px edge", async () => {
      await set(`${CSS}<div class="g edgeless"></div>`);
      expect(await failure(assertReducedTransparency(page, [".edgeless"]))).toContain("1px");
    }, T);
  });

  describe("assertContrast", () => {
    test("passes: white on black, and text on a transparent box over a dark parent", async () => {
      await set(`<div style="background:#111"><span id="a" style="color:#fff">ok</span>
        <span id="b" style="color:#c0c0c0;background:transparent">also</span></div>`);
      expect(await failure(assertContrast(page, ["#a", "#b"], 4.5, { appearances: [null] }))).toBeNull();
    }, T);

    test("fails, naming the element, its colours and the ratio", async () => {
      await set(`<div style="background:#666"><span id="dim" style="color:#777">Waiting</span></div>`);
      const err = await failure(assertContrast(page, ["#dim"], 4.5, { appearances: [null] }));
      expect(err).toContain('"Waiting"');
      expect(err).toMatch(/1\.\d+:1/);
      expect(err).toContain("4.5");
    }, T);

    test("translucent text and backgrounds are composited before measuring (color-mix too)", async () => {
      await set(`<div style="background:#000"><div style="background:rgba(255,255,255,.5)">
        <span id="t" style="color:color-mix(in srgb, #000 50%, transparent)">x</span></div></div>`);
      const [c] = await effectiveColors(page, ["#t"]);
      // white at 50% over black → ~#808080; black text at 50% over that → ~#404040.
      expect(c.bg[0]).toBeGreaterThan(120);
      expect(c.bg[0]).toBeLessThan(136);
      expect(c.fg[0]).toBeGreaterThan(56);
      expect(c.fg[0]).toBeLessThan(72);
    }, T);

    test("3:1 for large text or glyphs is a parameter", async () => {
      await set(`<div style="background:#fff"><span id="g" style="color:#888">●</span></div>`);
      expect(await failure(assertContrast(page, ["#g"], 3, { appearances: [null] }))).toBeNull();
      expect(await failure(assertContrast(page, ["#g"], 4.5, { appearances: [null] }))).not.toBeNull();
    }, T);
  });

  describe("withIncreaseContrast", () => {
    test("sets html[data-contrast=more] and prefers-contrast: more; with a body, restores after", async () => {
      await set(`<p>hi</p>`);
      const seen = await withIncreaseContrast(page, () =>
        page.evaluate(() => [document.documentElement.dataset.contrast, matchMedia("(prefers-contrast: more)").matches]));
      expect(seen).toEqual(["more", true]);
      expect(await page.evaluate(() => [document.documentElement.dataset.contrast ?? null, matchMedia("(prefers-contrast: more)").matches]))
        .toEqual([null, false]);
    }, T);

    test("without a body it stays on and returns the undo", async () => {
      await set(`<p>hi</p>`);
      const undo = await withIncreaseContrast(page);
      expect(await page.evaluate(() => document.documentElement.dataset.contrast)).toBe("more");
      await undo();
      expect(await page.evaluate(() => document.documentElement.dataset.contrast ?? null)).toBeNull();
    }, T);
  });
});

describe("the light source (Q30)", () => {
  test("kitLightPalette is kit.css .light's --ctp-* as [h, s, l]", () => {
    const p = kitLightPalette();
    expect(p.peach).toEqual([20, 62, 46]);
    expect(p.green).toEqual([120, 39, 36]);
    expect(Object.keys(p).length).toBeGreaterThanOrEqual(26);
  });

  test("kitLightOwn is kit.css .light's own accent and magenta, which no palette slot carries", () => {
    expect(kitLightOwn()).toEqual({ "--accent": "hsl(265, 40%, 52%)", "--magenta": "#a64d94" });
  });
});

describe.skipIf(!ready)("in the app", () => {
  test("setAppearance paints the light source and Default dark into the phone", async () => {
    const { bootPhone } = await import("./mobileFixture.js");
    const ui = await bootPhone(pw, { world: "iphone" });
    try {
      await setAppearance(ui.page, "light");
      const light = await ui.page.evaluate(() => [document.documentElement.dataset.appearance,
        getComputedStyle(document.documentElement).getPropertyValue("--ctp-peach").trim()]);
      expect(light[0]).toBe("light");
      expect(light[1].replace(/\s/g, "")).toBe("hsl(20,62%,46%)");
      // The light source's own accent, so a light check measures the real
      // one (no "undefined" left over from a palette with no accent slot).
      const accent = () => ui.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
      expect((await accent()).replace(/\s/g, "")).toBe("hsl(265,40%,52%)");
      await setAppearance(ui.page, "dark");
      expect(await ui.page.evaluate(() => document.documentElement.dataset.appearance)).toBe("dark");
      expect(await accent()).not.toMatch(/undefined|^$|265,\s*40%/);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, 60_000);
});
