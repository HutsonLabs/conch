// Accessibility as e2e assertions (design/plans/iphone-redesign.md §5 step 6),
// shared by the iPhone screens' suites (ui/e2e/mobile<Screen>.test.js) and
// pinned by a11yChecks.test.js on tiny fixture pages:
//
//   assertTargets(page, scope, min = 44)      every interactive element ≥ 44×44
//                                             (its box, or its ::before/::after
//                                             hit slop: F3's .m-slop)
//   assertNames(locator, { roles })           no unnamed button/link/tab/slider…
//                                             in locator.ariaSnapshot()
//   assertReducedMotion(page, selectors)      Reduce Motion: nothing running
//   assertReducedTransparency(page, selectors) html[data-glass=solid]: no
//                                             backdrop-filter, a 1px edge
//   assertContrast(page, selectors, min = 4.5, { appearances })
//                                             computed text on its composited
//                                             background, themes.js `contrast`,
//                                             in dark and the light source (Q30)
//   withIncreaseContrast(page, fn?)           html[data-contrast=more] and
//                                             prefers-contrast: more
//   setAppearance(page, "light" | "dark")     the app in kit.css .light's light
//                                             source, or in Default (dark)
//
// Each check throws one Error listing every offender by role, name and
// selector ("button "Filter by server" (button.m-filter) is 30×20"), so a
// failing test says what to fix. The settings the checks turn on (Reduce
// Motion, solid glass) stay on afterwards; a test that goes on needs to undo
// them (`page.emulateMedia({ reducedMotion: null })`, `delete
// document.documentElement.dataset.glass`).
import { readFileSync } from "node:fs";
import { contrast } from "../src/themes.js";

const KIT = new URL("../../design/iphone/kit.css", import.meta.url);

/// What a person can tap or focus.
const INTERACTIVE = [
  "button", "a[href]", "input:not([type=hidden])", "select", "textarea", "summary",
  "[role=button]", "[role=link]", "[role=tab]", "[role=slider]", "[role=switch]", "[role=checkbox]",
  "[role=radio]", "[role=menuitem]", "[role=option]", "[tabindex]:not([tabindex='-1'])",
].join(",");

/// The roles assertNames wants named.
const NAMED_ROLES = ["button", "link", "tab", "slider", "switch", "checkbox", "radio", "menuitem"];

