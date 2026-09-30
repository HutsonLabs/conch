// ui/vendor/excali: the excali-rust release the drawing editor loads
// (excalidrawEditor.js). It is written by scripts/vendor-excali.sh and nothing
// else, so what is pinned here is that the directory is exactly what that
// script produced — every file listed in SHA256SUMS with its hash, nothing
// unlisted — and that it is the module term.hut expects: an ES module with
// init and defineExcaliEditor, its wasm beside it, and every font face the
// manifest names present with a licence in its directory.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const DIR = join(import.meta.dir, "..", "vendor", "excali");

const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  return statSync(p).isDirectory() ? walk(p) : [relative(DIR, p)];
});

const sums = () => new Map(readFileSync(join(DIR, "SHA256SUMS"), "utf8")
  .trim().split("\n").map((l) => {
    const m = /^([0-9a-f]{64}) {2}(.+)$/.exec(l);
    if (!m) throw new Error(`SHA256SUMS: bad line ${JSON.stringify(l)}`);
    return [m[2], m[1]];
  }));

test("the release records where it was built from", () => {
  const src = JSON.parse(readFileSync(join(DIR, "SOURCE.json"), "utf8"));
  expect(src.repository).toBe("https://github.com/HutsonLabs/excali-rust");
  expect(src.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(src.version).toMatch(/^\d+\.\d+\.\d+$/);
  expect(src.build).toBe("scripts/web/build.sh");
  // The CJK fallback, and only it, stays out (vendor-excali.sh says why).
  expect(src.omitted).toEqual(["fonts/Xiaolai"]);
});

test("the vendored release stays in the dmg's class", () => {
  // PRODUCT.md: ~5.4 MB and should stay there. The wasm compresses to about
  // 1.47 MB (0.85 MB at 26.9.1; 26.9.3 brought the styles panel, the link
  // editor and the shortcut actions, 4.76 MB on disk); the fonts are woff2
  // already. A release past this budget is a decision, not a vendor bump.
  const size = walk(DIR).reduce((n, f) => n + statSync(join(DIR, f)).size, 0);
  expect(size).toBeLessThan(5_000_000);
});

test("every file is the one vendor-excali.sh wrote, and nothing else is there", () => {
  const listed = sums();
  const present = walk(DIR).filter((f) => f !== "SHA256SUMS").sort();
  expect(present).toEqual([...listed.keys()].sort());
  for (const [file, want] of listed) {
    const got = createHash("sha256").update(readFileSync(join(DIR, file))).digest("hex");
    expect(`${file} ${got}`).toBe(`${file} ${want}`);
  }
});

test("the module is a plain ES module with its wasm beside it", () => {
  const js = readFileSync(join(DIR, "excali_editor.js"), "utf8");
  // Booleans, not the text: a failure should not print 64 KB of glue.
  expect(js.includes("__wbg_init as default")).toBe(true);
  expect(js.includes("export function defineExcaliEditor()")).toBe(true);
  // No bare specifiers: the frontend has no resolver (PRODUCT.md).
  expect(/^\s*import\s[^;]*from\s+["'][^./]/m.test(js)).toBe(false);
  const wasm = readFileSync(join(DIR, "excali_editor_bg.wasm"));
  expect([...wasm.subarray(0, 4)]).toEqual([0x00, 0x61, 0x73, 0x6d]);
  expect(existsSync(join(DIR, "excali.css"))).toBe(true);
  expect(existsSync(join(DIR, "LICENSE"))).toBe(true);
});

test("every font face the manifest names ships, with its licence, but the omitted", () => {
  const fonts = join(DIR, "fonts");
  const omitted = JSON.parse(readFileSync(join(DIR, "SOURCE.json"), "utf8")).omitted
    .map((o) => o.replace(/^fonts\//, "") + "/");
  const manifest = JSON.parse(readFileSync(join(fonts, "manifest.json"), "utf8"));
  const files = new Set();
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (k === "file" && typeof x === "string") files.add(x);
        else collect(x);
      }
    }
  };
  // Faces (families, ui), licence files and the substituted builds all
  // name their file under "file".
  collect(manifest);
  expect(files.size).toBeGreaterThan(10);
  const shipped = [...files].filter((f) => !omitted.some((o) => f.startsWith(o)));
  // Excalifont is the default family (upstream DEFAULT_FONT_FAMILY).
  expect(shipped.some((f) => f.startsWith("Excalifont/"))).toBe(true);
  for (const f of shipped) expect(`${f} ${existsSync(join(fonts, f))}`).toBe(`${f} true`);
  for (const o of omitted) expect(existsSync(join(fonts, o))).toBe(false);
  for (const f of shipped) {
    if (!/\.(woff2|ttf|otf)$/.test(f)) continue;
    const dir = join(fonts, dirname(f));
    expect(readdirSync(dir).some((n) => /licen[cs]e|ofl|copying/i.test(n))).toBe(true);
  }
});
