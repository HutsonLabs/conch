// The drawing editor in the app's theme: ui/src/excali-theme.css and the
// `theme` wiring in ui/src/excalidrawEditor.js.
//
// What is pinned here is what breaks silently:
//
//   1. The sheet re-points upstream Excalidraw's own custom properties. A
//      vendor bump that renames one doesn't error, it just leaves that part of
//      the chrome in upstream's colors — so every property the sheet sets is
//      checked against the vendored stylesheet's declarations.
//   2. Every color comes from an app token, because a theme switch only
//      rewrites the tokens on :root; a literal here would not follow it.
//   3. The element's `theme` is the app's appearance, and it is set again on
//      every "theme-changed" — even to the same value, since that is what
//      makes the canvas repaint with the new tokens — until the view goes.
//
// The e2e suite (ui/e2e/excalidraw.test.js) drives the same thing in Chromium.
import { test, expect, beforeAll, afterAll } from "bun:test";
import { readFileSync } from "node:fs";
import { TOKENS } from "../src/themes.js";
import { installDelegatingTauri } from "./support/tauriShim.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const css = read("../src/excali-theme.css");
const vendorCss = read("../vendor/excali/excali.css");
const view = read("../src/excalidrawEditor.js");
const noComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");

/// The body of the first rule whose selector is exactly `selector`.
const rule = (sheet, selector) => {
  const src = noComments(sheet);
  const at = src.indexOf(`${selector} {`);
  if (at < 0) return null;
  return src.slice(src.indexOf("{", at) + 1, src.indexOf("}", at));
};
const declared = (body) => new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, n, v]) => [n, v.trim()]));

const TOKEN_RULE = ".excalidraw.excalidraw.excalidraw";

test("the sheet is injected, and after the vendor stylesheet", () => {
  expect(view).toContain('"src/excali-theme.css"');
  // As quoted in ensureStyles' list, not as the header comment names them.
  expect(view.indexOf('"vendor/excali/excali.css"')).toBeLessThan(view.indexOf('"src/excali-theme.css"'));
});

test("the token rule outranks upstream's dark rule", () => {
  // `.excalidraw.theme--dark` is two classes; the override is three, so it
  // wins in both appearances whatever order the sheets land in.
  expect(vendorCss).toContain(".excalidraw.theme--dark {");
  expect(rule(css, TOKEN_RULE)).not.toBeNull();
});

test("the key chrome tokens map to the app's", () => {
  const got = declared(rule(css, TOKEN_RULE));
  const want = {
    "--island-bg-color": "var(--bg-alt)",
    "--default-bg-color": "var(--bg)",
    "--sidebar-bg-color": "var(--bg-alt)",
    "--overlay-bg-color": "var(--scrim)",
    "--color-surface-high": "var(--surface)",
    "--color-on-surface": "var(--text)",
    "--text-primary-color": "var(--text)",
    "--icon-fill-color": "var(--text)",
    "--color-primary": "var(--accent)",
    "--focus-highlight-color": "var(--accent)",
    "--default-border-color": "var(--border)",
    "--dialog-border-color": "var(--border)",
    "--input-bg-color": "var(--bg)",
    "--input-border-color": "var(--border-strong)",
    "--color-danger": "var(--red)",
    "--link-color": "var(--blue)",
    "--ui-font": "var(--font-ui)",
    // Read by the interactive canvas at every paint.
    "--color-selection": "var(--accent)",
  };
  for (const [name, value] of Object.entries(want)) {
    expect([name, got.get(name)]).toEqual([name, value]);
  }
  // The canvas background is set on the element, where it reads it.
  expect(declared(rule(css, "excali-editor")).get("--excali-canvas-background")).toBe("var(--bg-alt)");
  // The scene's own colors are the file's: the dark-mode transform is
  // upstream's to pick from `theme`, never the sheet's.
  expect(noComments(css)).not.toContain("--theme-filter");
});

test("every property the sheet sets is one upstream declares", () => {
  // A rename in a vendor bump would otherwise leave the old name set here and
  // the chrome in upstream's color. --excali-canvas-background is the one the
  // element itself reads (excali-rust 26.9.3), not the stylesheet.
  const upstream = new Set([...noComments(vendorCss).matchAll(/(--[\w-]+)\s*:/g)].map(([, n]) => n));
  for (const [, name] of noComments(css).matchAll(/(--[\w-]+)\s*:/g)) {
    if (name === "--excali-canvas-background") continue;
    expect([name, upstream.has(name)]).toEqual([name, true]);
  }
});

test("every color in the sheet comes from a theme token", () => {
  // Every var() the sheet reads is an app token themes.js rewrites, an alias
  // index.html's :root declares, or one of upstream's the sheet itself sets.
  const html = read("../index.html");
  const root = html.slice(html.indexOf(":root {"), html.indexOf("</style>"));
  const app = [...root.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map(([, n]) => n);
  const own = [...noComments(css).matchAll(/(--[\w-]+)\s*:/g)].map(([, n]) => n);
  const known = new Set([...TOKENS, ...app, ...own]);
  for (const [, name] of css.matchAll(/var\((--[\w-]+)\)/g)) {
    expect([name, known.has(name)]).toEqual([name, true]);
  }
  const decls = noComments(css);
  expect(decls).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(decls).not.toMatch(/\b(?:rgb|hsl)a?\(/);
  // One rule set for both appearances: nothing keyed on light or dark.
  expect(decls).not.toMatch(/theme--dark|theme--light|data-appearance|prefers-color-scheme/);
});

// ---- the `theme` attribute -------------------------------------------------

let mod;
let saved;
const target = new EventTarget();

beforeAll(async () => {
  saved = { window: globalThis.window, document: globalThis.document };
  installDelegatingTauri();
  globalThis.window.addEventListener = target.addEventListener.bind(target);
  globalThis.window.removeEventListener = target.removeEventListener.bind(target);
  globalThis.document = { documentElement: { dataset: {} } };
  mod = await import("../src/excalidrawEditor.js");
});

afterAll(() => {
  globalThis.window = saved.window;
  globalThis.document = saved.document;
});

const fakeEditor = () => {
  const sets = [];
  return { sets, setAttribute: (name, value) => sets.push([name, value]) };
};
const switchTo = (appearance) => {
  document.documentElement.dataset.appearance = appearance;
  target.dispatchEvent(new CustomEvent("theme-changed", { detail: { id: "x", appearance } }));
};

test("theme is the app's appearance, set before the element connects", () => {
  document.documentElement.dataset.appearance = "light";
  const ed = fakeEditor();
  const stop = mod.followTheme(ed);
  expect(ed.sets).toEqual([["theme", "light"]]);
  stop();
  // A page that never ran applyTheme is on the shipped default, which is dark.
  delete document.documentElement.dataset.appearance;
  expect(mod.appearance()).toBe("dark");
});

test("a theme switch sets theme again, even to the same value, until the view goes", () => {
  document.documentElement.dataset.appearance = "dark";
  const ed = fakeEditor();
  const stop = mod.followTheme(ed);
  switchTo("light");
  switchTo("dark");
  // Mocha to Neutral Dark: same appearance, new tokens — the canvas must
  // still be told to repaint.
  switchTo("dark");
  expect(ed.sets).toEqual([
    ["theme", "dark"],
    ["theme", "light"],
    ["theme", "dark"],
    ["theme", "dark"],
  ]);
  stop();
  switchTo("light");
  expect(ed.sets.length).toBe(4);
});
