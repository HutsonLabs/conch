#!/usr/bin/env node
// Regenerate ui/themes/gogh.json — every Gogh terminal theme
// (https://github.com/Gogh-Co/Gogh, MIT) as one compact row each — from the
// Gogh commit pinned below. ui/src/themes.js turns a row into the app's full
// token set (fromGogh → fromSource); the Settings › Appearance picker
// lazy-loads the file the first time it opens, and nothing at startup does
// (the chosen theme's 19 colors are stored with the setting, themeSource).
//
//   node scripts/sync-gogh.mjs            # the pinned commit
//   node scripts/sync-gogh.mjs <commit>   # move the pin: then update GOGH_COMMIT
//
// A row is [name, "d"|"l", author, background, foreground, cursor,
// color_01 … color_16], colors as lower-case hex without the "#", sorted by
// name (case-insensitive) — the order the picker lists them in. The author is
// the name only (Gogh's author_name, else its author without the URL in
// parentheses): the cards' tooltips name it, and the URLs were a third of the
// file. ui/test/themes.test.js checks the file's shape and that the four
// Catppuccin rows themes.js embeds for the settings migration still match it.
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GOGH_COMMIT = "2fbe9bbf3715173fc6f477d4992b66f11afca2b1";

const commit = process.argv[2] ?? GOGH_COMMIT;
const url = `https://raw.githubusercontent.com/Gogh-Co/Gogh/${commit}/data/themes.json`;
const out = join(dirname(fileURLToPath(import.meta.url)), "../ui/themes/gogh.json");

const res = await fetch(url);
if (!res.ok) throw new Error(`sync-gogh: ${url}: HTTP ${res.status}`);
const themes = await res.json();

const hex = (name, key, v) => {
  const s = String(v ?? "").trim().replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(s)) throw new Error(`sync-gogh: ${name}: ${key} is not #rrggbb (${JSON.stringify(v)})`);
  return s;
};
const author = (t) => String(t.author_name || t.author || "").replace(/\s*\([^)]*\)/g, "").trim();

const rows = themes.map((t) => {
  if (t.variant !== "dark" && t.variant !== "light") throw new Error(`sync-gogh: ${t.name}: variant ${t.variant}`);
  return [
    t.name,
    t.variant === "light" ? "l" : "d",
    author(t),
    ...["background", "foreground", "cursor"].map((k) => hex(t.name, k, t[k])),
    ...Array.from({ length: 16 }, (_, i) => {
      const k = `color_${String(i + 1).padStart(2, "0")}`;
      return hex(t.name, k, t[k]);
    }),
  ];
});
rows.sort((a, b) => a[0].localeCompare(b[0], "en", { sensitivity: "base" }));

// One row per line: diffs between pins read theme by theme.
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n");

// The notice ships beside the data: Gogh's MIT licence (it is dual
// MIT/Apache-2.0; we take MIT), at the same commit.
const lic = await fetch(`https://raw.githubusercontent.com/Gogh-Co/Gogh/${commit}/LICENSE-MIT`);
if (!lic.ok) throw new Error(`sync-gogh: LICENSE-MIT: HTTP ${lic.status}`);
writeFileSync(join(dirname(out), "LICENSE"), await lic.text());
console.log(`sync-gogh: ${rows.length} themes from Gogh ${commit.slice(0, 12)} → ui/themes/gogh.json, LICENSE`);
