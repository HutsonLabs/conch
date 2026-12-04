// Command blocks — the pure half. Every command OSC 133 delimits (cmdSpans.js)
// becomes a block: its prompt and command line, its output, its exit and how
// long it took. blockView.js draws them over the xterm (a chip on the command
// row, a sticky header while you are scrolled into the output, a selection
// frame, folds) and terminals.js runs the block actions; this file is the
// arithmetic both lean on, plus the completion feed other features read.
// No DOM, no xterm — ui/test/blocks.test.js drives it with {line} markers.
//
// Lines are buffer lines (xterm's absolute row numbers, scrollback included)
// and are read lazily off the span's markers, never stored: xterm keeps
// IMarker.line correct as scrollback trims, so a geometry computed now is
// right now, and the next frame computes it again.
//
// Collapse is a view filter. A folded block's output rows are covered, not
// removed — the terminal buffer is the shell's record and nothing here ever
// rewrites it, so unfolding is just drawing less.
//
// --- The API for other features (the run/test gutter, #9) ------------------
//
// A feature that runs something in a shell and wants its result reads it
// here, never by scraping the screen:
//
//   import { nextBlock, onBlockDone } from "./blocks.js";
//   import { runCommandInShell, blockOutput, blocksOf } from "./terminals.js";
//
//   const done = nextBlock(termId, { match: cmd, timeoutMs: 10 * 60_000 });
//   await runCommandInShell(termId, cmd); // subscribe first, then run
//   const block = await done;             // null on timeout / abort
//   if (block) show(block.exit, block.output());
//
//   onBlockDone(cb) -> unsubscribe
//       cb(block) for every command that finished (OSC 133 D after a C) in
//       any shell of any workspace. A bare ⏎ (D without C) is not a block.
//   nextBlock(termId, { match, timeoutMs, signal }) -> Promise<block | null>
//       The next block to finish in `termId` whose command matches: a string
//       (compared trimmed), a RegExp, or a predicate; omitted, any command.
//       Resolves null on timeout (0 = never) or when `signal` aborts.
//   block = { termId, id, command, exit, durationMs, startedAt, endedAt,
//             output() }
//       `exit` is null when the shell never reported one; `output()` reads
//       the rows out of the buffer *now* — call it promptly, scrollback
//       eventually eats them (it is null once they are gone).
//   blocksOf(termId) / blockOutput(termId, id)   (terminals.js)
//       The shell's blocks still on record (oldest first, the running one
//       included) and one block's output text, for a reader that wasn't
//       subscribed when the command ran.
//
// Without shell integration there are no blocks at all, and nextBlock simply
// never resolves on its own — callers pass a timeout.

import { trimOutput } from "./termAsk.js";

const lineOf = (m) => (m && !m.isDisposed && m.line >= 0 ? m.line : null);

/// One span's live geometry, or null when it has scrolled out of the buffer.
///   top     first row of the block (its prompt)
///   cmd     the command row — where the chip sits — or null once trimmed
///   out     inclusive [start, end] of the output rows, or null if none
///   bottom  last row of the block
/// `lastLine` stands in for the bottom of a block still running.
export function blockGeom(span, lastLine) {
  const prompt = lineOf(span.promptMark);
  const cmd = lineOf(span.cmdMark);
  const exec = lineOf(span.execMark);
  let bottom;
  if (span.done) {
    const end = lineOf(span.endMark);
    if (end == null) return null; // its last row went, so every row did
    // D on the buffer's first row: every row the block had sat above it and
    // is gone. That is `clear` — ED 2/3 drop the old rows (markers and all)
    // and home the cursor before D — and without this the cleared command
    // would come back as a one-row block on line 0, its sticky header
    // painted over the new prompt.
    if (end === 0) return null;
    bottom = end - 1;
  } else bottom = lastLine;
  // A head trimmed by scrollback leaves the block starting at the buffer's
  // first row: what is left of it is still a block.
  const top = prompt ?? cmd ?? exec ?? 0;
  const head = cmd ?? prompt;
  // C normally lands on the row after the command; when it lands on the
  // command row itself, the output still starts below it.
  const outStart = head != null && (exec ?? top) <= head ? head + 1 : (exec ?? top);
  bottom = Math.max(bottom, top, head ?? top);
  return {
    id: span.id,
    top,
    cmd: head,
    out: outStart <= bottom ? [outStart, bottom] : null,
    bottom,
    command: span.command ?? "",
    exit: span.exit ?? null,
    durationMs: span.durationMs ?? null,
    startedAt: span.startedAt ?? null,
    endedAt: span.endedAt ?? null,
    done: !!span.done,
  };
}

/// Geometry for every span still in the buffer, oldest first.
export function blockGeoms(spans, lastLine) {
  const out = [];
  for (const s of spans) {
    const g = blockGeom(s, lastLine);
    if (g) out.push(g);
  }
  return out;
}

/// The blocks that have at least one row in the viewport [viewTop, viewTop+rows).
export const visibleBlocks = (geoms, viewTop, rows) =>
  geoms.filter((g) => g.bottom >= viewTop && g.top <= viewTop + rows - 1);

/// The block the sticky header names: the viewport's top row is inside its
/// output and its command row has scrolled off above. `scrolled` is how many
/// output rows are above the viewport. Null when the top of the screen is a
/// prompt, or between blocks.
export function stickyBlock(geoms, viewTop) {
  for (let i = geoms.length - 1; i >= 0; i--) {
    const g = geoms[i];
    if (!g.out || g.out[0] > viewTop || g.out[1] < viewTop) continue;
    if (g.cmd != null && g.cmd >= viewTop) return null;
    return { block: g, scrolled: viewTop - g.out[0] };
  }
  return null;
}

