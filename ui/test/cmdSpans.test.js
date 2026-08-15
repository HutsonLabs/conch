// Pins the OSC 133 command-span state machine (ui/src/cmdSpans.js): the
// bookkeeping behind prompt jump, exit badges, "copy output of last command"
// and the long-command notification. Markers are fed as plain {line} objects —
// the module only ever reads `.line` / `.isDisposed`, exactly like an xterm
// IMarker.
import { test, expect } from "bun:test";
import { createCmdSpans } from "../src/cmdSpans.js";

const m = (line) => ({ line, isDisposed: false });

/// Drive one full A→B→C→D cycle: prompt at `at`, output rows
/// [at+1, at+1+outRows-1], running from t0 for `ms`. Returns commandEnd's
/// completed span.
function runCommand(s, at, { exit = 0, ms = 100, outRows = 2, t0 = 1000 } = {}) {
  s.promptStart(m(at));
  s.commandStart(m(at));
  s.commandExec(m(at + 1), t0);
  return s.commandEnd(exit, m(at + 1 + outRows), t0 + ms);
}

// --- The happy path ---

test("a full A B C D cycle reports exit, duration, and the output rows", () => {
  const s = createCmdSpans();
  const done = runCommand(s, 10, { exit: 0, ms: 2500, outRows: 3 });
  expect(done.exit).toBe(0);
  expect(done.ran).toBe(true);
  expect(done.durationMs).toBe(2500);
  // Output = [C's line, D's line - 1]: D fires where the next prompt will draw.
  expect(s.lastOutput()).toEqual({ start: 11, end: 13, exit: 0 });
});

test("a nonzero exit comes back on the completed span", () => {
  const s = createCmdSpans();
  const done = runCommand(s, 0, { exit: 127 });
  expect(done.exit).toBe(127);
  expect(done.ran).toBe(true);
});

test("nothing is seen and nothing answers before any OSC 133 arrives", () => {
  const s = createCmdSpans();
  expect(s.seen).toBe(false);
  expect(s.lastOutput()).toBeNull();
  expect(s.prevPrompt(100)).toBeNull();
  expect(s.running()).toBeNull();
});

test("any single sequence flips seen", () => {
  const s = createCmdSpans();
  s.commandStart(m(0));
  expect(s.seen).toBe(true);
});

// --- Prompt navigation ---

test("prev/next prompt find the nearest marker strictly above/below", () => {
  const s = createCmdSpans();
  runCommand(s, 10);
  runCommand(s, 20);
  runCommand(s, 30);
  expect(s.prevPrompt(25)).toBe(20);
  expect(s.nextPrompt(25)).toBe(30);
  expect(s.prevPrompt(10)).toBeNull(); // strictly above — 10 itself doesn't count
  expect(s.nextPrompt(30)).toBeNull();
});

test("disposed prompt markers (rows trimmed from scrollback) drop out", () => {
  const s = createCmdSpans();
  const gone = { line: -1, isDisposed: true };
  s.promptStart(gone);
  s.promptStart(m(50));
  expect(s.promptLines()).toEqual([50]);
  expect(s.prevPrompt(60)).toBe(50);
});

// --- Shell reality ---

test("a command whose D never came is closed by the next A, exit unknown", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandStart(m(0));
  s.commandExec(m(1), 1000);
  const closed = s.promptStart(m(9)); // shell died / integration lost the D
  expect(closed).not.toBeNull();
  expect(closed.exit).toBeNull();
  expect(closed.durationMs).toBeNull();
  // The new prompt's line caps the output span, so a Ctrl-C'd command's
  // partial output is still copyable.
  expect(s.lastOutput()).toEqual({ start: 1, end: 8, exit: null });
});

test("C without a preceding A synthesizes a span (integration joined mid-session)", () => {
  const s = createCmdSpans();
  s.commandExec(m(5), 1000);
  const done = s.commandEnd(1, m(8), 1500);
  expect(done.exit).toBe(1);
  expect(done.ran).toBe(true);
  expect(s.lastOutput()).toEqual({ start: 5, end: 7, exit: 1 });
});

test("D without C (bare Enter: A B D) completes but is not 'ran'", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandStart(m(0));
  const done = s.commandEnd(0, m(1), 2000);
  expect(done.ran).toBe(false);
  expect(done.durationMs).toBeNull();
  expect(s.lastOutput()).toBeNull(); // nothing executed, nothing to copy
});

