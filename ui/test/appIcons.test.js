// Settings › Appearance › App icon (ui/src/appIcons.js): the tiles' list
// matches the one Rust offers (src-tauri/src/app_icon.rs ICONS), every tile
// has its picture, and a stored value lights the tile Rust settles it to.
import { test, expect } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULTS } from "../src/settings.js";
import {
  APP_ICON_IDS, DEFAULT_APP_ICON, appIconArt, appIconChoosable, appIconPlatform, appIconName, appIconShown, appIconValue, restyles,
} from "../src/appIcons.js";

const UI = join(import.meta.dir, "..");

test("the twelve icons, Midnight first, the same list as app_icon.rs", () => {
  expect(APP_ICON_IDS).toHaveLength(12);
  expect(APP_ICON_IDS[0]).toBe(DEFAULT_APP_ICON);
  const rust = readFileSync(join(UI, "../src-tauri/src/app_icon.rs"), "utf8");
  const list = rust.match(/pub const ICONS: \[&str; 12\] = \[([^\]]*)\]/)[1];
  expect([...list.matchAll(/"([a-z]+)"/g)].map((m) => m[1])).toEqual(APP_ICON_IDS);
});

test("no picker outside the macOS and iOS apps (`th web` here)", () => {
  expect(appIconChoosable()).toBe(false);
});

test("the picker per platform: the Mac's Dock, the iPhone's and iPad's home screen, nowhere else", () => {
  const cl = (...names) => ({ contains: (c) => names.includes(c) });
  const tauri = { __TAURI__: {} };
  const ios = { __TAURI__: {}, __HUT_MOBILE__: "ios" };
  expect(appIconPlatform(tauri, cl("mac"))).toBe("mac");
  expect(appIconPlatform(ios, cl("mobile"))).toBe("ios");
  expect(appIconPlatform(ios, cl("ipad"))).toBe("ios");
  // Linux's app, `th web` (a Mac's browser too), a browser preview of the phone, Android.
  expect(appIconPlatform(tauri, cl("linux"))).toBe(null);
  expect(appIconPlatform({}, cl("mac"))).toBe(null);
  expect(appIconPlatform({}, cl("mobile"))).toBe(null);
  expect(appIconPlatform({ __TAURI__: {}, __HUT_MOBILE__: "android" }, cl("mobile"))).toBe(null);
  expect(appIconChoosable(ios, cl("mobile"))).toBe(true);
  expect(appIconChoosable(tauri, cl("linux"))).toBe(false);
});

test("the iOS app's icon config points at the full-bleed master", () => {
  const conf = JSON.parse(readFileSync(join(UI, "../src-tauri/tauri.ios.conf.json"), "utf8"));
  for (const p of conf.bundle.icon) expect(existsSync(join(UI, "../src-tauri", p))).toBe(true);
  expect(conf.bundle.icon).toEqual(["icons/conch/masters/midnight-ios-1024.png"]);
});

test("no icon left with the old `>_` artwork: the favicon and the maskable icon are the conch", () => {
  for (const f of ["favicon.svg", "icons/icon-full.svg"]) {
    const svg = readFileSync(join(UI, f), "utf8");
    expect(svg).not.toContain("polyline");
    expect(svg).toContain("#1e3a8a"); // Midnight's ground
  }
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