/// ⇧⌘↑ / ⇧⌘↓ (and ⌘↑/⌘↓ while a block is selected): the block to select
/// next. With nothing selected, ↑ picks the lowest block that starts on or
/// above the screen's last row — at the live bottom, the newest — and ↓ the
/// first that starts at or below the screen's top. Stepping ↓ off the newest
/// block clears the selection (back to the prompt); ↑ off the oldest stays.
export function stepBlock(geoms, selId, dir, viewTop = 0, rows = Infinity) {
  if (!geoms.length) return null;
  const i = geoms.findIndex((g) => g.id === selId);
  if (i < 0) {
    if (dir < 0) {
      for (let j = geoms.length - 1; j >= 0; j--) if (geoms[j].top <= viewTop + rows - 1) return geoms[j].id;
      return geoms[0].id;
    }
    return geoms.find((g) => g.top >= viewTop)?.id ?? null;
  }
  const j = i + (dir < 0 ? -1 : 1);
  if (j < 0) return geoms[0].id;
  return j < geoms.length ? geoms[j].id : null;
}

/// "41.2s", "3m 07s".
export function fmtDur(ms) {
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/// The chip on a block's command row: tone (ok / err / unknown / run), a mark,
/// and "0 · 41.2s". A shell that never sent D for it (killed mid-command)
/// has no exit to show, and says so rather than guessing.
export function chipParts({ exit = null, durationMs = null, done = true } = {}) {
  if (!done) return { tone: "run", mark: "●", text: "running" };
  const dur = durationMs != null ? fmtDur(durationMs) : "";
  if (exit == null) return { tone: "unknown", mark: "?", text: dur || "no exit" };
  return {
    tone: exit === 0 ? "ok" : "err",
    mark: exit === 0 ? "✓" : "✗",
    text: dur ? `${exit} · ${dur}` : String(exit),
  };
}

export const foldLabel = (n) => `${n} line${n === 1 ? "" : "s"} folded`;

/// How much of a block's output goes to an agent: its tail — the error is at
/// the end — big enough for a failing test run, small enough that a runaway
/// log doesn't flood the session.
export const AGENT_LINES = 300;
export const AGENT_CHARS = 24_000;

/// A fence that can't be closed by the text inside it: one backtick longer
/// than the longest run in it, never fewer than three.
export function fenceFor(text) {
  let longest = 0;
  for (const m of String(text ?? "").matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}

/// "Send to agent": the command, its exit and its output as one fenced
/// block, worded so the agent knows what it is looking at. No trailing
/// newline and nothing after it — the user types the question.
export function agentMessage({ command = "", exit = null, output = "", earlier = 0, cwd = null } = {}) {
  const body = trimOutput(output, { maxLines: AGENT_LINES, maxChars: AGENT_CHARS, earlier });
  const status = exit == null ? "no exit status reported" : `exit ${exit}`;
  const where = cwd ? ` in ${cwd}` : "";
  const content = [`$ ${command}`.trimEnd(), body].filter(Boolean).join("\n");
  const fence = fenceFor(content);
  return `I ran this in the terminal${where} (${status}):\n\n${fence}console\n${content}\n${fence}`;
}

// --- The completion feed -----------------------------------------------------

const listeners = new Set();

/// Every finished block, as it finishes. Returns the unsubscribe.
export function onBlockDone(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/// terminals.js calls this at D. A throwing listener is logged, not allowed
/// to cost the others their turn.
export function emitBlockDone(block) {
  for (const cb of [...listeners]) {
    try {
      cb(block);
    } catch (e) {
      console.error("onBlockDone listener failed", e);
    }
  }
}

/// One pane's finished blocks, announced (emitBlockDone) in the order they
/// finished. A block may have to wait for something first — `wait`, a
/// promise — and the ones behind it wait
/// with it, so a quick command never overtakes a slow fetch. A wait that
/// rejects (or a fetch that throws) still announces its block, which then
/// reads whatever output it has.
export function createDoneQueue(emit = emitBlockDone) {
  let tail = null; // the last pending announcement, while there is one
  const announce = (block) => {
    try {
      emit(block);
    } catch (e) {
      console.error("block announcement failed", e);
    }
  };
  return {
    push(block, wait = null) {
      if (!wait && !tail) return announce(block); // nothing ahead: now
      const mine = (tail ?? Promise.resolve())
        .then(() => wait)
        .catch((e) => console.error("waiting on a finished block failed", e))
        .then(() => announce(block));
      tail = mine;
      mine.then(() => {
        if (tail === mine) tail = null;
      });
    },
    get pending() {
      return tail != null;
    },
  };
}

function matches(match, command) {
  if (match == null) return true;
  if (typeof match === "function") return !!match(command);
  if (match instanceof RegExp) return match.test(command);
  return String(match).trim() === String(command ?? "").trim();
}

/// The next block to finish in `termId` matching `match`, or null on timeout
/// or abort. Subscribes on the call, so call it before running the command.
export function nextBlock(termId, { match = null, timeoutMs = 0, signal = null } = {}) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = (v) => {
      off();
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(v);
    };
    const onAbort = () => finish(null);
    const off = onBlockDone((b) => {
      if (b.termId === termId && matches(match, b.command)) finish(b);
    });
    if (signal?.aborted) return finish(null);
    signal?.addEventListener("abort", onAbort);
    if (timeoutMs > 0) timer = setTimeout(() => finish(null), timeoutMs);
  });
}
