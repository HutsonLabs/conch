// Pins the Tier-1 scrollback snapshot (ui/src/shellRestore.js): the trimming
// caps, the marker that keeps restored history from reading as live output,
// and the parse-back path that must degrade to "empty shell" rather than
// "failed boot".
import { test, expect } from "bun:test";
import {
  trimTail, buildPreamble, agoLabel, makeSnapshot, parseSnapshot, stripMarkers,
  MAX_LINES, readTail,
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

// --- readTail: the snapshot reads its tail from the bottom -----------------------

/// A fake xterm buffer from rows of [text, isWrapped].
const fakeBuf = (rows) => ({
  length: rows.length,
  getLine: (y) => rows[y] && { isWrapped: rows[y][1], translateToString: () => rows[y][0] },
});

/// captureBuffer (terminals.js) as it was: the whole buffer, top to bottom.
function forward(buf) {
  const lines = [];
  let cur = null;
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    if (line.isWrapped && cur !== null) cur += line.translateToString(true);
    else {
      if (cur !== null) lines.push(cur);
      cur = line.translateToString(true);
    }
  }
  if (cur !== null) lines.push(cur);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

test("readTail rejoins wrapped rows and drops trailing blanks, as captureBuffer does", () => {
  const buf = fakeBuf([["$ ls", false], ["abc", false], ["def", true], ["ghi", true], ["$ ", false], ["", false], ["", false]]);
  expect(readTail(buf)).toEqual(["$ ls", "abcdefghi", "$ "]);
  expect(readTail(buf)).toEqual(forward(buf));
  // A top row that is itself a continuation (its head scrolled off) starts a line.
  expect(readTail(fakeBuf([["tail", true], ["next", false]]))).toEqual(["tail", "next"]);
  expect(readTail(fakeBuf([]))).toEqual([]);
});

test("readTail stops at the caps, and trimTail of it equals trimTail of the whole buffer", () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
  for (let round = 0; round < 40; round++) {
    const rows = Array.from({ length: 1 + rnd(400) }, (_, y) => ["x".repeat(rnd(60)), y > 0 && rnd(4) === 0]);
    const buf = fakeBuf(rows);
    const caps = { maxLines: 1 + rnd(120), maxBytes: 1 + rnd(3000) };
    const tail = readTail(buf, caps);
    expect(tail.length).toBeLessThanOrEqual(caps.maxLines + 1);
    expect(trimTail(tail, caps)).toEqual(trimTail(forward(buf), caps));
  }
});

test("readTail reads only the bottom of a long buffer", () => {
  let reads = 0;
  const buf = { length: 100_000, getLine: () => (reads++, { isWrapped: false, translateToString: () => "line" }) };
  expect(readTail(buf).length).toBe(MAX_LINES + 1);
  expect(reads).toBe(MAX_LINES + 1);
});
