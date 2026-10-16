// Renders the real term.hut UI (ui/, through ui/e2e's fake backend) under
// prototype-derived themes, for docs/mockups/themes/index.html.
//
//   bun docs/mockups/themes/proto/shots.js [only-prefix]
//
// Nothing ships from here. Three things are swapped in on the fly, each the
// Phase 1 change in miniature: theme.js's terminalTheme() reads --ansi-0…15,
// editor keywords read --magenta, and the tokens come from derive.js instead
// of the six hand-made themes. The Settings › Appearance browser is
// picker.js, injected into the real settings modal.
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { browserPath, openUi, playwright } from "../../../../ui/e2e/harness.js";
import { bootPhone, phoneInsets, OSC } from "../../../../ui/e2e/mobileFixture.js";

const HERE = import.meta.dir;
const UI = join(HERE, "../../../../ui");
const OUT = join(HERE, "../shots");
const CATALOG = process.env.GOGH_CATALOG; // compact JSON from the sync script
const ONLY = process.argv[2] ?? "";
mkdirSync(OUT, { recursive: true });
const pw = await playwright();
if (!pw || !browserPath()) throw new Error("playwright-core / Chromium missing (HUT_CHROMIUM)");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the Phase 1 patches, applied to the served files ----
function patched(rel) {
  let src = readFileSync(join(UI, rel), "utf8");
  if (rel === "src/theme.js") {
    const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
    const a = src.indexOf('    black: v("--ctp-surface1"),');
    if (a < 0) return src; // the real implementation already reads --ansi-N
    const b = src.indexOf("\n", src.indexOf('brightWhite: v("--ctp-subtext0"),'));
    const lines = [...names, ...names.map((n) => "bright" + n[0].toUpperCase() + n.slice(1))]
      .map((n, i) => `    ${n}: v("--ansi-${i}"),`).join("\n");
    src = src.slice(0, a) + lines + src.slice(b);
  }
  if (rel === "src/editor.js")
    src = src.replace('t.operatorKeyword], color: "var(--ctp-mauve)"', 't.operatorKeyword], color: "var(--magenta, var(--ctp-mauve))"');
  return src;
}
async function addRoutes(page, origin = "http://hut.test") {
  for (const rel of ["src/theme.js", "src/editor.js"])
    await page.route(`${origin}/${rel}`, (r) => r.fulfill({ contentType: "text/javascript", body: patched(rel) }));
  // No WebGL: headless Chromium's WebGL draws no glyphs at 2x, and xterm's
  // DOM renderer is what giveWebgl falls back to anyway.
  await page.route(`${origin}/vendor/xterm/addon-webgl.js`, (r) => r.fulfill({ contentType: "text/javascript",
    body: "window.WebglAddon = { WebglAddon: class { constructor() { throw new Error('no webgl'); } } };" }));
  // the first-run tips stay dismissed
  await page.addInitScript(() => addEventListener("DOMContentLoaded", () => {
    const st = document.createElement("style");
    st.textContent = ".hint-close, .hint-text { display: none !important; } :has(> .hint-text) { display: none !important; }";
    document.head.appendChild(st);
  }));
  await page.route(`${origin}/proto/**`, (r) => {
    const name = new URL(r.request().url()).pathname.replace("/proto/", "");
    let body = readFileSync(join(HERE, name), "utf8").replace("../../../../ui/src/themes.js", "/src/themes.js");
    r.fulfill({ contentType: name.endsWith(".css") ? "text/css" : "text/javascript", body });
  });
  await page.route(`${origin}/gogh.json`, (r) => r.fulfill({ contentType: "application/json", body: readFileSync(CATALOG) }));
}

