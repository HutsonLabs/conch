// The iPhone redesign's stylesheets (ui/mobile/*.css, one per screen; see
// design/plans/iphone-redesign.md §3, "Per-screen stylesheets") style the
// phone only: every selector starts with html.mobile, so the desktop, `th web`
// and the iPad (html.ipad) are untouched. This pins that, the set of sheets,
// and their order in ui/index.html — right after mobile.css, so they win its
// ties and no later slice has to touch index.html.
import { test, expect } from "bun:test";
import { readFileSync, readdirSync, existsSync } from "fs";
import { join } from "path";

const UI = join(import.meta.dir, "..");
const DIR = join(UI, "mobile");

const SHEETS = [
  "tabbar", "now", "projects", "project", "project-files", "project-changes",
  "session", "mods", "session-states", "dpad", "typing", "review", "search",
  "settings", "add-server", "sheet", "states", "a11y",
];

// At-rules whose block holds ordinary rules, checked like the top level.
const NESTING = new Set(["media", "supports", "container", "layer", "document"]);
// At-rules whose block holds no selectors to scope (keyframe steps, a font).
const OPAQUE = new Set(["keyframes", "-webkit-keyframes", "font-face", "property", "counter-style", "page"]);

const SCOPED = /^html\.mobile(?![\w-])/;

/// Split on top-level commas (not inside parens or brackets: `:is(a, b)`).
function splitSelectors(prelude) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of prelude) {
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim().replace(/\s+/g, " "));
}

/// Every selector in `css` that isn't scoped under html.mobile (an empty list
/// is a pass), plus at-rules that can't be scoped (`@import`). Comments and
/// strings are skipped; @media/@supports/@container/@layer are walked into.
function unscopedSelectors(css) {
  const src = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const bad = [];
  let i = 0;

  // Index just past the `}` that closes the block opened before `from`.
  function skipBlock(from) {
    let depth = 1;
    let j = from;
    while (j < src.length && depth > 0) {
      const ch = src[j];
      if (ch === '"' || ch === "'") {
        j = src.indexOf(ch, j + 1);
        if (j < 0) return src.length;
      } else if (ch === "{") depth++;
      else if (ch === "}") depth--;
      j++;
    }
    return j;
  }

  function walk(end) {
    while (i < end) {
      let prelude = "";
      while (i < end && src[i] !== "{" && src[i] !== ";" && src[i] !== "}") {
        const ch = src[i];
        if (ch === '"' || ch === "'") {
          const close = src.indexOf(ch, i + 1);
          const stop = close < 0 ? end : close + 1;
          prelude += src.slice(i, stop);
          i = stop;
          continue;
        }
        prelude += ch;
        i++;
      }
      prelude = prelude.trim();
      if (i >= end) {
        if (prelude) bad.push(prelude);
        return;
      }
      const ch = src[i++];
      if (ch === "}") continue; // a stray close (the caller's block ends at `end`)
      if (ch === ";") {
        // A statement: only @charset / @layer name; are harmless.
        if (prelude && !/^@(charset|layer)\b/.test(prelude)) bad.push(prelude);
        continue;
      }
      const close = skipBlock(i);
      if (prelude.startsWith("@")) {
        const name = prelude.slice(1).split(/[\s(]/)[0].toLowerCase();
        if (NESTING.has(name)) {
          walk(close - 1);
          i = close;
          continue;
        }
        if (!OPAQUE.has(name)) bad.push(prelude);
        i = close;
        continue;
      }
      for (const sel of splitSelectors(prelude)) if (!SCOPED.test(sel)) bad.push(sel || "(empty selector)");
      i = close;
    }
  }

  walk(src.length);
  return bad;
}

test("the checker passes scoped rules and walks comma lists, @media, @supports and comments", () => {
  expect(unscopedSelectors("")).toEqual([]);
  expect(unscopedSelectors("/* just a header */\n")).toEqual([]);
  expect(unscopedSelectors(`
    /* a { color: red } in a comment is not a rule */
    html.mobile .tab, html.mobile .tab:is(.a, .b) { color: red; }
    @media (orientation: landscape) {
      html.mobile .dpad { width: 160px; }
      @supports (backdrop-filter: blur(1px)) { html.mobile[data-glass="solid"] .x { content: "}"; } }
    }
    @keyframes spin { from { opacity: 0 } to { opacity: 1 } }
  `)).toEqual([]);
});

test("the checker rejects an unscoped rule, in a list, in @media, or a look-alike", () => {
  expect(unscopedSelectors(".tab { color: red; }")).toEqual([".tab"]);
  expect(unscopedSelectors("html.mobile .a, .b { color: red; }")).toEqual([".b"]);
  expect(unscopedSelectors("@media (max-width: 500px) { body { margin: 0; } }")).toEqual(["body"]);
  expect(unscopedSelectors("html.mobileish .a { x: y; }")).toEqual(["html.mobileish .a"]);
  expect(unscopedSelectors("html.ipad .a { x: y; }")).toEqual(["html.ipad .a"]);
  expect(unscopedSelectors('@import "other.css";')).toEqual(['@import "other.css"']);
});

test("the seventeen per-screen sheets exist, and nothing else is in ui/mobile/", () => {
  for (const name of SHEETS) expect(existsSync(join(DIR, `${name}.css`))).toBe(true);
  const css = readdirSync(DIR).filter((f) => f.endsWith(".css")).sort();
  expect(css).toEqual(SHEETS.map((n) => `${n}.css`).sort());
});

test("every selector in every ui/mobile/*.css starts with html.mobile", () => {
  for (const f of readdirSync(DIR).filter((f) => f.endsWith(".css"))) {
    expect({ file: f, unscoped: unscopedSelectors(readFileSync(join(DIR, f), "utf8")) }).toEqual({ file: f, unscoped: [] });
  }
});

test("index.html links the sheets right after mobile.css, in order", () => {
  const html = readFileSync(join(UI, "index.html"), "utf8");
  const hrefs = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);
  const at = hrefs.indexOf("mobile.css");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(hrefs.slice(at + 1, at + 1 + SHEETS.length)).toEqual(SHEETS.map((n) => `mobile/${n}.css`));
});
