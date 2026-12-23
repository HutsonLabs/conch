// Screenshots of the iPhone layout, one per mockup screen, under the
// mockup's IDs (page + letter: now-A, session-F, review-A-prime), and of the
// iPad's shell — to hold the built screens up for review as a set
// (design/plans/iphone-redesign.md §7, X1).
//
//   bun ui/e2e/mobileShots.js [outDir] [page,page…]
//
// Each screen's state is mockupStates.js's (the table the screen slices keep
// for bun ui/e2e/mockupShots.js), and what the mockup draws on its phone
// (light, on its side, Reduce Transparency, AX sizes, a keyboard) is read
// from design/iphone/<page>.html itself, so no design site needs to be up.
// Add server's states are scripted here: mockupStates.js has only its tab.
//
// Not a test: it asserts nothing (the ui/e2e/mobile*.test.js suites do).
// The app runs on the fake backend with the mockups' world at 390×844, 1x
// (headless Chromium's WebGL draws no xterm text at 2x), with the mockups'
// insets; the iOS keyboard, which iOS draws and the page never sees, is a
// labelled stand-in. Writes <id>.png and an index.html that shows the set,
// to .scratch/mobile-shots/ by default.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, bootIpad, STUDIO } from "./mobileFixture.js";
import { setAppearance, withIncreaseContrast } from "./a11yChecks.js";
import { PAGES, stateFor } from "./mockupStates.js";
import { mockupInsets, fakeKeyboard, normLetter, fileLetter } from "./mockupShots.js";
import { SIZES } from "../src/mobileA11y.js";

const ROOT = join(import.meta.dir, "../..");
const [outArg, pagesArg] = process.argv.slice(2);
const OUT = outArg ?? join(ROOT, ".scratch/mobile-shots");
const ONLY = pagesArg ? pagesArg.split(",").map((s) => s.trim()).filter(Boolean) : PAGES;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Add server (add-server.html): the sheet over Projects ---------------------

const LAB = { host: "lab.tail9c2.ts.net", user: "dev" };
const PROBE_OK = { user: LAB.user, hostname: LAB.host, port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: false,
  diagnosis: { kind: "ok", method: "publickey" } };
const HOME = "/home/dev";
const TREE = {
  [HOME]: [{ name: "code", isDir: true }, { name: "dotfiles", isDir: true }],
  [`${HOME}/code`]: [{ name: "conch-server", isDir: true }, { name: "vtparse", isDir: true }],
};
/// The lab server the sheet adds: its probe, home and folders.
const labBackend = (probe = PROBE_OK) => (b) => {
  b.on("ssh_probe", () => probe);
  b.on("ssh_realpath", () => HOME);
  b.on("fs_list", ({ path }) => ({ entries: TREE[path] ?? [], capped: false, total: (TREE[path] ?? []).length }));
  b.on("git_status", ({ path }) => (path.includes("/code/") ? { branch: "main", dirty: false, op: null } : null));
  b.on("host_facts", () => ({ os: "Linux", distro: "", shell: "/bin/bash" }));
};
const SHEET = ".m-sheet.m-add-server";

async function addServerForm({ page, sleep }) {
  await page.click('.m-nav [aria-label="Add server"]');
  await page.waitForSelector(`${SHEET}[data-view=form]`);
  await page.fill(`${SHEET} input[aria-label="Host"]`, LAB.host);
  await page.fill(`${SHEET} input[aria-label="User"]`, LAB.user);
  await sleep(300);
}

/// Connect, and the connect's reports walked up to `last`.
const addServerConnect = (last, then = null) => async (env) => {
  const { ui, page, sleep } = env;
  await addServerForm(env);
  await page.locator(`${SHEET} .m-as-foot button`, { hasText: "Connect" }).click();
  await page.waitForSelector(`${SHEET}[data-view=stages]`, { timeout: 8000 }).catch(() => {});
  for (const status of ["connecting", "authenticating", "probing", "downloading_server", "installing", "starting_proxy", "handshaking"]) {
    ui.backend.emit("remote://state", { conn: LAB, state: "connecting", status });
    await sleep(120);
    if (status === last) break;
  }
  await then?.(env);
};

// pi up: its lost-connection toast would cover the sheet's foot.
const PI_UP = { states: { pi: "connected" } };
const ADD_SERVER = {
  A: { extra: labBackend(), steps: addServerForm },
  B: { extra: labBackend(), steps: addServerConnect("installing") },
  C: {
    // pi2's host key changed (the mockup's server).
    extra: labBackend({ ...PROBE_OK, diagnosis: { kind: "hostKeyChanged", fingerprint: "SHA256:wP2v8Hn3kXc7f1JzRa" } }),
    steps: async ({ page }) => {
      await page.click('.m-nav [aria-label="Add server"]');
      await page.waitForSelector(`${SHEET}[data-view=form]`);
      await page.fill(`${SHEET} input[aria-label="Host"]`, "hutson@pi2.tail9c2.ts.net");
      await page.locator(`${SHEET} .m-as-foot button`, { hasText: "Connect" }).click();
      await page.waitForSelector(`${SHEET}[data-view=hostkey]`, { timeout: 8000 }).catch(() => {});
    },
  },
  D: {
    extra: labBackend(),
    steps: addServerConnect("handshaking", async ({ ui, page }) => {
      ui.backend.emit("remote://state", { conn: LAB, state: "connected" });
      await page.waitForSelector(`${SHEET}[data-view=ready]`, { timeout: 8000 }).catch(() => {});
    }),
  },
};

