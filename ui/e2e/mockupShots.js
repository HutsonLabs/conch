// Each iPhone mockup screen beside the app in the same state
// (design/plans/iphone-redesign.md §5 step 7):
//
//   bun ui/e2e/mockupShots.js <page|all> [letters] [outDir]
//   bun ui/e2e/mockupShots.js now A,B
//   bun ui/e2e/mockupShots.js review "A′"        (or A' — the same screen)
//   bun ui/e2e/mockupShots.js all
//
// The mockup side is the `figure.shot` titled with the letter, its `.phone`,
// screenshotted from kit trace (the main checkout's design site,
// http://127.0.0.1:4747/iphone/<page>.html; HUT_MOCKUPS overrides the base).
// The app side is this worktree's ui/ on the fake backend with the mockups'
// world (bootPhone world "iphone"), 390×844 at 1x (headless Chromium's WebGL
// draws no xterm text at 2x), with the mockup's insets (a 59pt status bar
// and 34pt home indicator; on its side 59pt ears and a 21pt strip) — not
// mobileFixture.js phoneInsets' 47, which the other suites keep. How each
// screen's state is reached is mockupStates.js, which the screen slices own.
//
// Writes <page>-<letter>.mock.png and .app.png (A′ is "A-prime") and an
// index.html that shows every pair in outDir side by side, to
// .scratch/mockup-shots/ by default. Not a test: it asserts nothing. Read
// both images and fix what differs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootPhone } from "./mobileFixture.js";
import { setAppearance, withIncreaseContrast } from "./a11yChecks.js";
import { PAGES, stateFor } from "./mockupStates.js";
import { SIZES } from "../src/mobileA11y.js";

const ROOT = join(import.meta.dir, "../..");
const BASE = (process.env.HUT_MOCKUPS ?? "http://127.0.0.1:4747/iphone/").replace(/\/?$/, "/");

