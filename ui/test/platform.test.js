// Pins ui/src/platform.js: which pages get the phone layout (html.mobile).
// index.html's inline <head> script applies the same rule before first paint.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { backendIsHereFor, mobileFromEnv } from "../src/platform.js";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("the app on an iPhone or Android is mobile; on a Mac it is not", () => {
  expect(mobileFromEnv({ userAgent: IPHONE, tauri: true })).toEqual({ mobile: true, ipad: false });
  expect(mobileFromEnv({ userAgent: ANDROID, tauri: true }).mobile).toBe(true);
  expect(mobileFromEnv({ userAgent: MAC, tauri: true })).toEqual({ mobile: false, ipad: false });
});

test("an iPad in desktop-class browsing says Macintosh but has touch", () => {
  expect(mobileFromEnv({ userAgent: MAC, tauri: true, touchPoints: 5 })).toEqual({ mobile: true, ipad: true });
});

test("the phone shell's own word wins over the user agent", () => {
  expect(mobileFromEnv({ userAgent: MAC, tauri: true, shell: "ios" }).mobile).toBe(true);
  expect(mobileFromEnv({ userAgent: MAC, tauri: true, shell: "ios", search: "?mobile=0" }).mobile).toBe(false);
});

test("a phone browser on th web keeps the desktop layout unless ?mobile=1", () => {
  expect(mobileFromEnv({ userAgent: IPHONE, tauri: false }).mobile).toBe(false);
  expect(mobileFromEnv({ userAgent: MAC, search: "?mobile=1" }).mobile).toBe(true);
  expect(mobileFromEnv({ userAgent: IPHONE, tauri: true, search: "?mobile=0" }).mobile).toBe(false);
});

test("index.html's pre-paint script applies the same rule", () => {
  const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const run = ({ userAgent, search = "", tauri = false, touchPoints = 0, shell = null }) => {
    const classes = new Set();
    const window = { __TAURI__: tauri ? {} : undefined, __TAURI_INTERNALS__: tauri ? {} : undefined, __HUT_MOBILE__: shell };
    const document = {
      documentElement: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c) } },
      querySelector: () => null,
    };
    const navigator = { userAgent, platform: "", maxTouchPoints: touchPoints };
    const location = { search };
    new Function("window", "document", "navigator", "location", script)(window, document, navigator, location);
    return classes;
  };
  for (const env of [
    { userAgent: IPHONE, tauri: true },
    { userAgent: ANDROID, tauri: true },
    { userAgent: MAC, tauri: true },
    { userAgent: MAC, tauri: true, touchPoints: 5 },
    { userAgent: IPHONE },
    { userAgent: MAC, search: "?mobile=1" },
    { userAgent: IPHONE, tauri: true, search: "?mobile=0" },
    { userAgent: MAC, tauri: true, shell: "ios" },
    { userAgent: MAC, tauri: true, shell: "ios", search: "?mobile=0" },
  ]) {
    const want = mobileFromEnv(env);
    const got = run(env);
    expect([env, got.has("mobile"), got.has("ipad")]).toEqual([env, want.mobile, want.ipad]);
  }
});

// "Show in Finder / File Manager" drives the backend machine's file manager,
// so it's offered only when that machine is the one in front of you.
test("the backend is here in the desktop app and over loopback, not across the LAN or on a phone", () => {
  expect(backendIsHereFor({ tauri: true })).toBe(true);
  for (const hostname of ["localhost", "127.0.0.1", "[::1]"]) expect(backendIsHereFor({ hostname })).toBe(true);
  for (const hostname of ["10.1.2.5", "build-box.local", "hut.test", "127.example.com", ""])
    expect(backendIsHereFor({ hostname })).toBe(false);
  expect(backendIsHereFor({ tauri: true, mobile: true })).toBe(false);
  expect(backendIsHereFor({ hostname: "localhost", mobile: true })).toBe(false);
});

// The same script paints html[data-glass] from the saved Reduce transparency
// setting before first paint, by settings.js glassMode's rule.
test("index.html's pre-paint script sets the glass mode from the saved setting", () => {
  const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
  const run = ({ pref, mq = false, os = null, blob, ua = MAC, platform = "MacIntel" }) => {
    const dataset = {};
    const classes = new Set();
    const store = {
      "termhut.ui.v1": blob ?? JSON.stringify(pref === undefined ? {} : { settings: { reduceTransparency: pref } }),
      "termhut.osReduceTransparency": os,
    };
    const localStorage = { getItem: (k) => store[k] ?? null };
    const matchMedia = () => ({ matches: mq });
    const window = { __TAURI__: {}, __TAURI_INTERNALS__: {}, matchMedia };
    const document = {
      documentElement: { dataset, classList: {
        add: (...c) => c.forEach((x) => classes.add(x)), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      } },
      querySelector: () => null,
    };
    const navigator = { userAgent: ua, platform, maxTouchPoints: 0 };
    new Function("window", "document", "navigator", "location", "localStorage", "matchMedia", script)(
      window, document, navigator, { search: "" }, localStorage, matchMedia);
    return dataset.glass;
  };
  expect(run({ pref: "on" })).toBe("solid");
  expect(run({ pref: "off", mq: true, os: "1" })).toBe("frost");
  expect(run({ pref: "system" })).toBe("frost");
  expect(run({ pref: "system", mq: true })).toBe("solid");
  expect(run({ pref: "system", os: "1" })).toBe("solid");
  expect(run({})).toBe("frost"); // never saved: the default, system
  // Off the Mac there is no desktop vibrancy to frost, so System is solid.
  const linux = { ua: "Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/605.1.15 (KHTML, like Gecko)", platform: "Linux aarch64" };
  expect(run({ ...linux })).toBe("solid");
  expect(run({ ...linux, pref: "system" })).toBe("solid");
  expect(run({ ...linux, pref: "off" })).toBe("frost");
  expect(run({ pref: "system", blob: "{corrupt" })).toBeUndefined(); // settings.js paints it at boot
});
