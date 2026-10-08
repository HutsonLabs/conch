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
  expect(s.lastOutput()).toMatchObject({ start: 11, end: 13, exit: 0 });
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
  expect(s.lastOutput()).toMatchObject({ start: 1, end: 8, exit: null });
});

test("C without a preceding A synthesizes a span (integration joined mid-session)", () => {
  const s = createCmdSpans();
  s.commandExec(m(5), 1000);
  const done = s.commandEnd(1, m(8), 1500);
  expect(done.exit).toBe(1);
  expect(done.ran).toBe(true);
  expect(s.lastOutput()).toMatchObject({ start: 5, end: 7, exit: 1 });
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
  expect(s.lastOutput()).toMatchObject({ start: 11, end: 14, exit: 0 });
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


// --- Command text and history (#9, #10) ------------------------------------
//
// The marks alone can't answer "what did I run" — the text lives in the
// terminal buffer, and scrollback eventually eats it. So the text is read once,
// at C, through the `readCommand` hook the terminal supplies, and kept on the
// span. That's what makes a history that survives its own scrollback.

/// A spans tracker whose command text comes from a canned list, one per exec.
function withCommands(list, opts = {}) {
  let i = 0;
  return createCmdSpans({ ...opts, readCommand: () => list[i++] });
}

test("history reports what ran, newest first, with exit and duration", () => {
  const s = withCommands(["ls -la", "git status", "make test"]);
  runCommand(s, 0, { exit: 0, ms: 100, t0: 1000 });
  runCommand(s, 10, { exit: 1, ms: 200, t0: 2000 });
  runCommand(s, 20, { exit: 0, ms: 300, t0: 3000 });
  const h = s.history();
  expect(h.map((e) => e.command)).toEqual(["make test", "git status", "ls -la"]);
  expect(h[0].exit).toBe(0);
  expect(h[1].exit).toBe(1);
  expect(h[1].durationMs).toBe(200);
  expect(h[2].startedAt).toBe(1000);
});

test("the command text is captured even after its rows scroll away", () => {
  // The whole point: read at C, keep the string. A marker that later reports
  // line -1 costs us the output, never the command.
  const s = withCommands(["echo hi"]);
  s.promptStart(m(5));
  s.commandStart(m(5));
  s.commandExec(m(6), 1000);
  s.commandEnd(0, m(8), 1100);
  // Scrollback trimmed the rows out from under every marker.
  for (const mark of [{ line: -1 }]) void mark;
  expect(s.history()[0].command).toBe("echo hi");
});

test("a bare Enter earns no history entry", () => {
  // zsh emits A B D with no C for an empty command line: nothing ran, so
  // there is nothing to re-run.
  const s = withCommands(["should not appear"]);
  s.promptStart(m(0));
  s.commandStart(m(0));
  s.commandEnd(0, m(1), 1000);
  expect(s.history()).toEqual([]);
});

test("a command with no readable text is left out rather than listed blank", () => {
  const s = withCommands(["", "   ", "real one"]);
  runCommand(s, 0);
  runCommand(s, 10);
  runCommand(s, 20);
  expect(s.history().map((e) => e.command)).toEqual(["real one"]);
});

test("command text is trimmed, and a tracker with no reader still works", () => {
  const s = withCommands(["  spaced out  "]);
  runCommand(s, 0);
  expect(s.history()[0].command).toBe("spaced out");
  // No readCommand at all — every other feature carries on, history is empty.
  const bare = createCmdSpans();
  runCommand(bare, 0);
  expect(bare.history()).toEqual([]);
  expect(bare.lastOutput()).toMatchObject({ start: 1, end: 2, exit: 0 });
});

test("a still-running command is not history yet", () => {
  const s = withCommands(["sleep 60"]);
  s.promptStart(m(0));
  s.commandStart(m(0));
  s.commandExec(m(1), 1000);
  expect(s.history()).toEqual([]);
  expect(s.running().command).toBe("sleep 60");
});

test("history entries carry an id that resolves back to their output rows", () => {
  const s = withCommands(["first", "second"]);
  runCommand(s, 0, { outRows: 2 });
  runCommand(s, 10, { outRows: 3 });
  const h = s.history();
  expect(s.outputRange(h[0].id)).toEqual({ start: 11, end: 13 });
  expect(s.outputRange(h[1].id)).toEqual({ start: 1, end: 2 });
  // An id nobody minted, and a command that printed nothing at all.
  expect(s.outputRange(9999)).toBe(null);
});

test("a command whose output rows have scrolled away reports no range", () => {
  const s = withCommands(["gone"]);
  s.promptStart(m(0));
  s.commandStart(m(0));
  s.commandExec({ line: -1, isDisposed: true }, 1000);
  s.commandEnd(0, { line: -1, isDisposed: true }, 1100);
  const h = s.history();
  expect(h[0].command).toBe("gone"); // the text survived
  expect(s.outputRange(h[0].id)).toBe(null); // the rows did not
});

test("history is bounded by the same cap as the spans behind it", () => {
  const s = withCommands(Array.from({ length: 10 }, (_, i) => `cmd ${i}`), { maxSpans: 4 });
  for (let i = 0; i < 10; i++) runCommand(s, i * 10);
  const h = s.history();
  expect(h).toHaveLength(4);
  expect(h[0].command).toBe("cmd 9");
});

test("a reset clears the history with the spans", () => {
  const s = withCommands(["one", "two"]);
  runCommand(s, 0);
  s.reset();
  expect(s.history()).toEqual([]);
});

// --- Rows drawn over ---

test("a prompt drawn over older blocks' wiped rows (clear under tmux) drops them", () => {
  const blank = new Set();
  const s = createCmdSpans({ isBlank: (l) => blank.has(l) });
  runCommand(s, 10, { outRows: 2 }); // rows 10-12, D at 13
  runCommand(s, 13, { outRows: 4 }); // rows 13-17, D at 18
  expect(s.blocks().length).toBe(2);
  // `clear`: its C at 19, and the screen (rows 11-40) blanked in place — D
  // and the next A land at the top of it, row 11, which the first two
  // blocks still mark.
  s.promptStart(m(18));
  s.commandStart(m(18));
  s.commandExec(m(19), 0);
  for (let l = 11; l <= 40; l++) blank.add(l);
  s.commandEnd(0, m(11), 1);
  s.promptStart(m(11));
  expect(s.blocks()).toEqual([]);
  expect(s.lastOutput()).toBe(null);
  // Blocks above the new prompt stay.
  const t = createCmdSpans({ isBlank: () => true });
  runCommand(t, 0, { outRows: 2 }); // rows 0-2, D at 3
  runCommand(t, 3, { outRows: 2 }); // D at 6
  t.promptStart(m(6)); // the ordinary next prompt, on D's row
  expect(t.blocks().length).toBe(2);
  t.promptStart(m(4)); // drawn over the second block only
  expect(t.blocks().length).toBe(1);
});

test("a prompt mark above rows that still show their text drops nothing", () => {
  // tmux put a passthrough on the screen's top row (the cursor it homes)
  // while the blocks below are intact: one bad mark must not erase them.
  const text = new Set([5, 6, 7, 8, 9, 10, 11]);
  const s = createCmdSpans({ isBlank: (l) => !text.has(l) });
  runCommand(s, 5, { outRows: 2 }); // rows 5-7, D at 8
  runCommand(s, 8, { outRows: 3 }); // rows 8-11, D at 12 (not drawn yet)
  s.promptStart(m(0));
  expect(s.blocks().length).toBe(2);
  // Partly wiped is not wiped.
  text.delete(11);
  text.delete(10);
  s.promptStart(m(0));
  expect(s.blocks().length).toBe(2);
  // And without a way to tell blank rows, no prompt drops anything.
  const t = createCmdSpans();
  runCommand(t, 5, { outRows: 2 });
  t.promptStart(m(0));
  expect(t.blocks().length).toBe(1);
});

test("dropIf drops the spans it is told are stale, the running one too", () => {
  const s = createCmdSpans();
  runCommand(s, 0, { outRows: 2 }); // A/B 0, C 1, D 3
  runCommand(s, 3, { outRows: 2 }); // A/B 3, C 4, D 6
  s.promptStart(m(6));
  s.commandStart(m(6));
  s.commandExec(m(7), 0); // running
  s.dropIf((sp) => sp.execMark.line === 4); // the second block
  expect(s.blocks().map((b) => b.promptMark.line)).toEqual([0, 6]);
  s.dropIf((sp) => !sp.done);
  expect(s.running()).toBe(null);
  expect(s.commandEnd(0, m(9), 2)).toBe(null); // its D closes nothing
  expect(s.blocks().length).toBe(1);
  s.dropIf(() => false);
  expect(s.blocks().length).toBe(1);
});