/// The mockups' insets, in px at 1x.
export const MOCKUP_INSETS = {
  portrait: { top: 59, bottom: 34, left: 0, right: 0 },
  landscape: { top: 0, bottom: 21, left: 59, right: 59 },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/// "A′" and "A'" are the same letter; files say "A-prime".
export const normLetter = (l) => l.trim().replace(/'/g, "′");
export const fileLetter = (l) => normLetter(l).replace(/′/g, "-prime");

/// Pretend the mockup's safe-area insets (mobile.css reads --m-sa*).
export async function mockupInsets(page, { landscape = false } = {}) {
  const i = MOCKUP_INSETS[landscape ? "landscape" : "portrait"];
  await page.addStyleTag({
    content: `html.mobile { --m-sat: ${i.top}px; --m-sab: ${i.bottom}px; --m-sal: ${i.left}px; --m-sar: ${i.right}px; }`,
  });
}

/// The iOS keyboard, which iOS draws and the page never sees: a labelled
/// stand-in `h` pt tall, and the --m-kb / body[data-mkb] the app keys its
/// docking off (mobileShots.js does the same).
export async function fakeKeyboard(page, h) {
  await page.evaluate((h) => {
    document.getElementById("fake-kb")?.remove();
    document.documentElement.style.setProperty("--m-kb", `${h}px`);
    document.body.toggleAttribute("data-mkb", h > 0);
    if (!h) return;
    const kb = document.createElement("div");
    kb.id = "fake-kb";
    kb.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${h}px;z-index:30;` +
      "background:color-mix(in srgb,var(--ctp-surface0) 80%,transparent);display:grid;place-items:center;" +
      "color:var(--ctp-overlay1);font:15px -apple-system,sans-serif";
    kb.textContent = "iOS keyboard";
    document.body.appendChild(kb);
  }, h);
}

/// The screens a mockup page draws: `[{ letter, title, classes, keyboard, index }]`.
async function screensOf(page, name) {
  const url = `${BASE}${name}.html`;
  let res;
  try {
    res = await page.goto(url, { waitUntil: "load" });
  } catch (e) {
    throw new Error(`mockupShots: can't load ${url} (${e.message.split("\n")[0]}). Is kit trace running in the main checkout? HUT_MOCKUPS sets another base.`);
  }
  if (!res?.ok()) throw new Error(`mockupShots: ${url} answered ${res?.status()}`);
  await page.evaluate(() => document.fonts.ready);
  // The notes' numbered marks (kit.css .hide-marks) and kit trace's comment
  // pins sit over the phones: annotations, not the screen.
  await page.evaluate(() => document.body.classList.add("hide-marks"));
  await page.addStyleTag({ content: "#devkit-trace { display: none !important; }" });
  return page.$$eval("figure.shot", (figs) =>
    figs.map((f, index) => {
      const phone = f.querySelector(".phone");
      const kbd = phone?.querySelector(".kbd");
      return {
        index,
        letter: f.querySelector(".shot-title b")?.textContent.trim() ?? String(index + 1),
        title: (f.querySelector(".shot-title")?.textContent ?? "").replace(/\s+/g, " ").trim(),
        classes: phone ? [...phone.classList] : [],
        keyboard: kbd ? Math.round(kbd.getBoundingClientRect().height) : 0,
        hasPhone: !!phone,
      };
    }));
}

/// The app in `state` (mockupStates.js), screenshotted to `path`.
async function appShot(pw, state, path) {
  // An AX size is the text size the app measures at boot (mobileA11y.js
  // SIZES: AX3's body is 40px), so it is set before the page's scripts run,
  // as iOS would have it, not painted on afterwards.
  const body = state.ax ? SIZES.find((s) => s.name === state.ax)?.body ?? null : null;
  const nav = state.nav ? { v: 2, route: null, last: null, ...state.nav } : null;
  const init = nav || body != null
    ? [({ nav, body }) => {
      if (nav) localStorage.setItem("hut.mobile.nav", JSON.stringify(nav));
      if (body != null) window.__HUT_BODY_PX__ = body;
    }, { nav, body }]
    : null;
  const ui = await bootPhone(pw, { world: "iphone", worldOpts: state.worldOpts ?? {}, doc: state.doc ?? {}, init, scale: 1 });
  const p = ui.page;
  try {
    if (state.landscape) await p.setViewportSize({ width: 844, height: 390 });
    await mockupInsets(p, { landscape: !!state.landscape });
    if (state.reducedMotion) await p.emulateMedia({ reducedMotion: "reduce" });
    if (state.appearance === "light") await setAppearance(p, "light");
    if (state.glass) await p.evaluate((g) => (document.documentElement.dataset.glass = g), state.glass);
    if (state.contrast === "more") await withIncreaseContrast(p);
    await sleep(600);
    await state.steps?.({ ui, page: p, sleep });
    if (state.keyboard) await fakeKeyboard(p, state.keyboard);
    await sleep(state.settle ?? 900);
    await p.screenshot({ path, animations: "disabled" });
    return ui.errors;
  } finally {
    await ui.close();
  }
}

function writeIndex(out) {
  const metaPath = join(out, "shots.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  const keys = readdirSync(out)
    .filter((f) => f.endsWith(".mock.png"))
    .map((f) => f.slice(0, -".mock.png".length))
    .sort((a, b) => {
      const [pa, pb] = [meta[a]?.page, meta[b]?.page].map((p) => (PAGES.indexOf(p) + 1) || 99);
      return pa - pb || (meta[a]?.index ?? 0) - (meta[b]?.index ?? 0) || a.localeCompare(b);
    });
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const rows = keys.map((k) => {
    const m = meta[k] ?? {};
    const app = existsSync(join(out, `${k}.app.png`)) ? `<img src="${k}.app.png" alt="app">` : "<p>(no app shot)</p>";
    return `<section><h2>${esc(m.page ?? k)} ${esc(m.letter ?? "")} <small>${esc(m.title ?? "")}</small></h2>
<div class="pair"><figure><img src="${k}.mock.png" alt="mockup"><figcaption>mockup</figcaption></figure>
<figure>${app}<figcaption>app${m.errors?.length ? ` · ${m.errors.length} page error(s)` : ""}</figcaption></figure></div></section>`;
  });
  writeFileSync(join(out, "index.html"), `<!doctype html><meta charset="utf-8"><title>Mockup vs app</title>
<style>body{background:#111;color:#ddd;font:14px -apple-system,system-ui,sans-serif;margin:24px}
h2{font-size:15px;margin:28px 0 10px}small{color:#888;font-weight:400}.pair{display:flex;gap:24px;align-items:flex-start;flex-wrap:wrap}
figure{margin:0}img{display:block;border:1px solid #333}figcaption{color:#888;margin-top:6px}</style>
<h1>iPhone mockups beside the app</h1>
${rows.join("\n")}
`);
  return meta;
}

async function main() {
  const [which, letterArg, outArg] = process.argv.slice(2);
  if (!which || which === "-h" || which === "--help") {
    console.error(`usage: bun ui/e2e/mockupShots.js <page|all> [letters, e.g. A,B or "A′"] [outDir]\npages: ${PAGES.join(", ")}`);
    process.exit(2);
  }
  const pages = which === "all" ? PAGES : [which];
  for (const p of pages) if (!PAGES.includes(p)) throw new Error(`mockupShots: no mockup page "${p}" (pages: ${PAGES.join(", ")})`);
  const want = letterArg ? letterArg.split(",").map(normLetter).filter(Boolean) : null;
  const out = outArg ?? join(ROOT, ".scratch/mockup-shots");
  mkdirSync(out, { recursive: true });

  const pw = await playwright();
  if (!pw || !browserPath()) {
    console.error("mockupShots: playwright-core or Chromium missing (bun install --cwd ui/e2e --frozen-lockfile)");
    process.exit(1);
  }
  const metaPath = join(out, "shots.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  const browser = await pw.chromium.launch({ executablePath: browserPath(), headless: true });
  const mock = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  let made = 0;
  try {
    for (const page of pages) {
      const screens = (await screensOf(mock, page)).filter((s) => s.hasPhone);
      const chosen = want ? screens.filter((s) => want.includes(normLetter(s.letter))) : screens;
      const missing = (want ?? []).filter((l) => !screens.some((s) => normLetter(s.letter) === l));
      if (missing.length) console.error(`mockupShots: ${page} has no ${missing.join(", ")} (it has ${screens.map((s) => s.letter).join(" ")})`);
      for (const s of chosen) {
        const key = `${page}-${fileLetter(s.letter)}`;
        await mock.locator("figure.shot").nth(s.index).locator(".phone").first()
          .screenshot({ path: join(out, `${key}.mock.png`), animations: "disabled" });
        const state = stateFor(page, normLetter(s.letter), s);
        const errors = await appShot(pw, state, join(out, `${key}.app.png`));
        if (errors.length) console.error(`mockupShots: ${key}: page errors\n  ${errors.join("\n  ")}`);
        meta[key] = { page, letter: s.letter, title: s.title, index: s.index, errors };
        writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        console.log(`${key}: ${s.title}`);
        made++;
      }
    }
  } finally {
    await browser.close();
  }
  writeIndex(out);
  console.log(`mockupShots: ${made} pair(s) in ${out} (open index.html)`);
}

if (import.meta.main) await main();
