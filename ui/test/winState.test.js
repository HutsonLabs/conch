// Pins multi-window uistate (ui/src/winState.js): each window keeps its own
// layout, the preferences are one set, and a save from one window can never
// undo a preference another window just changed — the lost-update bug the
// first New Window attempt shipped with.
import { test, expect } from "bun:test";
import {
  KEY, winOf, blobKey, blobKeyForLabel, labelForBlobKey, compose, mainBlob, extraBlob,
  sharedWrite, ownBlobIsCurrent, refreshShared, diffKeys, retirer, staleBlobKeys,
} from "../src/winState.js";

test("window ids come from the init script, else ?win=, and only as short tokens", () => {
  expect(winOf(undefined, "")).toBe(null);
  expect(winOf(3, "")).toBe("3");
  expect(winOf(undefined, "?win=ab12")).toBe("ab12");
  expect(winOf(2, "?win=zz")).toBe("2");
  expect(winOf(undefined, "?win=../x")).toBe(null);
  expect(winOf(undefined, "?win=")).toBe(null);
});

test("blob keys: main keeps its old key, win-<n> gets its own, both directions", () => {
  expect(blobKey(null)).toBe(KEY);
  expect(blobKey("2")).toBe(`${KEY}.win2`);
  expect(blobKeyForLabel("main")).toBe(KEY);
  expect(blobKeyForLabel("win-5")).toBe(`${KEY}.win5`);
  expect(blobKeyForLabel("other")).toBe(null);
  expect(labelForBlobKey(`${KEY}.win5`)).toBe("win-5");
  expect(labelForBlobKey(KEY)).toBe("main");
  expect(labelForBlobKey("termhut.ui.v1.winab")).toBe(null);
});

test("an extra window reads its layout from its blob and the preferences from main's", () => {
  const own = { termSplits: { "/a": [1] }, settings: { theme: "stale" }, __born: "1" };
  const first = { termSplits: { "/m": [2] }, settings: { theme: "latte" } };
  expect(compose(own, first)).toEqual({ termSplits: { "/a": [1] }, settings: { theme: "latte" } });
  // Absent in main's means absent: no stale private copy leaks through.
  expect(compose(own, {})).toEqual({ termSplits: { "/a": [1] } });
});

test("main's save keeps a shared key another window wrote since main last read it", () => {
  const cache = { layout: { x: 1 }, settings: { theme: "mocha" } }; // main's stale view
  const stored = { layout: { x: 0 }, settings: { theme: "latte" } }; // win-2 picked latte
  const out = mainBlob(stored, cache, { layout: { x: 1 } });
  expect(out).toEqual({ layout: { x: 1 }, settings: { theme: "latte" } });
  // A patch that does set a shared key writes it.
  expect(mainBlob(stored, cache, { settings: { theme: "frappe" } }).settings).toEqual({ theme: "frappe" });
});

test("an extra window writes only its own layout, and only the shared keys it patched", () => {
  const cache = { termSplits: { "/a": [1] }, settings: { theme: "stale" }, paletteRecent: ["x"] };
  expect(extraBlob(cache, "9")).toEqual({ termSplits: { "/a": [1] }, __born: "9" });
  expect(extraBlob(cache, null)).toEqual({ termSplits: { "/a": [1] } });
  const stored = { layout: 1, settings: { theme: "latte" }, paletteRecent: ["y"] };
  expect(sharedWrite(stored, { termSplits: {} })).toEqual(stored);
  expect(sharedWrite(stored, { paletteRecent: ["z"] })).toEqual({ ...stored, paletteRecent: ["z"] });
});

test("a blob another webview wrote under the same number is not this window's", () => {
  expect(ownBlobIsCurrent({ __born: "5" }, "5")).toBe(true);
  expect(ownBlobIsCurrent({ __born: "4" }, "5")).toBe(false);
  expect(ownBlobIsCurrent({ termSplits: {} }, "5")).toBe(false);
  expect(ownBlobIsCurrent({ termSplits: {} }, null)).toBe(true); // a browser tab
});

test("storage events refresh only shared keys, and report only real changes", () => {
  const cache = { layout: 1, settings: { theme: "mocha" }, paletteRecent: ["a"] };
  const same = refreshShared(cache, { layout: 9, settings: { theme: "mocha" }, paletteRecent: ["a"] });
  expect(same.changed).toEqual([]);
  const { cache: next, changed } = refreshShared(cache, { settings: { theme: "latte" } });
  expect(changed.sort()).toEqual(["paletteRecent", "settings"]);
  expect(next).toEqual({ layout: 1, settings: { theme: "latte" } });
});

test("settings diff names exactly the moved preferences", () => {
  expect(diffKeys({ theme: "a", size: 12 }, { theme: "b", size: 12 })).toEqual({ theme: "b" });
  expect(diffKeys({ fonts: ["x"] }, { fonts: ["x"] })).toEqual({});
});

test("one survivor retires a closed window: main if open, else the lowest number", () => {
  expect(retirer(["win-3", "main", "win-2"])).toBe("main");
  expect(retirer(["win-10", "win-3"])).toBe("win-3");
  expect(retirer([])).toBe(null);
});

test("stale blobs are the closed windows', never main's or an open one's", () => {
  const keys = [KEY, `${KEY}.win2`, `${KEY}.win3`, "other", `${KEY}.winab`];
  expect(staleBlobKeys(keys, ["main", "win-2"])).toEqual([`${KEY}.win3`]);
  expect(staleBlobKeys(keys, [])).toEqual([`${KEY}.win2`, `${KEY}.win3`]);
});
