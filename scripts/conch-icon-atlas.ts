#!/usr/bin/env bun
// Writes design/conch-icon-atlas.html: every inline icon the desktop and phone
// UI draw, numbered, with where it lives, so replacements can be mapped by
// #number. Run it again whenever ui/ gains or loses an icon:
//
//   bun scripts/conch-icon-atlas.ts
//
// Where the icons come from:
//   * ui/index.html's static chrome: each literal <svg> in the markup, labelled
//     by the element that holds it (its id, title, aria-label).
//   * ui/src/*.js: each module's top-level values, evaluated (imports and the
//     DOM stubbed out), so icons built by helpers (svg(…), kit(…), stroked(…))
//     appear as the app paints them. A value is an icon if it is SVG markup, or
//     an object of them (one or two levels), or bare <path> fragments that the
//     module's own svg helper wraps. Labels are the names (ICON.zoomOut).
//   * Stylesheets (ui/*.css, ui/src/*.css, ui/mobile/*.css, ui/index.html): SVG data URIs (url("data:image/svg+xml…")).
//   * Literal <svg> left in a module that no top-level value accounts for (one
//     built inside a function) is listed from its source text.
// The sets are named from their markup: Tabler's 24-grid bounding path
// (M0 0h24v24H0z), Codicons' 16 grid, Phosphor's 256 grid, Claude's mark
// (256 × 161). The rest carry no mark of their set: most are Tabler paths
// without its bounding box, or drawn here in Tabler's weight.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const UI = join(REPO, "ui");
const OUT = join(REPO, "design", "conch-icon-atlas.html");

type Icon = { svg: string; where: string; label: string };
type Section = { title: string; icons: Icon[] };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const lineAt = (src: string, i: number) => src.slice(0, i).split("\n").length;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/* ---- ui/index.html ---- */

function htmlIcons(): Icon[] {
  const src = readFileSync(join(UI, "index.html"), "utf8");
  const out: Icon[] = [];
  const body = src.indexOf("<body");
  for (const m of src.matchAll(/<svg\b[\s\S]*?<\/svg>/g)) {
    if (m.index! < body) continue;
    const before = src.slice(0, m.index);
    // The holder: the nearest opening tag before the svg that names itself.
    const tags = [...before.matchAll(/<(button|a|span|div|label|summary|li|i)\b[^>]*>/g)].reverse();
    const named = tags.find((t) => /\b(id|title|aria-label|data-\w+)=/.test(t[0])) ?? tags[0];
    out.push({ svg: m[0], where: `ui/index.html:${lineAt(src, m.index!)}`, label: named ? norm(named[0]) : "" });
  }
  return out;
}

/* ---- data URIs ---- */

