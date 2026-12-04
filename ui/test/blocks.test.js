// Pins the command-block arithmetic (ui/src/blocks.js): span geometry off the
// markers, the sticky header's pick, selection stepping, the chip, the "Send
// to agent" message, and the completion feed the run gutter (#9) reads.
// Spans come from the real cmdSpans tracker, fed {line} markers.
import { test, expect } from "bun:test";
import { createCmdSpans } from "../src/cmdSpans.js";
import {
  blockGeom, blockGeoms, visibleBlocks, stickyBlock, stepBlock, chipParts, fmtDur, foldLabel,
  fenceFor, agentMessage, onBlockDone, emitBlockDone, nextBlock, createDoneQueue, AGENT_LINES,
} from "../src/blocks.js";

const m = (line) => ({ line, isDisposed: false });

/// prompt at `at`, command on the same row, `outRows` rows of output, then D.
function run(s, at, { exit = 0, outRows = 3, cmd = "ls" } = {}) {
  s.promptStart(m(at));
  s.commandStart(m(at));
  s.commandExec(m(at + 1), 1000);
  const span = s.blocks().at(-1);
  span.command = cmd;
  return s.commandEnd(exit, m(at + 1 + outRows), 1000 + 1500);
}

// --- Geometry ---

test("a finished block spans its prompt to the row before the next prompt", () => {
  const s = createCmdSpans();
  const done = run(s, 10, { outRows: 4, exit: 2 });
  expect(blockGeom(done, 99)).toMatchObject({
    id: done.id, top: 10, cmd: 10, out: [11, 14], bottom: 14, exit: 2, done: true, durationMs: 1500,
  });
});

test("a command that printed nothing has no output range", () => {
  const s = createCmdSpans();
  const done = run(s, 0, { outRows: 0 });
  const g = blockGeom(done, 99);
  expect(g.out).toBe(null);
  expect(g.bottom).toBe(0);
});

test("a running block reaches down to the cursor line", () => {
  const s = createCmdSpans();
  s.promptStart(m(5));
  s.commandStart(m(5));
  s.commandExec(m(6), 0);
  const [span] = s.blocks();
  expect(blockGeom(span, 40)).toMatchObject({ top: 5, out: [6, 40], bottom: 40, done: false });
});

test("C on the command row itself still starts the output below it", () => {
  const s = createCmdSpans();
  s.promptStart(m(3));
  s.commandStart(m(4)); // two-line prompt
  s.commandExec(m(4), 0);
  const done = s.commandEnd(0, m(7), 10);
  expect(blockGeom(done, 99)).toMatchObject({ top: 3, cmd: 4, out: [5, 6], bottom: 6 });
});

test("scrollback trimming: a lost head starts at row 0, a lost tail drops the block", () => {
  const s = createCmdSpans();
  const done = run(s, 10, { outRows: 4 });
  done.promptMark.isDisposed = true;
  done.cmdMark.isDisposed = true;
  done.execMark.isDisposed = true;
  expect(blockGeom(done, 99)).toMatchObject({ top: 0, cmd: null, out: [0, 14] });
  done.endMark.isDisposed = true;
  expect(blockGeom(done, 99)).toBe(null);
  expect(blockGeoms([done], 99)).toEqual([]);
});

test("`clear`: a block whose D landed on row 0 has no rows, so no sticky over the new prompt", () => {
  const s = createCmdSpans();
  s.promptStart(m(4));
  s.commandStart(m(4));
  s.commandExec(m(5), 1000);
  // ED 2 + ED 3 took the rows and their markers; the cursor is home.
  for (const k of ["promptMark", "cmdMark", "execMark"]) s.blocks().at(-1)[k].isDisposed = true;
  const done = s.commandEnd(0, m(0), 1010);
  s.promptStart(m(0));
  expect(blockGeom(done, 0)).toBe(null);
  const gs = blockGeoms(s.blocks(), 0);
  expect(gs).toEqual([]);
  expect(stickyBlock(gs, 0)).toBe(null);
});

test("only spans that ran are blocks; a waiting prompt isn't", () => {
  const s = createCmdSpans();
  run(s, 0);
  s.promptStart(m(4)); // the prompt now on screen, nothing typed
  expect(s.blocks().length).toBe(1);
  expect(s.get(s.blocks()[0].id)).toBe(s.blocks()[0]);
  expect(s.get(999)).toBe(null);
});

