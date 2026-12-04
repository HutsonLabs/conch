// Pins the Tier-1 scrollback snapshot (ui/src/shellRestore.js): the trimming
// caps, the marker that keeps restored history from reading as live output,
// and the parse-back path that must degrade to "empty shell" rather than
// "failed boot".
import { test, expect } from "bun:test";
import {
  trimTail, buildPreamble, agoLabel, makeSnapshot, parseSnapshot, stripMarkers,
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

/// A re-attached session is the same shell: its repaint takes over the
/// visible screen, and the veil's progress bar says it reconnected. Nothing
/// is written into the scrollback about it.
test("a re-attached session gets no rule", () => {
  const p = buildPreamble({ savedAt: NOW, tail: ["$ ls"] }, { mode: "attach", now: NOW });
  expect(p).toBe("$ ls\r\n");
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

// --- Markers don't pile up across relaunches ---

/// What captureBuffer reads back after a preamble was written: plain text,
/// the dim SGR gone, one logical line per row.
const asCaptured = (preamble) =>
  preamble.replace(/\x1b\[[0-9;]*m/g, "").split("\r\n").filter((l, i, a) => i < a.length - 1);

test("relaunching a dead shell keeps one restored rule, not one per launch", () => {
  let tail = ["$ make", "ok"];
  for (let i = 0; i < 4; i++) {
    const shown = asCaptured(buildPreamble(parseSnapshot(makeSnapshot(tail, { now: NOW })), { now: NOW }));
    tail = [...shown, `$ run${i}`];
  }
  const p = buildPreamble(parseSnapshot(makeSnapshot(tail, { now: NOW })), { now: NOW });
  expect(p.match(/new shell below/g).length).toBe(1);
  expect(p).toContain("$ make\r\nok\r\n$ run0\r\n$ run1\r\n$ run2\r\n$ run3");
});

/// Scrollback from before attach rules were dropped still carries them. tmux
/// drew on xterm's main screen and a re-attach repainted only its visible
/// screen below the rule, so the history above is kept and just the
/// repainted screenful is dropped as a duplicate.
const LEGACY_ATTACH = "── snapshot from 5m ago · live session below ──";
test("a legacy attach rule goes, the history above it stays, the repainted screen isn't doubled", () => {
  const tail = ["$ make", "built", "$ ls", "a.txt", LEGACY_ATTACH, "$ ls", "a.txt", "$ pwd"];
  expect(stripMarkers(tail)).toEqual(["$ make", "built", "$ ls", "a.txt", "$ pwd"]);
  const p = buildPreamble(parseSnapshot(makeSnapshot(tail, { now: NOW })), { mode: "attach", now: NOW });
  expect(p).not.toContain("──");
  expect(p.match(/\$ ls/g).length).toBe(1);
});

/// A holder's repaint (home + erase display, in place) overwrites the bottom
/// of what went back up rather than appending below it.
test("1500 lines survive re-attach after re-attach, with no rule and no doubling", () => {
  const history = Array.from({ length: 1500 }, (_, i) => `old${i}`);
  let tail = history;
  for (let i = 0; i < 3; i++) {
    const shown = asCaptured(buildPreamble(parseSnapshot(makeSnapshot(tail, { now: NOW })), { mode: "attach", now: NOW }));
    tail = [...shown, `new${i}`];
  }
  const kept = parseSnapshot(makeSnapshot(tail, { now: NOW })).tail;
  expect(kept).toEqual([...history, "new0", "new1", "new2"]);
});

/// Reconnects used to write a rule each time; the ones already in a pane's
/// scrollback are dropped, not carried forward.
test("old reconnect rules are dropped", () => {
  const tail = ["a", "── reconnected ──", "── reconnected ──", "b", "── reconnected · new shell ──", "── new shell below ──", "c"];
  expect(stripMarkers(tail)).toEqual(["a", "b", "c"]);
});

/// No overlap, no loss: a repaint that doesn't match the end of the snapshot
/// (the screen was cleared, say) leaves both sides whole.
test("an attach rule with nothing in common keeps both sides", () => {
  const tail = ["a", "b", "── snapshot from 5m ago · live session below ──", "c"];
  expect(stripMarkers(tail)).toEqual(["a", "b", "c"]);
});

test("the trimmed rule is dropped too; lookalike output is not", () => {
  const tail = [
    "── earlier output trimmed ──", "x",
    "echo '── restored from 5m ago · new shell below ──' # mentions it",
    "── restored from 5m ago · new shell below ──   ",
  ];
  expect(stripMarkers(tail)).toEqual([
    "x", "echo '── restored from 5m ago · new shell below ──' # mentions it",
  ]);
});

test("a snapshot saved before stripping existed is cleaned on load", () => {
  const raw = { v: 1, savedAt: NOW, tail: ["a", "── restored from 2h ago · new shell below ──", "b"] };
  expect(parseSnapshot(raw).tail).toEqual(["a", "b"]);
});