/// Paint a theme the way the new applyTheme will: every token inline on
/// :root, then "theme-changed" so xterm and CodeMirror re-read.
const applyTheme = (page, name, accent = "theme") => page.evaluate(async ([name, accent]) => {
  const { derive, DEFAULT, fromGogh } = await import("/proto/derive.js");
  const cat = window.__gogh ??= await (await fetch("/gogh.json")).json();
  const src = name === "Default" ? DEFAULT : fromGogh(cat.find((t) => t[0] === name));
  const t = derive(src, accent);
  const root = document.documentElement;
  for (const [k, v] of Object.entries(t.tokens)) root.style.setProperty(k, v);
  root.style.colorScheme = t.appearance;
  root.dataset.appearance = t.appearance;
  window.__theme = src.name;
  window.dispatchEvent(new CustomEvent("theme-changed", { detail: { id: t.id, appearance: t.appearance } }));
}, [name, accent]);

// ---- the fake world ----
const ROOT = "/Users/hutson/code/term.hut";
const DIRS = { [ROOT]: ["docs/", "scripts/", "src-tauri/", "ui/", "PRODUCT.md", "README.md", "release.sh"],
  [`${ROOT}/ui`]: ["e2e/", "src/", "test/", "index.html", "mobile.css"],
  [`${ROOT}/ui/src`]: ["editor.js", "main.js", "settings.js", "terminals.js", "theme.js", "themes.js"] };
const THEMES_JS = `// Gogh's 19 colors in, tokens out.
import { makeTheme, mix } from "./palette.js";

const RAMP = { surface0: 0.08, surface1: 0.16 };

export function derive(src, accent = "theme") {
  const light = src.variant === "light";
  const tokens = {};
  for (const [slot, t] of Object.entries(RAMP)) {
    tokens[slot] = mix(src.background, t);
  }
  if (contrast(src) < 4.5) warn(\`low: \${src.name}\`);
  return makeTheme({ light, tokens, accent: 0x7f });
}
`;
const FILES = { [`${ROOT}/ui/src/themes.js`]: THEMES_JS };
const GIT = [
  { path: "ui/src/themes.js", index: " ", worktree: "M" },
  { path: "ui/src/theme.js", index: " ", worktree: "M" },
  { path: "ui/themes/gogh.json", index: "?", worktree: "?" },
];
function world(b) {
  b.on("font_families", () => []);
  b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", name: "term.hut", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
  b.on("fs_list", ({ path }) => {
    const e = (DIRS[path] ?? []).map((n) => ({ name: n.replace(/\/$/, ""), isDir: n.endsWith("/"), size: 1, mtime: 0 }));
    return { entries: e, capped: false, total: e.length };
  });
  b.on("fs_read_text", ({ path, withHash }) => {
    const text = FILES[path] ?? "";
    return withHash ? { text, hash: "h" } : text;
  });
  b.on("pty_spawn", () => 1);
  b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  // a language server that is installed and running, so no install banner
  b.on("nav_probe", (a) => a?.names ?? []);
  b.on("lsp_install_probe", (a) => a?.names ?? []);
  b.on("lsp_start", () => null);
  b.on("lsp_status", () => ({ state: "running", detail: "" }));
  b.on("git_branches", () => ({ local: [{ name: "main", current: true }], remote: [] }));
  b.on("git_status", () => ({ branch: "main", dirty: true, op: null }));
}
const enc = (s) => Array.from(new TextEncoder().encode(s));
const E = (c, s) => `\x1b[${c}m${s}\x1b[0m`;
const prompt = () => `${OSC("A")}${E(32, "hutson@mbp")} ${E(34, "~/code/term.hut")} ${E(35, "main")} ${E(33, "±")} ❯ ${OSC("B")}`;
const SESSION =
  `${prompt()}git status -s\r\n${OSC("C")}` +
  ` ${E(32, "M")} ui/src/themes.js\r\n ${E(32, "M")} ui/src/theme.js\r\n ${E(31, "D")} ui/src/neutral.js\r\n${E(31, "??")} ui/themes/gogh.json\r\n${OSC("D;0")}` +
  `${prompt()}ls --color\r\n${OSC("C")}` +
  `${E("1;94", "docs")}  ${E("1;94", "scripts")}  ${E("1;94", "ui")}  ${E("1;92", "release.sh")}  ${E(93, "README.md")}  ${E(95, "logo.png")}  ${E(96, "src -> ui/src")}\r\n${OSC("D;0")}` +
  `${prompt()}bun test themes\r\n${OSC("C")}` +
  `${E("30;42", " PASS ")} themes.test.js ${E(90, "(41 ms)")}\r\n` +
  `${E("30;41", " FAIL ")} gogh.test.js\r\n  ${E(91, "✕ every theme clears 4.5:1")} ${E(90, "— 62 of 1,250 below")}\r\n` +
  `  ${E(90, "at derive (ui/src/themes.js:14:5)")}\r\n\r\n` +
  ` ${E(32, "1 pass")}  ${E(31, "1 fail")}  ${E(33, "0 skip")}  ${E(90, "[88 ms]")}\r\n${OSC("D;1")}` +
  `${prompt()}`;