test("visibleBlocks keeps whatever has a row in the viewport", () => {
  const s = createCmdSpans();
  run(s, 0, { outRows: 3 }); // 0..3
  run(s, 4, { outRows: 10 }); // 4..14
  run(s, 15, { outRows: 2 }); // 15..17
  const gs = blockGeoms(s.blocks(), 99);
  expect(visibleBlocks(gs, 5, 5).map((g) => g.top)).toEqual([4]);
  expect(visibleBlocks(gs, 3, 13).map((g) => g.top)).toEqual([0, 4, 15]);
});

// --- Sticky header ---

test("the sticky header names the block whose output is at the top of the screen", () => {
  const s = createCmdSpans();
  run(s, 0, { outRows: 3, cmd: "git pull" });
  run(s, 4, { outRows: 50, cmd: "cargo build" }); // command on 4, output 5..54
  const gs = blockGeoms(s.blocks(), 99);
  // Command row on screen: nothing to pin.
  expect(stickyBlock(gs, 4)).toBe(null);
  expect(stickyBlock(gs, 0)).toBe(null);
  expect(stickyBlock(gs, 2)).toMatchObject({ block: { command: "git pull" }, scrolled: 1 });
  // Scrolled into the output.
  expect(stickyBlock(gs, 5)).toMatchObject({ block: { command: "cargo build" }, scrolled: 0 });
  expect(stickyBlock(gs, 30)).toMatchObject({ block: { command: "cargo build" }, scrolled: 25 });
  // Past the block: the next prompt is on top.
  expect(stickyBlock(gs, 60)).toBe(null);
});

// --- Selection ---

test("stepping: ↑ from nothing picks the newest on screen, ↓ off the newest lets go", () => {
  const s = createCmdSpans();
  run(s, 0);
  run(s, 4);
  run(s, 8);
  const gs = blockGeoms(s.blocks(), 99);
  const [a, b, c] = gs.map((g) => g.id);
  expect(stepBlock(gs, null, -1, 0, 50)).toBe(c);
  expect(stepBlock(gs, c, -1)).toBe(b);
  expect(stepBlock(gs, a, -1)).toBe(a); // the oldest stays
  expect(stepBlock(gs, b, 1)).toBe(c);
  expect(stepBlock(gs, c, 1)).toBe(null);
  // Scrolled up to row 3, a 3-row screen: the newest starting on it is b.
  expect(stepBlock(gs, null, -1, 3, 3)).toBe(b);
  // ↓ from nothing: the first block starting at or below the screen top.
  expect(stepBlock(gs, null, 1, 3, 3)).toBe(b);
  expect(stepBlock([], null, -1)).toBe(null);
});

// --- Labels ---

test("chips: exit and duration, an unknown exit, a running block", () => {
  expect(chipParts({ exit: 0, durationMs: 41_200 })).toEqual({ tone: "ok", mark: "✓", text: "0 · 41s" });
  expect(chipParts({ exit: 1, durationMs: 400 })).toEqual({ tone: "err", mark: "✗", text: "1 · 0.4s" });
  expect(chipParts({ exit: null, durationMs: null })).toMatchObject({ tone: "unknown", text: "no exit" });
  expect(chipParts({ done: false })).toMatchObject({ tone: "run" });
  expect(fmtDur(187_000)).toBe("3m 07s");
  expect(foldLabel(1)).toBe("1 line folded");
  expect(foldLabel(6)).toBe("6 lines folded");
});

// --- Send to agent ---

test("the agent message is one fenced block: command, exit, output", () => {
  const msg = agentMessage({ command: "bun test x.test.js", exit: 1, output: "✗ resizes\n1 fail\n", cwd: "/r" });
  expect(msg).toBe(
    "I ran this in the terminal in /r (exit 1):\n\n```console\n$ bun test x.test.js\n✗ resizes\n1 fail\n```");
  expect(agentMessage({ command: "true", exit: null })).toBe(
    "I ran this in the terminal (no exit status reported):\n\n```console\n$ true\n```");
});

