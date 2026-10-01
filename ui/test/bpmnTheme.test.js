// The BPMN editor's override stylesheet (ui/src/bpmn-theme.css).
//
// Two things in that sheet are load-bearing and silent when they break, which
// is what a test is for:
//
//   1. The shape rules match bpmn-js's *default* colors written into each
//      element's inline style — `#22242A` ink and a white fill. A vendor bump
//      that changes either default doesn't error, it just leaves the diagram
//      drawn in near-black on a dark canvas. So the literals are read back out
//      of the vendored bundle and compared against the CSS.
//   2. Every color in the sheet comes from an app theme token, because that
//      is the whole mechanism: a theme switch only rewrites the tokens on
//      :root, and anything hardcoded here would simply not follow.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { TOKENS } from "../src/themes.js";

const css = readFileSync(new URL("../src/bpmn-theme.css", import.meta.url), "utf8");
const bundle = readFileSync(new URL("../vendor/bpmn-js/bpmn.js", import.meta.url), "utf8");
const view = readFileSync(new URL("../src/bpmnView.js", import.meta.url), "utf8");

test("the sheet is injected, and after the vendor stylesheet", () => {
  // Several chrome rules match diagram-js's own specificity exactly, where the
  // later sheet wins — so the order in ensureStyles is part of the styling.
  expect(view).toContain("src/bpmn-theme.css");
  expect(view.indexOf("vendor/bpmn-js/bpmn.css")).toBeLessThan(view.indexOf("src/bpmn-theme.css"));
});

test("the shape rules still match bpmn-js's default element colors", () => {
  // The renderer's default stroke, as the bundle spells it.
  expect(bundle).toContain("hsl(225, 10%, 15%)");
  expect(bundle).toContain('"#22242A"');
  // hsl(225, 10%, 15%) and #22242A are the same color, and the CSSOM
  // serializes both into the inline style as this string.
  expect(css).toContain("stroke: rgb(34, 36, 42)");
  expect(css).toContain("fill: rgb(34, 36, 42)");
  // The default fill is the keyword, which the CSSOM keeps verbatim; the
  // rgb() spelling covers the `#ffffff` call sites.
  expect(bundle).toContain('fill:"white"');
  expect(css).toContain("fill: white");
  expect(css).toContain("fill: rgb(255, 255, 255)");
});

test("the canvas and shape colors are named properties, not literals", () => {
  for (const prop of ["--bpmn-canvas-fill", "--bpmn-shape-stroke", "--bpmn-shape-fill"]) {
    expect(css).toContain(`${prop}:`);
    expect(css).toContain(`var(${prop})`);
  }
});

test("the canvas is the pane card's color, like the editor and terminal", () => {
  // --bg is a step lighter than the pane card (--bg-alt) and reads as a slab
  // inside the pane.
  expect(css).toContain("--bpmn-canvas-fill: var(--bg-alt);");
});

test("every color in the sheet comes from a theme token", () => {
  // Every var() the sheet *reads* is a property the app actually defines:
  // a token themes.js rewrites on a switch, one of the chrome aliases
  // authored in index.html's :root, or one of the three named above. A typo
  // would otherwise resolve to nothing and paint an element transparent.
  // --bpmn-brush is the paint entry's icon (a data-URI shape, not a color);
  // the other three are the sheet's own color indirections.
  const local = ["--bpmn-canvas-fill", "--bpmn-shape-stroke", "--bpmn-shape-fill", "--bpmn-brush"];
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const root = html.slice(html.indexOf(":root {"), html.indexOf("</style>"));
  const declared = [...root.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map(([, n]) => n);
  const known = new Set([...TOKENS, ...declared, ...local]);
  for (const [, name] of css.matchAll(/var\((--[a-z0-9-]+)\)/g)) {
    expect([name, known.has(name)]).toEqual([name, true]);
  }
  // …and nothing is a hex literal or a bare rgb()/hsl() color, with the sole
  // exception of the attribute selectors that match bpmn-js's own output and
  // the icon fills it hardcodes in markup.
  const withoutSelectors = css.replace(/\[[^\]]*\]/g, "");
  const declarations = withoutSelectors.replace(/\/\*[\s\S]*?\*\//g, "");
  expect(declarations).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(declarations).not.toMatch(/\b(?:rgb|hsl)a?\(/);
});

test("the bpmn.io watermark is made more visible, never hidden", () => {
  // A licence condition: it must stay fully visible and unobscured.
  const rule = css.slice(css.indexOf(".bjs-powered-by"));
  expect(rule).toContain("opacity: 1 !important");
  expect(css).not.toMatch(/\.bjs-powered-by[^}]*display:\s*none/);
  expect(css).not.toMatch(/\.bjs-powered-by[^}]*visibility:\s*hidden/);
});
