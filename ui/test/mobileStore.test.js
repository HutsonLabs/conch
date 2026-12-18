// Pins ui/src/mobileStore.js's device-local store (design/plans/iphone-redesign.md
// §3, "Store keys up front"): a generic storeGet / storeSet over localStorage,
// and the keys every screen slice needs named once here, each with an empty
// default, so no two slices share an edit to mobileStore.js.
import { test, expect, beforeAll, beforeEach } from "bun:test";

const mem = new Map();
let store;

beforeAll(async () => {
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  store = await import("../src/mobileStore.js");
});

beforeEach(() => mem.clear());

test("storeSet then storeGet round-trips a value through JSON", () => {
  store.storeSet("someKey", { a: [1, 2], b: "x" });
  expect(store.storeGet("someKey")).toEqual({ a: [1, 2], b: "x" });
  store.storeSet("someKey", 7);
  expect(store.storeGet("someKey")).toBe(7);
});

test("keys live under hut.mobile., like the nav and the tab names", () => {
  store.storeSet("searchRecents", ["fix"]);
  expect(JSON.parse(mem.get("hut.mobile.searchRecents"))).toEqual(["fix"]);
});

test("the named keys are exported, one per screen's need", () => {
  expect(Object.keys(store.STORE_KEYS).sort()).toEqual(
    ["dpadSpot", "dpadTucked", "nowServerFilter", "projectSeg", "reviewFolds", "searchOpened", "searchRecents"],
  );
  for (const [name, key] of Object.entries(store.STORE_KEYS)) expect(key).toBe(name);
});

test("each named key reads its empty default when nothing is stored", () => {
  expect(store.storeGet(store.STORE_KEYS.searchRecents)).toEqual([]);
  expect(store.storeGet(store.STORE_KEYS.searchOpened)).toEqual([]);
  expect(store.storeGet(store.STORE_KEYS.nowServerFilter)).toBeNull();
  expect(store.storeGet(store.STORE_KEYS.reviewFolds)).toEqual({});
  expect(store.storeGet(store.STORE_KEYS.dpadSpot)).toEqual({ portrait: null, landscape: null });
  expect(store.storeGet(store.STORE_KEYS.dpadTucked)).toBeNull();
  expect(store.storeGet(store.STORE_KEYS.projectSeg)).toBeNull();
});

test("a default is a fresh copy: mutating what was read doesn't change the next read", () => {
  store.storeGet("reviewFolds").x = true;
  store.storeGet("searchRecents").push("a");
  store.storeGet("dpadSpot").portrait = "low-left";
  expect(store.storeGet("reviewFolds")).toEqual({});
  expect(store.storeGet("searchRecents")).toEqual([]);
  expect(store.storeGet("dpadSpot")).toEqual({ portrait: null, landscape: null });
});

test("an unnamed key with nothing stored reads null; unreadable JSON reads the default", () => {
  expect(store.storeGet("nothingHere")).toBeNull();
  mem.set("hut.mobile.searchRecents", "{not json");
  expect(store.storeGet("searchRecents")).toEqual([]);
});

test("storing null clears back to the default", () => {
  store.storeSet("dpadTucked", "left");
  expect(store.storeGet("dpadTucked")).toBe("left");
  store.storeSet("dpadTucked", null);
  expect(store.storeGet("dpadTucked")).toBeNull();
});

test("a storage that throws on write loses the value quietly", () => {
  const saved = globalThis.localStorage.setItem;
  globalThis.localStorage.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  try {
    expect(() => store.storeSet("searchRecents", ["x"])).not.toThrow();
  } finally {
    globalThis.localStorage.setItem = saved;
  }
  expect(store.storeGet("searchRecents")).toEqual([]);
});

test("searchOpened keeps what Search stored under its key before it was named", () => {
  const opened = [{ kind: "project", key: "p1", at: 1 }];
  mem.set("hut.mobile.searchOpened", JSON.stringify(opened));
  expect(store.storeGet(store.STORE_KEYS.searchOpened)).toEqual(opened);
});
