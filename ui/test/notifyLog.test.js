// The bell's log (src/notifyLog.js): what a toast leaves behind, the badge,
// and dismissing.
import { test, expect } from "bun:test";
import { LOG_MAX, addEntry, ageLabel, badgeOf, clearAll, dismiss, emptyLog, markAllRead } from "../src/notifyLog.js";

const add = (log, message, kind, at = 1000) => addEntry(log, { message, kind, at });

test("entries are newest first and start unread", () => {
  let log = add(add(emptyLog(), "one", "ok"), "two", "err");
  expect(log.entries.map((e) => e.message)).toEqual(["two", "one"]);
  expect(log.entries.every((e) => !e.read)).toBe(true);
});

test("a repeat of the newest folds into it with a count", () => {
  let log = add(emptyLog(), "Push failed", "err", 1);
  log = markAllRead(log);
  log = add(log, "Push failed", "err", 5);
  expect(log.entries).toHaveLength(1);
  expect(log.entries[0]).toMatchObject({ count: 2, at: 5, read: false });
  // Same text, other kind — a new entry.
  log = add(log, "Push failed", "info");
  expect(log.entries).toHaveLength(2);
});

test("entries merge by key wherever they are, taking the newest text", () => {
  let log = addEntry(emptyLog(), { message: "Lost connection to box", kind: "err", key: "lost:box", at: 1 });
  log = add(log, "Pushed main", "ok", 2);
  log = addEntry(log, { message: "Lost connection to box (again)", kind: "err", key: "lost:box", at: 3 });
  expect(log.entries.map((e) => e.message)).toEqual(["Lost connection to box (again)", "Pushed main"]);
  expect(log.entries[0]).toMatchObject({ count: 2, at: 3, key: "lost:box" });
  // An older repeat without a key folds too, not only the newest.
  log = add(log, "Pushed main", "ok", 4);
  expect(log.entries).toHaveLength(2);
  expect(log.entries[0]).toMatchObject({ message: "Pushed main", count: 2 });
});

test("the log keeps the newest LOG_MAX", () => {
  let log = emptyLog();
  for (let i = 0; i < LOG_MAX + 5; i++) log = add(log, `m${i}`);
  expect(log.entries).toHaveLength(LOG_MAX);
  expect(log.entries[0].message).toBe(`m${LOG_MAX + 4}`);
});

test("dismiss takes one, clearAll takes all", () => {
  let log = add(add(emptyLog(), "a"), "b");
  log = dismiss(log, log.entries[0].id);
  expect(log.entries.map((e) => e.message)).toEqual(["a"]);
  expect(clearAll(log).entries).toEqual([]);
});

test("the badge counts unread, red when one is an error, capped at 9+", () => {
  let log = emptyLog();
  expect(badgeOf(log)).toEqual({ n: 0, err: false, text: "" });
  log = add(add(log, "a", "ok"), "b", "info");
  expect(badgeOf(log)).toEqual({ n: 2, err: false, text: "2" });
  log = add(log, "c", "err");
  expect(badgeOf(log).err).toBe(true);
  log = markAllRead(log);
  expect(badgeOf(log)).toEqual({ n: 0, err: false, text: "" });
  for (let i = 0; i < 12; i++) log = add(log, `x${i}`);
  expect(badgeOf(log).text).toBe("9+");
});

test("markAllRead leaves an all-read log as it was", () => {
  const log = markAllRead(add(emptyLog(), "a"));
  expect(markAllRead(log)).toBe(log);
});

test("ages read short", () => {
  expect(ageLabel(0, 30_000)).toBe("now");
  expect(ageLabel(0, 5 * 60_000)).toBe("5m");
  expect(ageLabel(0, 3 * 3600_000)).toBe("3h");
  expect(ageLabel(0, 2 * 86400_000)).toBe("2d");
});