// --- the mockup pages ---------------------------------------------------------------

/// The screens `name`.html draws, read from the file: `[{ letter, title,
/// classes, keyboard }]` for each figure with a phone.
async function screensOf(page, name) {
  await page.goto(pathToFileURL(join(ROOT, "design/iphone", `${name}.html`)).href, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready);
  return page.$$eval("figure.shot", (figs) => figs.map((f, index) => {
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
  }).filter((s) => s.hasPhone));
}

/// The app in `state` (mockupStates.js's form), screenshotted to `path`.
async function appShot(pw, state, path) {
  // An AX size is the text size the app measures at boot (mobileA11y.js).
  const body = state.ax ? SIZES.find((s) => s.name === state.ax)?.body ?? null : null;
  const nav = state.nav ? { v: 2, route: null, last: null, ...state.nav } : null;
  const init = nav || body != null
    ? [({ nav, body }) => {
      if (nav) localStorage.setItem("hut.mobile.nav", JSON.stringify(nav));
      if (body != null) window.__HUT_BODY_PX__ = body;
    }, { nav, body }]
    : null;
  const ui = await bootPhone(pw, {
    world: "iphone", worldOpts: state.worldOpts ?? {}, doc: state.doc ?? {}, init, scale: 1, extra: state.extra,
  });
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

const pw = await playwright();
if (!pw || !browserPath()) {
  console.error("mobileShots: playwright-core or Chromium missing (bun install --cwd ui/e2e --frozen-lockfile)");
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
const shots = []; // { id, title, errors }
const browser = await pw.chromium.launch({ executablePath: browserPath(), headless: true });
const mock = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
try {
  for (const page of ONLY) {
    if (!PAGES.includes(page)) {
      console.error(`mobileShots: no mockup page "${page}" (pages: ${PAGES.join(", ")})`);
      continue;
    }
    for (const s of await screensOf(mock, page)) {
      const letter = normLetter(s.letter);
      const id = `${page}-${fileLetter(letter)}`;
      const state = { ...stateFor(page, letter, s), ...(page === "add-server" ? { worldOpts: PI_UP, ...ADD_SERVER[letter] } : {}) };
      let errors;
      try {
        errors = await appShot(pw, state, join(OUT, `${id}.png`));
      } catch (e) {
        errors = [String(e?.message ?? e).split("\n")[0]];
      }
      if (errors.length) console.error(`mobileShots: ${id}: page errors\n  ${errors.join("\n  ")}`);
      shots.push({ id, title: `${page} ${s.title}`, errors });
      console.log(`${id}: ${s.title}`);
    }
  }
} finally {
  await browser.close();
}

// The iPad: the Mac's sidebar shell, and the project menu off its name.
if (!pagesArg) {
  const pad = await bootIpad(pw);
  pad.connect(STUDIO);
  await sleep(1500);
  await pad.page.screenshot({ path: join(OUT, "ipad-shell.png") });
  shots.push({ id: "ipad-shell", title: "iPad · the shell", errors: pad.errors });
  await pad.page.click("#status-path");
  await sleep(300);
  await pad.page.screenshot({ path: join(OUT, "ipad-projects.png") });
  shots.push({ id: "ipad-projects", title: "iPad · the project menu", errors: pad.errors });
  if (pad.errors.length) console.error(pad.errors);
  await pad.close();
}

// The set so far (a run for some pages keeps the others' shots), in the
// mockup pages' order, then the iPad's.
const metaPath = join(OUT, "shots.json");
const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
for (const s of shots) meta[s.id] = s;
writeFileSync(metaPath, JSON.stringify(meta, null, 2));
const rank = (id) => {
  const i = PAGES.findIndex((p) => id.startsWith(`${p}-`) && /^[A-Z]/.test(id.slice(p.length + 1)));
  return i < 0 ? PAGES.length : i;
};
const all = Object.values(meta).sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
writeFileSync(join(OUT, "index.html"), `<!doctype html><meta charset="utf-8"><title>iPhone screens</title>
<style>body{background:#111;color:#ddd;font:14px -apple-system,system-ui,sans-serif;margin:24px}
.grid{display:flex;flex-wrap:wrap;gap:24px}figure{margin:0}img{display:block;border:1px solid #333;max-width:420px}
figcaption{color:#aaa;margin-top:6px;max-width:420px}b{color:#fff}</style>
<h1>iPhone screens, under the mockup IDs</h1>
<div class="grid">
${all.map((s) => `<figure><img src="${s.id}.png" alt="${esc(s.id)}"><figcaption><b>${esc(s.id)}</b> ${esc(s.title)}${s.errors?.length ? ` · ${s.errors.length} page error(s)` : ""}</figcaption></figure>`).join("\n")}
</div>
`);
console.log(`mobileShots: ${shots.length} shot(s) in ${OUT}, ${all.length} in the set (open index.html)`);
