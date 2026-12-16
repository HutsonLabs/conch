// Boot waits on each family's Regular face only (fontloader.js
// loadFacesRegularFirst): bold and italic load after it, and the terminals
// hear about it (onFontFacesLoaded) so they can drop glyphs drawn in a
// fallback.
import { expect, test } from "bun:test";
import { LATER_FACES, loadFacesRegularFirst, onFontFacesLoaded } from "../src/fontFaces.js";

test("Regular resolves before the other faces are even asked for", async () => {
  const asked = [];
  const pending = [];
  const load = (spec) => {
    asked.push(spec);
    return new Promise((r) => pending.push(r));
  };
  let heard = 0;
  const off = onFontFacesLoaded(() => heard++);
  const { regular, rest } = loadFacesRegularFirst(["Maple Mono NF"], load);
  expect(asked).toEqual(['16px "Maple Mono NF"']);
  pending.shift()();
  await regular;
  await Promise.resolve();
  await Promise.resolve();
  expect(asked.slice(1)).toEqual(LATER_FACES.map((f) => `${f}16px "Maple Mono NF"`));
  expect(heard).toBe(0);
  for (const r of pending.splice(0)) r();
  await rest;
  expect(heard).toBe(1);
  off();
});

test("a face that fails to load neither blocks boot nor the announcement", async () => {
  let heard = 0;
  const off = onFontFacesLoaded(() => heard++);
  const { regular, rest } = loadFacesRegularFirst(["A", 'B"q'], (spec) =>
    spec.startsWith("bold") ? Promise.reject(new Error("no")) : Promise.resolve([]),
  );
  await regular;
  await rest;
  expect(heard).toBe(1);
  off();
});

test("main.js and quick.js repaint the terminals when the faces land", () => {
  const src = (f) => require("node:fs").readFileSync(require("node:path").join(import.meta.dir, "../src", f), "utf8");
  expect(src("main.js")).toContain("onFontFacesLoaded(() => clearTermAtlases())");
  expect(src("quick.js")).toContain("onFontFacesLoaded(() => term.clearTextureAtlas())");
  expect(src("fontloader.js")).toContain('export { onFontFacesLoaded } from "./fontFaces.js"');
  expect(src("terminals.js")).toMatch(/export function clearTermAtlases\(\)[\s\S]{0,200}clearTextureAtlas/);
});