// In-page helpers, installed once per document as window.__hutA11y (Playwright
// serializes a function's source, so they're one function).
function pageLib() {
  const cs = (el, p) => getComputedStyle(el, p);
  const label = (el) => {
    const by = el.getAttribute("aria-labelledby");
    const txt = (s) => (s ?? "").replace(/\s+/g, " ").trim();
    let l = txt(el.getAttribute("aria-label"));
    if (!l && by) l = txt(by.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(" "));
    if (!l) l = txt(el.textContent) || txt(el.getAttribute("title")) || txt(el.getAttribute("alt")) || txt(el.value);
    return l.length > 40 ? `${l.slice(0, 39)}…` : l;
  };
  const roleOf = (el) => {
    const r = el.getAttribute("role");
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === "a") return "link";
    if (t === "input") return el.type === "range" ? "slider" : el.type === "checkbox" ? "checkbox" : "textbox";
    return t;
  };
  const sel = (el) => {
    const t = el.tagName.toLowerCase();
    if (el.id) return `${t}#${el.id}`;
    const cls = [...el.classList].slice(0, 3).map((c) => `.${c}`).join("");
    return `${t}${cls}`;
  };
  const name = (el) => {
    const l = label(el);
    return `${roleOf(el)}${l ? ` "${l}"` : ""} (${sel(el)})`;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    if (el.checkVisibility && !el.checkVisibility({ checkVisibilityCSS: true })) return false;
    return cs(el).pointerEvents !== "none";
  };
  // A pseudo-element's drawn box: width/height resolve to px when it's rendered.
  const pseudo = (el, p) => {
    const s = cs(el, p);
    if (!s.content || s.content === "none" || s.content === "normal" || s.display === "none") return null;
    if (s.pointerEvents === "none") return null;
    const w = parseFloat(s.width), h = parseFloat(s.height);
    return Number.isFinite(w) && Number.isFinite(h) ? { w, h } : null;
  };
  const targets = (roots, selector, min) => {
    const seen = new Set(), bad = [];
    for (const root of roots) {
      const els = [...(root.matches(selector) ? [root] : []), ...root.querySelectorAll(selector)];
      for (const el of els) {
        if (seen.has(el) || !visible(el)) continue;
        seen.add(el);
        const r = el.getBoundingClientRect();
        let w = r.width, h = r.height;
        for (const p of ["::before", "::after"]) {
          const b = pseudo(el, p);
          if (b) {
            w = Math.max(w, b.w);
            h = Math.max(h, b.h);
          }
        }
        // Half a point of rounding is a layout's, not a design's.
        if (w < min - 0.5 || h < min - 0.5) bad.push(`${name(el)} is ${Math.round(w)}×${Math.round(h)}`);
      }
    }
    return { count: seen.size, bad };
  };
  // Any CSS colour → [r, g, b, a] (0–255, a 0–1), through a canvas, so
  // color-mix(), oklab() and color(srgb …) read the same as rgb().
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const rgba = (c) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000";
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const over = ([r, g, b, a], [R, G, B]) => [r * a + R * (1 - a), g * a + G * (1 - a), b * a + B * (1 - a)];
  // The text colour and the background it sits on, composited up the tree
  // (background-color only: gradients and images are ignored) over white,
  // the canvas a page with no background has.
  const colors = (el) => {
    const layers = [];
    for (let n = el; n; n = n.parentElement) {
      const c = rgba(cs(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let bg = [255, 255, 255];
    for (const l of layers.reverse()) bg = over(l, bg);
    const fg = over(rgba(cs(el).color), bg).map(Math.round);
    bg = bg.map(Math.round);
    return { el: name(el), fg, bg };
  };
  const running = (el) =>
    el.getAnimations({ subtree: true })
      .filter((a) => a.playState === "running")
      .map((a) => {
        const what = a.animationName ?? (a.transitionProperty ? `transition ${a.transitionProperty}` : "animation");
        const where = a.effect?.pseudoElement ? ` on ${a.effect.pseudoElement}` : "";
        return `${what}${where}`;
      });
  const shadows = (s) => s.split(/,(?![^(]*\))/).map((x) => x.trim());
  const solid = (el) => {
    const s = cs(el);
    const problems = [];
    const bf = s.backdropFilter || "none", wbf = s.webkitBackdropFilter || "none";
    if (bf !== "none" || wbf !== "none") problems.push(`backdrop-filter is ${bf !== "none" ? bf : wbf}`);
    const sides = ["Top", "Right", "Bottom", "Left"];
    const bordered = sides.every((k) => s[`border${k}Width`] === "1px" && s[`border${k}Style`] !== "none" && rgba(s[`border${k}Color`])[3] > 0);
    const ring = shadows(s.boxShadow ?? "").some((x) => /\binset\b/.test(x) && /(^|\s)0px 0px 0px 1px(\s|$)/.test(x) && rgba(x.match(/^(rgba?\([^)]*\)|#\w+|\w+\([^)]*\))/)?.[0] ?? "transparent")[3] > 0);
    if (!bordered && !ring) problems.push(`no 1px border (border ${s.borderTopWidth} ${s.borderTopStyle}, box-shadow ${s.boxShadow})`);
    return problems.length ? `${name(el)}: ${problems.join("; ")}` : null;
  };
  return { name, targets, colors, running, solid };
}

async function lib(page) {
  await page.evaluate(`window.__hutA11y ??= (${pageLib.toString()})()`);
}

const list = (sels) => (Array.isArray(sels) ? sels : [sels]);

function fail(what, bad) {
  if (bad.length) throw new Error(`${what}:\n  ${bad.join("\n  ")}`);
}

/// Every visible interactive element inside `scope` (a selector, or a
/// Locator) has a hit box of at least `min`×`min` points: its own box, or a
/// ::before/::after hit slop (F3's .m-slop is a 44pt ::after).
export async function assertTargets(page, scope, min = 44) {
  const loc = typeof scope === "string" ? page.locator(scope) : scope;
  if ((await loc.count()) === 0) throw new Error(`assertTargets: ${typeof scope === "string" ? scope : "the scope"} matched nothing`);
  await lib(loc.page());
  // Measured at rest: a menu still growing in (m-menu-in scales it up from
  // .4) or a sheet still sliding would read small. Finite animations only,
  // and at most 2s of them.
  await loc.page().evaluate(() => Promise.race([
    Promise.all(document.getAnimations()
      .filter((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime))
      .map((a) => a.finished.catch(() => {}))),
    new Promise((r) => setTimeout(r, 2000)),
  ]));
  const { count, bad } = await loc.evaluateAll((roots, [sel, min]) => window.__hutA11y.targets(roots, sel, min), [INTERACTIVE, min]);
  if (count === 0) throw new Error(`assertTargets: nothing interactive in ${typeof scope === "string" ? scope : "the scope"}`);
  fail(`targets smaller than ${min}×${min}pt (give them .m-slop or a ${min}pt box)`, bad);
}

/// Every button, link, tab, slider (and switch, checkbox, radio, menu item)
/// under `locator` has an accessible name, read from its ARIA snapshot (what
/// VoiceOver would announce). `roles` replaces the list.
export async function assertNames(locator, { roles = NAMED_ROLES } = {}) {
  const snap = await locator.ariaSnapshot();
  const lines = snap.split("\n");
  const unnamed = new RegExp(`^(\\s*)- (${roles.join("|")})(?:\\s+\\[[^\\]]*\\])*\\s*(?::.*)?$`);
  const bad = [];
  lines.forEach((line, i) => {
    const m = line.match(unnamed);
    if (!m) return;
    // Its children, to say which one it is.
    const kids = [];
    for (let j = i + 1; j < lines.length && kids.length < 3; j++) {
      if (lines[j].search(/\S/) <= m[1].length) break;
      kids.push(lines[j].trim());
    }
    bad.push(`${line.trim()}${kids.length ? `  { ${kids.join(" ")} }` : ""}`);
  });
  fail("controls with no accessible name (aria-label, or text inside)", bad);
}

/// With Reduce Motion on (prefers-reduced-motion: reduce, left on), nothing
/// in or under each selector's elements (pseudo-elements included) has a
/// running animation or transition. A selector that matches nothing fails.
export async function assertReducedMotion(page, selectors) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await lib(page);
  const bad = await page.evaluate((sels) => {
    const out = [];
    for (const s of sels) {
      const els = [...document.querySelectorAll(s)];
      if (!els.length) out.push(`${s} matched nothing`);
      for (const el of els) {
        const r = window.__hutA11y.running(el);
        if (r.length) out.push(`${window.__hutA11y.name(el)} [${s}] runs ${r.join(", ")}`);
      }
    }
    return out;
  }, list(selectors));
  fail("still moving with Reduce Motion on", bad);
}

/// With Reduce Transparency (html[data-glass="solid"], left on), each
/// selector's elements have no backdrop-filter and a 1px edge: a 1px border
/// all round, or the glass's `inset 0 0 0 1px` ring.
export async function assertReducedTransparency(page, selectors) {
  await page.evaluate(() => (document.documentElement.dataset.glass = "solid"));
  await lib(page);
  const bad = await page.evaluate((sels) => {
    const out = [];
    for (const s of sels) {
      const els = [...document.querySelectorAll(s)];
      if (!els.length) out.push(`${s} matched nothing`);
      for (const el of els) {
        const p = window.__hutA11y.solid(el);
        if (p) out.push(`${p} [${s}]`);
      }
    }
    return out;
  }, list(selectors));
  fail("glass not solid under Reduce Transparency", bad);
}

/// The text and background colours of each selector's visible elements, as
/// drawn: `[{ el, fg: [r, g, b], bg: [r, g, b] }]`, translucent layers
/// composited (background-color only; gradients and images are ignored).
export async function effectiveColors(page, selectors) {
  await lib(page);
  return page.evaluate((sels) => {
    const out = [];
    for (const s of sels)
      for (const el of document.querySelectorAll(s))
        if (el.getClientRects().length) out.push({ ...window.__hutA11y.colors(el), selector: s });
    return out;
  }, list(selectors));
}

const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/// Each selector's elements read at `min`:1 or better (4.5 for text; 3 for
/// large text and glyphs) against what's behind them, measured with
/// themes.js `contrast` on the computed colours. `appearances`: the themes
/// to measure in, "dark" (Default) and "light" (kit.css .light, Q30) by
/// default; `[null]` measures the page as it is. The page's appearance is put
/// back after.
export async function assertContrast(page, selectors, min = 4.5, { appearances = ["dark", "light"] } = {}) {
  const was = appearances.some(Boolean) ? await page.evaluate(() => document.documentElement.dataset.appearance ?? null) : null;
  const bad = [];
  try {
    for (const ap of appearances) {
      if (ap) await setAppearance(page, ap);
      const found = await effectiveColors(page, selectors);
      for (const s of list(selectors))
        if (!found.some((f) => f.selector === s)) bad.push(`${s} matched nothing${ap ? ` [${ap}]` : ""}`);
      for (const { el, fg, bg, selector } of found) {
        const r = contrast(hex(fg), hex(bg));
        if (r < min)
          bad.push(`${el} [${selector}] is ${r.toFixed(2)}:1 (${hex(fg)} on ${hex(bg)})${ap ? ` [${ap}]` : ""}`);
      }
    }
  } finally {
    if (was && appearances.some(Boolean)) await setAppearance(page, was === "light" ? "light" : "dark");
  }
  fail(`contrast below ${min}:1`, bad);
}

/// Increase Contrast: html[data-contrast="more"] and prefers-contrast: more.
/// With `fn`, runs it and turns both back off (returning what it returns);
/// without, leaves them on and returns the undo.
export async function withIncreaseContrast(page, fn = null) {
  const was = await page.evaluate(() => {
    const w = document.documentElement.dataset.contrast ?? null;
    document.documentElement.dataset.contrast = "more";
    return w;
  });
  await page.emulateMedia({ contrast: "more" });
  const undo = async () => {
    await page.evaluate((w) => {
      if (w == null) delete document.documentElement.dataset.contrast;
      else document.documentElement.dataset.contrast = w;
    }, was);
    await page.emulateMedia({ contrast: null });
  };
  if (!fn) return undo;
  try {
    return await fn();
  } finally {
    await undo();
  }
}

/// kit.css's `.light` palette (Default's run as a light source, Q30), as
/// themes.js makeTheme's `{ slot: [h, s, l] }` — parsed as F2's
/// ui/test/themes.test.js does.
export function kitLightPalette() {
  const kit = readFileSync(KIT, "utf8");
  const at = kit.indexOf("\n.light {");
  const block = kit.slice(at, kit.indexOf("}", at));
  return Object.fromEntries(
    [...block.matchAll(/--ctp-([a-z0-9]+):\s*hsl\(([\d.]+), ([\d.]+)%, ([\d.]+)%\)/g)]
      .map(([, k, h, s, l]) => [k, [Number(h), Number(s), Number(l)]]),
  );
}

/// kit.css's `.light` tokens a palette slot doesn't carry — the accent and
/// --magenta (themes.js OWN_KEYS), which makeTheme leaves to its caller — as
/// `{ "--accent": "hsl(…)", "--magenta": "#…" }`. Without them a light check
/// would measure `--accent: undefined`.
export function kitLightOwn() {
  const kit = readFileSync(KIT, "utf8");
  const at = kit.indexOf("\n.light {");
  const block = kit.slice(at, kit.indexOf("}", at));
  const own = {};
  for (const k of ["accent", "magenta"]) {
    const m = new RegExp(`--${k}:\\s*([^;]+);`).exec(block);
    if (m) own[`--${k}`] = m[1].trim();
  }
  return own;
}

/// Paint the app (a page booted by harness.js / mobileFixture.js) in the
/// light source or in Default (dark), through themes.js applyTheme, as a
/// theme pick does. Not a setting: nothing is stored.
export async function setAppearance(page, which) {
  if (which !== "light" && which !== "dark") throw new Error(`setAppearance: "light" or "dark", not ${which}`);
  const palette = which === "light" ? kitLightPalette() : null;
  const own = which === "light" ? kitLightOwn() : null;
  await page.evaluate(async ([palette, own]) => {
    const t = await import("/src/themes.js");
    if (!palette) return t.applyTheme(t.resolveTheme(t.DEFAULT_THEME_ID));
    const theme = t.makeTheme({ id: "kit-light", name: "Default (light source)", appearance: "light", palette });
    // The accent and magenta, as fromSource adds a source's own.
    Object.assign(theme.tokens, own);
    t.applyTheme(theme);
  }, [palette, own]);
}