function dataUris(file: string): Icon[] {
  const src = readFileSync(join(REPO, file), "utf8");
  const out: Icon[] = [];
  for (const m of src.matchAll(/url\((['"]?)data:image\/svg\+xml(?:;utf8)?,([\s\S]*?)\1\)/g)) {
    let svg = m[2];
    try {
      svg = decodeURIComponent(svg);
    } catch {}
    svg = svg.replace(/stroke="black"/g, 'stroke="currentColor"').replace(/fill="black"/g, 'fill="currentColor"');
    const before = src.slice(0, m.index);
    const prop = before.match(/([\w-]+)\s*:\s*$/)?.[1] ?? "";
    out.push({ svg, where: `${file}:${lineAt(src, m.index!)}`, label: prop ? `${prop}: url(data:…)` : "url(data:…)" });
  }
  return out;
}

/* ---- ui/src modules, evaluated ---- */

// Anything: every property, call and `new` is another stub, so module-level
// setup that touches the DOM or an import runs through without effect.
function stub(): any {
  const f = function () {};
  const p: any = new Proxy(f, {
    get: (_t, k) => {
      if (k === Symbol.toPrimitive) return () => "";
      if (k === Symbol.iterator) return function* () {};
      if (k === "prototype") return f.prototype;
      return p;
    },
    apply: () => p,
    construct: () => p,
    has: () => true,
  });
  return p;
}

const GLOBALS = [
  "document", "window", "localStorage", "sessionStorage", "navigator", "location", "matchMedia",
  "requestAnimationFrame", "cancelAnimationFrame", "customElements", "HTMLElement", "Element", "Node",
  "MutationObserver", "ResizeObserver", "IntersectionObserver", "CSS", "getComputedStyle", "addEventListener",
  "removeEventListener", "fetch", "WebSocket", "Worker", "Image", "Audio", "indexedDB", "screen", "history",
  "__TAURI__", "__TAURI_INTERNALS__", "Notification", "visualViewport", "devicePixelRatio",
];

function evaluate(src: string): Record<string, unknown> {
  const bound = new Set<string>();
  let code = src.replace(/^import\s+([\s\S]*?)\s+from\s*["'][^"']+["'];?/gm, (_m, spec: string) => {
    spec = spec.trim();
    const add = (n: string) => n && bound.add(n.trim());
    const ns = spec.match(/\*\s+as\s+(\w+)/);
    if (ns) add(ns[1]);
    const def = spec.match(/^(\w+)/);
    if (def) add(def[1]);
    const named = spec.match(/\{([\s\S]*)\}/);
    if (named) for (const part of named[1].split(",")) add(part.split(/\s+as\s+/).pop()!.trim());
    return "";
  });
  code = code.replace(/^import\s*["'][^"']+["'];?/gm, "");
  code = code.replace(/^export\s+default\s+/gm, "var __default = ");
  code = code.replace(/^export\s*\{[\s\S]*?\}(\s*from\s*["'][^"']+["'])?;?/gm, "");
  code = code.replace(/^export\s+/gm, "");
  // Top-level const/let as var, so what ran before a throw is still there.
  code = code.replace(/^(const|let)\s/gm, "var ");
  code = code.replace(/\bimport\.meta\b/g, "({})").replace(/\bimport\(/g, "(async()=>({}))(");
  const names = new Set<string>();
  for (const m of code.matchAll(/^(?:async\s+)?(?:var|function\*?|class)\s+(\w+)/gm)) names.add(m[1]);
  const params = [...new Set([...bound, ...GLOBALS])].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
  const grab = [...names].map((n) => `try{__o[${JSON.stringify(n)}]=${n}}catch{}`).join(";");
  let fn: Function;
  try {
    fn = new Function(...params, `var __o={};try{\n${code}\n}catch(e){__o.__error=e}\n${grab};return __o;`);
  } catch (e) {
    return { __error: e };
  }
  try {
    return fn(...params.map(() => stub()));
  } catch (e) {
    return { __error: e };
  }
}

const DRAWS = /<(path|circle|rect|line|polyline|polygon|ellipse)\b/;
const isSvg = (v: unknown): v is string => typeof v === "string" && /<svg\b/.test(v) && /<\/svg>/.test(v);
const isFragment = (v: unknown): v is string =>
  typeof v === "string" && !/<svg\b/.test(v) && /^\s*<(path|circle|rect|g|line|polyline|polygon|ellipse)\b/.test(v);
const isPlain = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

// The line a name (or NAME.key) is defined on.
function defLine(src: string, path: string[]): number {
  const lines = src.split("\n");
  let from = lines.findIndex((l) => new RegExp(`^(?:export\\s+)?(?:const|let|var|function)\\s+${path[0]}\\b`).test(l));
  if (from < 0) return 0;
  for (const key of path.slice(1)) {
    const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const at = lines.findIndex((l, i) => i > from && new RegExp(`^\\s*(?:["']${k}["']|${k})\\s*:`).test(l));
    if (at < 0) break;
    from = at;
  }
  return from + 1;
}

function moduleIcons(file: string): Icon[] {
  const src = readFileSync(join(UI, "src", file), "utf8");
  if (!/<svg\b/.test(src)) return [];
  const vals = evaluate(src);
  if (vals.__error && process.env.ATLAS_DEBUG) console.error(file, vals.__error);
  delete vals.__error;
  // The module's own wrapper for bare fragments: a function that returns svg markup.
  const wrap = Object.values(vals).find((v): v is (s: string) => string => {
    if (typeof v !== "function" || !/<svg\b/.test(String(v))) return false;
    try {
      const r = (v as any)('<path d="M0 0"/>');
      return isSvg(r) && r.includes('<path d="M0 0"/>');
    } catch {
      return false;
    }
  });
  const out: (Icon & { line: number })[] = [];
  const add = (svg: string, path: string[], label = path.join(".")) => {
    const line = defLine(src, path);
    out.push({ svg, where: `ui/src/${file}:${line}`, label, line });
  };
  const walk = (v: unknown, path: string[], depth: number) => {
    if (isSvg(v)) return add(v, path);
    if (isFragment(v) && wrap && path.length > 1) return add(wrap(v), path);
    if (isPlain(v) && depth < 3) for (const [k, x] of Object.entries(v)) walk(x, [...path, k], depth + 1);
  };
  for (const [name, v] of Object.entries(vals)) {
    if (typeof v === "function" && v !== wrap && /<svg\b/.test(String(v))) {
      // A function that draws (chevronSvg(open)): what it draws for each answer.
      const drawn = new Map<string, string>();
      for (const args of v.length ? [[false], [true]] : [[]]) {
        try {
          const r = (v as any)(...args);
          if (isSvg(r) && DRAWS.test(r) && !/undefined|\[object/.test(r) && ![...drawn.values()].includes(r))
            drawn.set(`${name}(${args.join("")})`, r);
        } catch {}
      }
      for (const [label, svg] of drawn) add(svg, [name], label);
      continue;
    }
    walk(v, [name], 0);
  }

  // Literal <svg> the values above don't account for: built inside a function.
  const seen = new Set(out.map((i) => norm(i.svg)));
  const lits = [...src.matchAll(/<svg\b/g)];
  for (const m of lits) {
    const line = lineAt(src, m.index!);
    // Already covered if an evaluated icon's definition contains this line.
    const tail = src.slice(m.index!);
    const end = tail.indexOf("</svg>");
    if (end < 0) continue;
    const raw = tail.slice(0, end + 6);
    // Only string pieces joined by + (no names, no interpolations): else it's
    // built from something this scan can't see, and the values above have it.
    const q = src[m.index! - 1];
    if (!["'", '"', "`"].includes(q)) continue;
    const residue = (q + raw + q).replace(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g, "");
    if (!/^[\s+]*$/.test(residue) || raw.includes("${")) continue;
    const svg = raw
      .replace(/['"`]\s*\+\s*\n?\s*['"`]/g, "")
      .replace(/\$\{[^}]*\}/g, "")
      .replace(/\\"/g, '"');
    if (/\$\{|['"`]\s*\+/.test(svg) || !/<\/svg>$/.test(svg)) continue;
    if (seen.has(norm(svg))) continue;
    if (out.some((i) => i.line && i.line <= line && line <= i.line + 3)) continue;
    // The helper templates themselves (no drawing inside) aren't icons.
    if (!DRAWS.test(svg)) continue;
    const fnName = src.slice(0, m.index).match(/(?:function\s+(\w+)|(\w+)\s*=\s*(?:\([^)]*\)|\w+)\s*=>)[^]*$/)?.slice(1).find(Boolean);
    out.push({ svg, where: `ui/src/${file}:${line}`, label: fnName ? `in ${fnName}()` : "inline", line });
    seen.add(norm(svg));
  }
  return out.sort((a, b) => a.line - b.line).map(({ line, ...i }) => i);
}

/* ---- the sets ---- */

const SETS = {
  tabler: { name: "Tabler", color: "var(--ctp-blue)" },
  codicons: { name: "Codicons", color: "var(--ctp-yellow)" },
  phosphor: { name: "Phosphor", color: "var(--ctp-mauve)" },
  brand: { name: "Claude mark", color: "#d97757" },
  other: { name: "Unmarked (Tabler-weight paths, or drawn here)", color: "var(--ctp-green)" },
} as const;
type SetKey = keyof typeof SETS;

function setOf(svg: string): SetKey {
  const vb = svg.match(/viewBox="([^"]+)"/)?.[1]?.trim() ?? "";
  if (vb === "0 0 256 161") return "brand";
  if (/M0 0h24v24H0z/.test(svg)) return "tabler";
  if (vb === "0 0 16 16") return "codicons";
  if (vb === "0 0 256 256") return "phosphor";
  return "other";
}

/* ---- the page ---- */

const sections: Section[] = [{ title: "ui/index.html: the static chrome (titlebar, sidebars, git panel, panes)", icons: htmlIcons() }];
const cssIn = (dir: string) => readdirSync(join(UI, dir)).filter((f) => f.endsWith(".css")).sort().map((f) => join("ui", dir, f));
const css = ["ui/index.html", ...cssIn("."), ...cssIn("src"), ...cssIn("mobile")].flatMap(dataUris);
if (css.length) sections.push({ title: "Stylesheets: SVG data URIs", icons: css });
for (const f of readdirSync(join(UI, "src")).filter((f) => f.endsWith(".js")).sort()) {
  const icons = moduleIcons(f);
  if (icons.length) sections.push({ title: `ui/src/${f}`, icons });
}

const total = sections.reduce((n, s) => n + s.icons.length, 0);
const counts = new Map<SetKey, number>();
for (const s of sections) for (const i of s.icons) counts.set(setOf(i.svg), (counts.get(setOf(i.svg)) ?? 0) + 1);

let n = 0;
const card = (i: Icon) => {
  const set = SETS[setOf(i.svg)];
  n++;
  return (
    `<div class=card id=i${n}><div class=pv><div class=sw>${i.svg}</div><div class="sw sm">${i.svg}</div></div>` +
    `<div class=meta><div class=id>#${n}</div><div class=where>${esc(i.where)}</div><div class=label>${esc(i.label)}</div></div>` +
    `<div class=dot title="${set.name}" style="background:${set.color}"></div></div>`
  );
};

const page = `<!doctype html><meta charset=utf-8><meta name=color-scheme content=dark><title>Conch — UI icon atlas</title>
<link rel=stylesheet href="/app/typefaces/typefaces.css">
<!-- Written by scripts/conch-icon-atlas.ts from ui/ (bun scripts/conch-icon-atlas.ts); edit the script, not this file. -->
<style>
:root{color-scheme:dark;
  /* ui/index.html :root, the Default palette */
  --ctp-red:hsl(0,60%,68%);--ctp-peach:hsl(21,63%,68%);--ctp-yellow:hsl(45,65%,68%);--ctp-green:hsl(120,35%,65%);
  --ctp-blue:hsl(215,65%,70%);--ctp-mauve:hsl(265,45%,72%);--ctp-text:hsl(0,0%,88%);--ctp-subtext1:hsl(0,0%,74%);
  --ctp-subtext0:hsl(0,0%,65%);--ctp-overlay1:hsl(0,0%,48%);--ctp-surface1:hsl(0,0%,24%);--ctp-surface0:hsl(0,0%,18%);
  --ctp-base:hsl(0,0%,12%);--ctp-mantle:hsl(0,0%,10%);--ctp-crust:hsl(0,0%,8%);
  --bg:var(--ctp-base);--bg-alt:var(--ctp-mantle);--bg-alt-2:var(--ctp-crust);--surface:var(--ctp-surface0);
  --border:var(--ctp-surface1);--text:var(--ctp-text);--subtext:var(--ctp-subtext1);--accent:#b297d8;
  --font-mono:"Maple Mono NF","SF Mono",Menlo,monospace;--font-ui:"Oak Sans",-apple-system,BlinkMacSystemFont,sans-serif}
body{font:13px/1.45 var(--font-ui);margin:0;padding:28px 32px 48px;background:var(--bg-alt);color:var(--text)}
h1{margin:0 0 4px;font-size:22px;font-weight:650;letter-spacing:-.01em}
.sub{margin:0;color:var(--subtext);max-width:72ch}.sub code{font:12px var(--font-mono);color:var(--text)}
h2{margin:30px 0 10px;font:600 12px var(--font-mono);color:var(--subtext);border-bottom:1px solid var(--border);padding-bottom:6px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px}
.card{position:relative;background:var(--bg);border:1px solid var(--border);border-radius:10px;padding:10px 10px 34px;display:flex;gap:10px}
.card:target{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent)}
.pv{display:flex;gap:4px;flex:none;align-items:flex-start}
.sw{width:48px;height:48px;border-radius:8px;display:flex;align-items:center;justify-content:center;background:var(--bg-alt-2);color:var(--text);border:1px solid var(--border)}
.sw svg{width:24px;height:24px}.sw.sm{width:28px;height:28px;border-radius:6px}.sw.sm svg{width:14px;height:14px}
.meta{min-width:0}.id{font-weight:700;color:var(--accent)}
.where{font:11px var(--font-mono);color:var(--subtext);word-break:break-all}
.label{font:11px var(--font-mono);color:var(--text);white-space:pre-wrap;word-break:break-word;margin-top:4px}
.dot{position:absolute;left:10px;bottom:10px;width:14px;height:14px;border-radius:50%}
.legend{display:flex;flex-wrap:wrap;gap:18px;align-items:center;margin:16px 0 4px;padding:10px 14px;background:var(--bg);border:1px solid var(--border);border-radius:10px;width:max-content;max-width:100%}
.legend span{display:flex;align-items:center;gap:6px;color:var(--subtext)}.legend i{width:14px;height:14px;border-radius:50%;display:inline-block}
</style>
<h1>Conch UI icon atlas</h1>
<p class=sub>${total} icons the desktop and phone UI draw inline, read from <code>ui/</code> by <code>scripts/conch-icon-atlas.ts</code>. Map replacements by <b>#number</b> (each card is <code>#i&lt;n&gt;</code>). Each is shown at 24px and 14px on the Default dark theme. File-type icons (the vendored Catppuccin set, <code>ui/vendor/catppuccin-icons</code>) and the app icon (<a href="/conch-appicon.html" style="color:var(--accent)">conch-appicon.html</a>) are not listed.</p>
<div class=legend>${(Object.keys(SETS) as SetKey[])
  .filter((k) => counts.get(k))
  .map((k) => `<span><i style="background:${SETS[k].color}"></i>${SETS[k].name} (${counts.get(k)})</span>`)
  .join("")}</div>
${sections.map((s) => `<h2>${esc(s.title)}</h2><div class=grid>\n${s.icons.map(card).join("\n")}\n</div>`).join("\n")}
`;

writeFileSync(OUT, page);
console.log(`${OUT}: ${total} icons in ${sections.length} sections`);