test("a fence can't be closed by the output inside it", () => {
  expect(fenceFor("no ticks")).toBe("```");
  expect(fenceFor("a ``` b")).toBe("````");
  const msg = agentMessage({ command: "cat README.md", exit: 0, output: "```js\nx\n```" });
  expect(msg.split("\n").at(-1)).toBe("````");
});

test("long output keeps its tail, and says how much went", () => {
  const lines = Array.from({ length: AGENT_LINES + 50 }, (_, i) => `line ${i}`);
  const msg = agentMessage({ command: "make", exit: 2, output: lines.join("\n"), earlier: 10 });
  expect(msg).toContain("… (60 earlier lines)");
  expect(msg).toContain(`line ${AGENT_LINES + 49}`);
  expect(msg).not.toContain("line 49\n");
});

// --- The completion feed (#9) ---

test("onBlockDone hears every block; a throwing listener doesn't stop the rest", () => {
  const seen = [];
  const err = console.error;
  console.error = () => {};
  const off1 = onBlockDone(() => { throw new Error("boom"); });
  const off2 = onBlockDone((b) => seen.push(b.id));
  emitBlockDone({ termId: "t", id: 1, command: "ls" });
  off1();
  off2();
  emitBlockDone({ termId: "t", id: 2, command: "ls" });
  console.error = err;
  expect(seen).toEqual([1]);
});

test("nextBlock resolves on the matching shell and command only", async () => {
  const p = nextBlock("t1", { match: "bun test a.test.js" });
  emitBlockDone({ termId: "t2", id: 1, command: "bun test a.test.js" });
  emitBlockDone({ termId: "t1", id: 2, command: "ls" });
  emitBlockDone({ termId: "t1", id: 3, command: "  bun test a.test.js ", exit: 1 });
  expect(await p).toMatchObject({ id: 3, exit: 1 });

  const r = nextBlock("t1", { match: /^cargo test/ });
  emitBlockDone({ termId: "t1", id: 4, command: "cargo test -p x" });
  expect((await r).id).toBe(4);

  const any = nextBlock("t1");
  emitBlockDone({ termId: "t1", id: 5, command: "anything" });
  expect((await any).id).toBe(5);
});

test("nextBlock gives up on timeout and on abort", async () => {
  expect(await nextBlock("t1", { timeoutMs: 5 })).toBe(null);
  const ac = new AbortController();
  const p = nextBlock("t1", { signal: ac.signal });
  ac.abort();
  expect(await p).toBe(null);
  // A late block reaches nobody — the listener went with the promise.
  emitBlockDone({ termId: "t1", id: 9, command: "x" });
});

// --- One pane's announcements, in order -------------------------------------

test("a done queue announces in finishing order, a slow fetch holding back the ones behind it", async () => {
  const said = [];
  const q = createDoneQueue((b) => said.push(b.id));
  q.push({ id: 1 }); // nothing ahead: at once
  expect(said).toEqual([1]);
  let release;
  const slow = new Promise((r) => (release = r));
  q.push({ id: 2 }, slow);
  q.push({ id: 3 }); // quick, but behind 2
  q.push({ id: 4 }, Promise.resolve());
  await new Promise((r) => setTimeout(r, 5));
  expect(said).toEqual([1]);
  expect(q.pending).toBe(true);
  release();
  await new Promise((r) => setTimeout(r, 5));
  expect(said).toEqual([1, 2, 3, 4]);
  expect(q.pending).toBe(false);
  q.push({ id: 5 }); // the queue drained: at once again
  expect(said).toEqual([1, 2, 3, 4, 5]);
});

test("a done queue still announces a block whose wait failed, and survives a throwing announcer", async () => {
  const said = [];
  const err = console.error;
  console.error = () => {};
  try {
    const q = createDoneQueue((b) => {
      said.push(b.id);
      if (b.id === 2) throw new Error("listener blew up");
    });
    q.push({ id: 1 }, Promise.reject(new Error("capture failed")));
    q.push({ id: 2 }, Promise.resolve().then(() => { throw new Error("placing threw"); }));
    q.push({ id: 3 });
    await new Promise((r) => setTimeout(r, 5));
    expect(said).toEqual([1, 2, 3]);
  } finally {
    console.error = err;
  }
});
