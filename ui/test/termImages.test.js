// Inline images (ui/src/termImages.js): the addon's memory caps and the PTY
// pixel size that keeps sixel at the right scale under tmux.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  IMAGE_PIXEL_LIMIT,
  IMAGE_STORAGE_MB,
  imageAddonOptions,
  ptyPixels,
} from "../src/termImages.js";

test("the caps are below the addon's defaults, and one largest image fits the store", () => {
  const o = imageAddonOptions();
  // Defaults are 2^24 px and 128 MB per terminal; a dozen shells at those
  // could pin 1.5 GB of the webview.
  expect(o.pixelLimit).toBe(IMAGE_PIXEL_LIMIT);
  expect(o.pixelLimit).toBeLessThan(2 ** 24);
  expect(o.storageLimit).toBe(IMAGE_STORAGE_MB);
  expect(o.storageLimit).toBeLessThan(128);
  // RGBA: an image the decoder accepts must not be evicted by its own
  // arrival.
  expect(o.storageLimit * 2 ** 20).toBeGreaterThanOrEqual(o.pixelLimit * 4);
  // A 16" Retina screenshot is the picture people actually paste.
  expect(3456 * 2234).toBeLessThanOrEqual(o.pixelLimit);
});

test("both protocols are on, and the size reports image tools probe with", () => {
  const o = imageAddonOptions();
  expect(o.sixelSupport).toBe(true);
  expect(o.iipSupport).toBe(true);
  expect(o.enableSizeReports).toBe(true);
});

test("each call is a fresh object, so the addon can't mutate a shared one", () => {
  expect(imageAddonOptions()).not.toBe(imageAddonOptions());
});

test("pixel size is the grid times the CSS cell, rounded", () => {
  expect(ptyPixels(80, 24, { width: 9, height: 18 })).toEqual({ pxWidth: 720, pxHeight: 432 });
  // Fractional cells (a 13px font at 125% scale) round once, on the total.
  expect(ptyPixels(100, 30, { width: 7.83, height: 16.5 })).toEqual({ pxWidth: 783, pxHeight: 495 });
});

test("an unknown cell size reports 0 x 0, never a guess", () => {
  for (const cell of [null, undefined, {}, { width: 0, height: 18 }, { width: 9, height: NaN },
    { width: -1, height: 18 }]) {
    expect(ptyPixels(80, 24, cell)).toEqual({ pxWidth: 0, pxHeight: 0 });
  }
  expect(ptyPixels(0, 24, { width: 9, height: 18 })).toEqual({ pxWidth: 0, pxHeight: 0 });
});

test("pixel size clamps to the winsize's u16 fields", () => {
  expect(ptyPixels(4000, 4000, { width: 20, height: 40 })).toEqual({
    pxWidth: 0xffff,
    pxHeight: 0xffff,
  });
});

test("the vendored addon is loaded after xterm, and its version is on record", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const at = (f) => html.indexOf(`src="vendor/xterm/${f}"`);
  expect(at("addon-image.js")).toBeGreaterThan(at("xterm.js"));
  expect(at("addon-image.js")).toBeLessThan(html.indexOf('src="src/main.js"'));
  const readme = readFileSync(new URL("../vendor/xterm/README.md", import.meta.url), "utf8");
  expect(readme).toMatch(/@xterm\/addon-image\s+\d+\.\d+\.\d+\s+->\s+addon-image\.js/);
});
