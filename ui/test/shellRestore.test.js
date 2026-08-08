// Pins the Tier-1 scrollback snapshot (ui/src/shellRestore.js): the trimming
// caps, the marker that keeps restored history from reading as live output,
// and the parse-back path that must degrade to "empty shell" rather than
// "failed boot".
import { test, expect } from "bun:test";
import {
  trimTail, buildPreamble, agoLabel, makeSnapshot, parseSnapshot,
  MAX_LINES,
} from "../src/shellRestore.js";

const NOW = 1_700_000_000_000;

test("a short tail is kept whole and untruncated", () => {
  expect(trimTail(["a", "b", "c"])).toEqual({ lines: ["a", "b", "c"], truncated: false });
});

test("trimming takes from the top — the tail is what you were looking at", () => {
  const lines = Array.from({ length: MAX_LINES + 50 }, (_, i) => `line${i}`);
  const r = trimTail(lines);
  expect(r.lines.length).toBe(MAX_LINES);
  expect(r.lines[r.lines.length - 1]).toBe(`line${MAX_LINES + 49}`);
  expect(r.truncated).toBe(true);
});

/// The line cap alone has a bad case: a few lines of minified JSON is
/// megabytes, which is a slow xterm write on every boot.
test("the byte cap bites even when the line count is fine", () => {
  const r = trimTail(["x".repeat(200_000), "y".repeat(200_000), "tail"], { maxBytes: 1000 });
  expect(r.lines).toEqual(["tail"]);
  expect(r.truncated).toBe(true);
});

test("trimTail tolerates junk", () => {
  expect(trimTail(null).lines).toEqual([]);
  expect(trimTail(["a", null, 7, "b"]).lines).toEqual(["a", "b"]);
});

// --- Preamble ---

/// The marker is the whole reason "always replay" is safe. Without it,
/// restored text is indistinguishable from output the shell just produced.
test("the replay marker says the shell below is new", () => {
  const p = buildPreamble({ savedAt: NOW, tail: ["$ ls", "a.txt"] }, { now: NOW });
  expect(p).toContain("$ ls\r\na.txt");
  expect(p).toContain("restored from just now");
  expect(p).toContain("new shell below");
  expect(p.endsWith("\r\n")).toBe(true);
  expect(p).toContain("\x1b[2m"); // dim, like restart()'s "── restarted ──"
});

/// On the attach path the daemon replays its own scrollback below us, so the
/// snapshot is a second copy of roughly the same text. It must be labelled as
/// a pre-restart snapshot rather than passed off as continuous history.
test("the attach marker warns that the live session follows", () => {
  const p = buildPreamble({ savedAt: NOW, tail: ["$ ls"] }, { mode: "attach", now: NOW });
  expect(p).toContain("snapshot from just now");
  expect(p).toContain("live session below");
  expect(p).not.toContain("new shell below");
});

test("a trimmed tail says so at the top", () => {
  const lines = Array.from({ length: MAX_LINES + 5 }, (_, i) => `l${i}`);
  const p = buildPreamble({ savedAt: NOW, tail: lines }, { now: NOW });
  expect(p.startsWith("\x1b[2m── earlier output trimmed ──\x1b[0m\r\n")).toBe(true);
});

test("nothing worth writing yields null, so the caller spawns normally", () => {
  expect(buildPreamble(null)).toBe(null);
  expect(buildPreamble({ savedAt: NOW, tail: [] })).toBe(null);
  expect(buildPreamble({ savedAt: NOW, tail: [null, 3] })).toBe(null);
});

test("age is coarse on purpose", () => {
  expect(agoLabel(NOW, NOW)).toBe("just now");
  expect(agoLabel(NOW - 30_000, NOW)).toBe("just now");
  expect(agoLabel(NOW - 10 * 60_000, NOW)).toBe("10m ago");
  expect(agoLabel(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
  expect(agoLabel(NOW - 50 * 3_600_000, NOW)).toBe("2d ago");
});

// --- Disk round trip ---

test("a snapshot round trips through JSON", () => {
  const snap = makeSnapshot(["$ ls", "a.txt"], { cwd: "/tmp", title: "zsh", now: NOW });
  const back = parseSnapshot(JSON.parse(JSON.stringify(snap)));
  expect(back.tail).toEqual(["$ ls", "a.txt"]);
  expect(back.cwd).toBe("/tmp");
  expect(back.savedAt).toBe(NOW);
});

/// A convenience, never load-bearing: a corrupt snapshot must cost you your
/// scrollback, not your boot.
test("parseSnapshot rejects anything unrecognised", () => {
  expect(parseSnapshot(null)).toBe(null);
  expect(parseSnapshot("{}")).toBe(null);
  expect(parseSnapshot({ v: 2, tail: [] })).toBe(null);
  expect(parseSnapshot({ v: 1 })).toBe(null);
  expect(parseSnapshot({ v: 1, tail: "text" })).toBe(null);
  expect(parseSnapshot({ v: 1, tail: [], savedAt: "soon" }).savedAt).toBe(0);
});
