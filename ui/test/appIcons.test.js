// Settings › Appearance › App icon (ui/src/appIcons.js): the tiles' list
// matches the one Rust offers (src-tauri/src/app_icon.rs ICONS), every tile
// has its picture, and a stored value lights the tile Rust settles it to.
import { test, expect } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULTS } from "../src/settings.js";
import {
  APP_ICON_IDS, DEFAULT_APP_ICON, appIconArt, appIconChoosable, appIconName, appIconShown, appIconValue, restyles,
} from "../src/appIcons.js";

const UI = join(import.meta.dir, "..");

test("the twelve icons, Midnight first, the same list as app_icon.rs", () => {
  expect(APP_ICON_IDS).toHaveLength(12);
  expect(APP_ICON_IDS[0]).toBe(DEFAULT_APP_ICON);
  const rust = readFileSync(join(UI, "../src-tauri/src/app_icon.rs"), "utf8");
  const list = rust.match(/pub const ICONS: \[&str; 12\] = \[([^\]]*)\]/)[1];
  expect([...list.matchAll(/"([a-z]+)"/g)].map((m) => m[1])).toEqual(APP_ICON_IDS);
});

test("no picker outside the macOS app (`th web` here)", () => {
  expect(appIconChoosable()).toBe(false);
});

test("every tile has its picture", () => {
  for (const id of APP_ICON_IDS) expect(existsSync(join(UI, appIconArt(id)))).toBe(true);
});

test("names are the ids capitalized", () => {
  expect(appIconName("midnight")).toBe("Midnight");
  expect(appIconName("driftwood")).toBe("Driftwood");
});

test("the default is stored as '' and an unknown id lights the default", () => {
  expect(DEFAULTS.appIcon).toBe("");
  expect(appIconValue("midnight")).toBe("");
  expect(appIconValue("coral")).toBe("coral");
  expect(appIconShown("")).toBe("midnight");
  expect(appIconShown("ember")).toBe("midnight");
  expect(appIconShown("kelp")).toBe("kelp");
});

test("Clear and Tinted restyle the Dock icon; Default and Dark don't", () => {
  expect(restyles("clear")).toBe(true);
  expect(restyles("tinted")).toBe(true);
  expect(restyles("regular")).toBe(false);
  expect(restyles("dark")).toBe(false);
  expect(restyles(null)).toBe(false);
});