test("a stray D with no open span returns null", () => {
  const s = createCmdSpans();
  expect(s.commandEnd(0, m(3), 100)).toBeNull();
});

test("A B A (prompt redrawn, nothing ran) leaves no phantom running span", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandStart(m(0));
  const closed = s.promptStart(m(1)); // e.g. Ctrl-C at the prompt
  expect(closed).toBeNull(); // nothing was executing, so nothing to close
  expect(s.running()).toBeNull();
});

// --- lastOutput edge cases ---

test("a command that printed nothing offers no output to copy", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandStart(m(0));
  s.commandExec(m(1), 1000);
  s.commandEnd(0, m(1), 1100); // D on the same line C marked: zero rows between
  expect(s.lastOutput()).toBeNull();
});

test("lastOutput goes null when the rows have scrolled out of the buffer", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandExec({ line: -1, isDisposed: true }, 1000);
  s.commandEnd(0, m(4), 1200);
  expect(s.lastOutput()).toBeNull();
});

test("lastOutput reflects the most recent finished command only", () => {
  const s = createCmdSpans();
  runCommand(s, 0, { exit: 1, outRows: 2 });
  runCommand(s, 10, { exit: 0, outRows: 4 });
  expect(s.lastOutput()).toEqual({ start: 11, end: 14, exit: 0 });
});

// --- Running state + housekeeping ---

test("running() is live between C and D, and only then", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  expect(s.running()).toBeNull(); // typing at the prompt is not running
  s.commandExec(m(1), 1000);
  expect(s.running()).not.toBeNull();
  s.commandEnd(0, m(2), 1100);
  expect(s.running()).toBeNull();
});

test("reset drops every span but remembers that integration was seen", () => {
  const s = createCmdSpans();
  runCommand(s, 0);
  s.reset();
  expect(s.lastOutput()).toBeNull();
  expect(s.promptLines()).toEqual([]);
  expect(s.seen).toBe(true); // the respawned shell reads the same zshrc
});

test("history is capped at maxSpans, oldest first out", () => {
  const s = createCmdSpans({ maxSpans: 3 });
  for (let i = 0; i < 5; i++) runCommand(s, i * 10);
  expect(s.promptLines()).toEqual([20, 30, 40]);
});

// --- The last failure (#6: send it to chat) ---

test("lastFailed finds the failure, not the last command", () => {
  const s = createCmdSpans();
  runCommand(s, 0, { exit: 1, outRows: 3 }); // the failure
  runCommand(s, 10, { exit: 0 }); // …and two successes after it
  runCommand(s, 20, { exit: 0 });
  // cmd = the prompt line the command was typed on; out = [C, D-1].
  expect(s.lastFailed()).toEqual({
    cmd: { start: 0, end: 0 },
    out: { start: 1, end: 3 },
    exit: 1,
  });
});

test("lastFailed is null when everything succeeded", () => {
  const s = createCmdSpans();
  runCommand(s, 0, { exit: 0 });
  expect(s.lastFailed()).toBeNull();
});

test("a failure that printed nothing still comes back, with no output range", () => {
  const s = createCmdSpans();
  s.promptStart(m(4));
  s.commandStart(m(4));
  s.commandExec(m(5), 1000);
  s.commandEnd(2, m(5), 1100); // D on the same line as C: nothing was printed
  expect(s.lastFailed()).toEqual({ cmd: { start: 4, end: 4 }, out: null, exit: 2 });
});

test("an unknown exit is not a failure", () => {
  const s = createCmdSpans();
  s.promptStart(m(0));
  s.commandExec(m(1), 1000);
  s.promptStart(m(5)); // D never came — the next prompt closes it, exit unknown
  expect(s.lastFailed()).toBeNull();
});

test("a failure whose rows have scrolled out of the buffer stops answering", () => {
  const s = createCmdSpans();
  const span = { promptMark: null };
  s.promptStart(span.promptMark = { line: 0, isDisposed: false });
  s.commandStart({ line: 0, isDisposed: false });
  const exec = { line: 1, isDisposed: false };
  s.commandExec(exec, 1000);
  s.commandEnd(1, { line: 4, isDisposed: false }, 1100);
  expect(s.lastFailed()).not.toBeNull();
  exec.isDisposed = true; // xterm trimmed the scrollback out from under it
  expect(s.lastFailed()).toBeNull();
});