// ---- desktop: web, linux (csd), mac (vibrant, simulated) ----
const CSD = () => {
  const add = () => document.documentElement?.classList.add("csd", "round") ?? null;
  if (document.documentElement) return add();
  new MutationObserver((_, o) => { if (document.documentElement) { add(); o.disconnect(); } }).observe(document, { childList: true });
};
async function bootDesktop(platform, { w = 1440, h = 900 } = {}) {
  const ui = await openUi(pw, world, platform === "linux" ? [CSD] : null, { device: { viewport: { width: w, height: h }, deviceScaleFactor: 2 } });
  await addRoutes(ui.page);
  await ui.page.reload();
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length >= 1, null, { timeout: 15000 });
  if (platform === "mac") {
    // What the Tauri head script decides on a Mac; here, the desktop
    // vibrancy itself is composited in index.html under the transparent PNG.
    await ui.page.evaluate(() => {
      const c = document.documentElement.classList;
      c.remove("web"); c.add("mac", "vibrant");
      document.documentElement.dataset.glass = "frost";
      window.dispatchEvent(new Event("resize"));
    });
  }
  const ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out = (s) => ui.backend.emit(`pty://output/${ids()[0]}`, { gen: 1, bytes: enc(s) });
  return ui;
}
async function dressDesktop(ui) {
  ui.out(SESSION);
  await ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, `${ROOT}/ui/src/themes.js`);
  await sleep(600);
  ui.backend.emit("lsp://status", { state: "running", detail: "", lang: "typescript" });
  // the editor into a panel of its own, beside the shell
  await ui.page.keyboard.press("Meta+Backslash");
  await sleep(500);
  for (const d of ["ui", "ui/src"]) {
    const row = `#tree-root .tree-item[data-path="${ROOT}/${d}"]`;
    if (await ui.page.$(row)) { await ui.page.click(row); await sleep(250); }
  }
  await ui.page.mouse.move(900, 600);
}
const shotDesktop = (ui, name) => ui.page.screenshot({ path: join(OUT, `${name}.png`), omitBackground: true });

async function openAppearance(page) {
  await page.click("#settings-btn");
  await page.waitForSelector(".settings-themes-wrap", { timeout: 5000 }).catch(() => null);
  const nav = await page.$('text="Appearance"');
  if (nav) await nav.click();
  await sleep(300);
}

export { bootDesktop, dressDesktop, shotDesktop, applyTheme, openAppearance, bootPhone, phoneInsets, addRoutes, SESSION, OUT, sleep, enc, prompt, E, OSC };

if (import.meta.main) {
  const plan = (await import("./plan.js")).default;
  for (const job of plan) {
    if (!job.name.startsWith(ONLY)) continue;
    const t0 = Date.now();
    await job.run();
    console.log(`${job.name} ${Date.now() - t0}ms`);
  }
}
