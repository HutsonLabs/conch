// The iPhone follows iOS's accessibility settings (design/iphone/accessibility.html
// A, C, D, E, F; design/plans/iphone-redesign.md, A11Y1), on the fake backend
// with the iPhone world at `/app/?mobile=1`: Dynamic Type (html[data-ax], the
// root size, rows that stack), Increase Contrast (html[data-contrast]),
// VoiceOver (html[data-vo]), the terminal's start size (13pt, 19pt at AX,
// Q18), UI scale ignored on the phone (Q21), and Reduce Motion.
//
// Chromium has no Dynamic Type: `__HUT_BODY_PX__` stands in for the measured
// `-apple-system-body` size (settings.js measureBodyPx). The rules themselves
// are pinned in ui/test/mobileA11y.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { assertReducedMotion } from "./a11yChecks.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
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
