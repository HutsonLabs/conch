// Pins tmuxStream.js, the filter a tmux client's bytes pass through on their
// way into a pane's xterm (terminals.js), and exactOutput, the block text
// read back out of tmux's history.
//
// The fixtures under support/tmux/ are a real tmux 3.7c client's output,
// recorded per phase through a pty (python pty.fork) on a scratch socket with
// the config render_conf generates, an 80x24 client, and zsh running the
// app's shell-integration snippet (PS1 '$ ', HOST=box, cwd /tmp):
//
//   01 attach   02 `seq 1 5`   03 `echo hello`   04 `seq 1 3000` (a burst:
//   tmux skips lines on screen; cap-burst.txt is `capture-pane -p -J -S -
//   -E -` taken right after it)   05 `vim -u NONE`   06 the refresh key
//   07 `:q!`   08 the refresh key   09 `echo after-vim`
//
// The replay test feeds them through the filter into the vendored xterm, the
// way terminals.js does, and checks what a user would: scrollback, blocks on
// the right rows, vim kept out of the scrollback, and the burst's exact text.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  createTmuxStream, createTmuxSync, splitTitle, exactOutput, resizeLikeTmux, repaintedAway, ALT_MARK, DROP_OSC,
  REFRESH_KEY,
  COPY_MODE_KEY,
} from "../src/tmuxStream.js";
import { createCmdSpans } from "../src/cmdSpans.js";
import { blockGeoms } from "../src/blocks.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const run = (bytes, opts) => {
  const refreshed = [];
  const s = createTmuxStream({ rows: () => 24, onRefresh: () => refreshed.push(1), ...opts });
  return { s, refreshed, out: (str) => dec.decode(s.feed(enc.encode(str))) };
};
const DROP = `\x1b]${DROP_OSC};\x07`;

test("the cue characters match what render_conf writes (shells.rs pins the other side)", () => {
  expect(ALT_MARK).toBe("⁣");
  expect(REFRESH_KEY).toBe("\u{10FFFD}");
  expect(COPY_MODE_KEY).toBe("\u{10FFFC}");
});

test("splitTitle strips the full-screen mark", () => {
  expect(splitTitle(`${ALT_MARK}vim x.js`)).toEqual({ alt: true, title: "vim x.js" });
  expect(splitTitle("zsh")).toEqual({ alt: false, title: "zsh" });
  expect(splitTitle(undefined)).toEqual({ alt: false, title: "" });
});

test("a marked title puts xterm on its alternate screen and back, and asks for a repaint", async () => {
  const { s, refreshed, out } = run();
  expect(out(`a\x1b]0;${ALT_MARK}vim\x07b`)).toBe(`a\x1b]0;${ALT_MARK}vim\x07\x1b[?1049hb`);
  expect(s.alt).toBe(true);
  // The same state again changes nothing; ST-terminated titles count too.
  expect(out(`\x1b]2;${ALT_MARK}vim2\x1b\\`)).toBe(`\x1b]2;${ALT_MARK}vim2\x1b\\`);
  expect(out(`\x1b]0;zsh\x1b\\c`)).toBe(`\x1b]0;zsh\x1b\\\x1b[?1049lc`);
  expect(s.alt).toBe(false);
  await Promise.resolve();
  expect(refreshed.length).toBe(2);
  // Other OSCs (OSC 10 queries, hyperlinks) are not titles.
  expect(out(`\x1b]10;?\x07\x1b]8;;http://x\x07`)).toBe(`\x1b]10;?\x07\x1b]8;;http://x\x07`);
});

test("a title split across chunks still flips at its end", () => {
  const { s } = run();
  const a = dec.decode(s.feed(enc.encode(`\x1b]0;${ALT_MARK}v`)));
  const b = dec.decode(s.feed(enc.encode("im\x07x")));
  expect(a + b).toBe(`\x1b]0;${ALT_MARK}vim\x07\x1b[?1049hx`);
});

test("a run of bare line feeds as tall as the scroll region marks where tmux skipped lines", () => {
  const region = "\x1b[1;23r\x1b[23;1H";
  expect(run().out(`${region}${"\n".repeat(23)}next`)).toBe(`${region}${"\n".repeat(23)}${DROP}next`);
  // Shorter than the region: an ordinary scroll.
  expect(run().out(`${region}${"\n".repeat(22)}next`)).not.toContain(DROP);
  // \r\n rows (a redraw) are not a run.
  expect(run().out(`${region}${"x\r\n".repeat(30)}`)).not.toContain(DROP);
  // A region that doesn't start at the top keeps nothing anyway.
  expect(run().out(`\x1b[2;23r${"\n".repeat(30)}x`)).not.toContain(DROP);
  // No region set: the terminal's height; a run split across chunks counts whole.
  const { s } = run();
  const a = dec.decode(s.feed(enc.encode("\n".repeat(10))));
  const b = dec.decode(s.feed(enc.encode(`${"\n".repeat(14)}y`)));
  expect(a + b).toBe(`${"\n".repeat(24)}${DROP}y`);
  // Never inside a full-screen program.
  const t = run();
  t.out(`\x1b]0;${ALT_MARK}less\x07`);
  expect(t.out(`${region}${"\n".repeat(23)}z`)).not.toContain(DROP);
});

test("a passthrough right behind another goes back where the first one was", () => {
  // tmux 3.7c after zsh's precmd: D at the prompt row, then its reset (which
  // homes the cursor), OSC 7, the reset again, A — straight from a capture.
  const reset = "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[1;1H\x1b[1;24r";
  const bytes = `\x1b[23;1H\x1b]133;D;0\x07${reset}\x1b]7;file://box/tmp\x07${reset}\x1b]133;A\x07${reset}\x1b[23;1H$ `;
  expect(run().out(bytes)).toBe(
    `\x1b[23;1H\x1b]133;D;0\x07\x1b7${reset}\x1b8\x1b]7;file://box/tmp\x07\x1b7${reset}\x1b8\x1b]133;A\x07\x1b7${reset}\x1b[23;1H$ `,
  );
  // Anything drawn or a real move in between: the cursor is tmux's again.
  const moved = `\x1b]133;C\x07${reset}\x1b[5;1Hout\x1b]133;D;0\x07`;
  expect(run().out(moved)).toBe(`\x1b]133;C\x07\x1b7${reset}\x1b[5;1Hout\x1b]133;D;0\x07\x1b7`);
});

test("strings and empty chunks pass straight through", () => {
  const { s } = run();
  expect(s.feed("plain")).toBe("plain");
  const empty = new Uint8Array(0);
  expect(s.feed(empty)).toBe(empty);
  const bytes = enc.encode("no cues here\r\n");
  expect(s.feed(bytes)).toBe(bytes); // untouched chunks are not copied
});

// --- exactOutput ----------------------------------------------------------------

test("exactOutput places a block in tmux's history by its head and tail", () => {
  const history = ["$ ls", "a", "$ seq 1 8", ...Array.from({ length: 8 }, (_, i) => `${i + 1}`), "$ "].join("\n");
  // xterm got rows 1, 2, then a hole, then 7, 8.
  const got = exactOutput({ history, head: ["$ seq 1 8", "1", "2"], cmdLines: 1, tail: ["7", "8"] });
  expect(got).toBe("1\n2\n3\n4\n5\n6\n7\n8");
  // The nearest earlier run of the same command is not the one.
  const twice = ["$ seq 1 8", "1", "2", "7", "8", history].join("\n");
  expect(exactOutput({ history: twice, head: ["$ seq 1 8", "1", "2"], cmdLines: 1, tail: ["7", "8"] }))
    .toBe("1\n2\n3\n4\n5\n6\n7\n8");
});

test("exactOutput matches a command xterm got as two rows and tmux joined (-J)", () => {
  const long = "x".repeat(70);
  const history = [`$ echo ${long}`, long, "more", "end", "$ "].join("\n");
  const got = exactOutput({
    history, head: [`$ echo ${long.slice(0, 72)}`, long.slice(72), long], cmdLines: 2, tail: ["end"],
  });
  expect(got).toBe(`${long}\nmore\nend`);
});

test("exactOutput gives up rather than guess", () => {
  const history = "$ seq 1 8\n1\n2\n3\n$ ";
  expect(exactOutput({ history, head: ["$ seq 1 9", "1"], cmdLines: 1, tail: ["3"] })).toBe(null);
  expect(exactOutput({ history, head: ["$ seq 1 8", "1"], cmdLines: 1, tail: ["99"] })).toBe(null);
  expect(exactOutput({ history, head: [], cmdLines: 1, tail: ["3"] })).toBe(null);
  expect(exactOutput({ history: null, head: ["$ seq 1 8"], cmdLines: 1, tail: ["3"] })).toBe(null);
  // The tail must be near the end: the capture is taken as the block ends.
  const far = `${history}\n${"filler\n".repeat(300)}`;
  expect(exactOutput({ history: far, head: ["$ seq 1 8", "1"], cmdLines: 1, tail: ["3"], near: 50 })).toBe(null);
});

// --- A real tmux client, replayed into xterm -------------------------------------

test("a real tmux client's stream: scrollback, blocks on their rows, vim kept out, the burst recovered", async () => {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../vendor/xterm/xterm.js");
  const dir = new URL("./support/tmux/", import.meta.url);
  const phases = JSON.parse(readFileSync(new URL("phases.json", dir), "utf8"));
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 10000 });
  let refreshes = 0;
  const stream = createTmuxStream({ rows: () => term.rows, onRefresh: () => refreshes++ });
  // terminals.js handleOsc133, minus the DOM: the column for B is read again
  // once the write is parsed (tmux draws the prompt after the B).
  let cmdCol = 0;
  const lines = (s, e) => {
    const b = term.buffer.active, out = [];
    for (let i = s; i <= e; i++) out.push(b.getLine(i).translateToString(true));
    return out;
  };
  const spans = createCmdSpans({
    readCommand: (sp) => term.buffer.active.getLine(sp.cmdMark.line).translateToString(true, cmdCol).trim(),
  });
  const drops = [];
  term.parser.registerOscHandler(133, (data) => {
    const [kind, code] = data.split(";");
    const mark = term.registerMarker(0);
    if (kind === "A") spans.promptStart(mark);
    else if (kind === "B") {
      cmdCol = term.buffer.active.cursorX;
      const once = term.onWriteParsed(() => {
        once.dispose();
        cmdCol = term.buffer.active.cursorX;
      });
      spans.commandStart(mark);
    } else if (kind === "C") spans.commandExec(mark, 0);
    else if (kind === "D") spans.commandEnd(+code, mark, 1);
    return true;
  });
  term.parser.registerOscHandler(DROP_OSC, () => {
    drops.push(term.registerMarker(-term.buffer.active.cursorY));
    return true;
  });
  const screens = {};
  for (const [i, p] of phases.entries()) {
    const bytes = new Uint8Array(readFileSync(new URL(`${String(i + 1).padStart(2, "0")}-${p}.bin`, dir)));
    await new Promise((r) => term.write(stream.feed(bytes), r));
    screens[p] = term.buffer.active.type;
  }
  await Promise.resolve();

  // vim (on tmux's alternate screen) got xterm's; the shell got it back.
  expect(screens.vim).toBe("alternate");
  expect(screens.vimq).toBe("normal");
  expect(refreshes).toBe(2);
  const buf = term.buffer.normal;
  expect(buf.baseY).toBeGreaterThan(100); // the burst scrolled into xterm's scrollback
  const all = lines(0, buf.length - 1);
  expect(all.filter((l) => /^~\s*$/.test(l))).toEqual([]); // vim's tildes stayed off it
  expect(all[buf.length - 1]).toMatch(/^ proj /); // tmux's status row: the screen's last, never scrolled up

  const g = blockGeoms(spans.blocks(), buf.baseY + buf.cursorY);
  const out = (x) => (x.out ? lines(x.out[0], x.out[1]) : []);
  expect(g.map((x) => [x.command, x.exit])).toEqual([
    ["seq 1 5", 0], ["echo hello", 0], ["seq 1 3000", 0], ["vim -u NONE", 0], ["echo after-vim", 0],
  ]);
  expect(out(g[0])).toEqual(["1", "2", "3", "4", "5"]);
  expect(out(g[1])).toEqual(["hello"]);
  expect(out(g[3])).toEqual([]);
  expect(out(g[4])).toEqual(["after-vim"]);
  // The burst: tmux skipped lines on the way, and said where.
  const burst = g[2];
  const shown = out(burst).filter((l) => /^\d+$/.test(l));
  expect(shown.length).toBeLessThan(3000);
  expect(shown.at(-1)).toBe("3000");
  const holes = drops.map((m) => m.line).filter((l) => l > burst.cmd && l <= burst.out[1]);
  expect(holes.length).toBeGreaterThan(0);
  // …and its exact text comes back out of tmux's history.
  const exact = exactOutput({
    history: readFileSync(new URL("cap-burst.txt", dir), "utf8"),
    head: lines(burst.cmd, holes[0] - 1),
    cmdLines: 1,
    tail: lines(holes.at(-1), burst.out[1]),
    near: 72,
  });
  expect(exact).toBe(Array.from({ length: 3000 }, (_, i) => String(i + 1)).join("\n"));
});

// --- Bytes split anywhere --------------------------------------------------------

test("a passthrough split at any byte still goes back where the first one was", () => {
  const reset = "\x1b(B\x1b[m\x1b[?12l\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[1;1H\x1b[1;24r";
  const bytes = enc.encode(
    `\x1b[23;1H\x1b]133;D;0\x07${reset}\x1b]7;file://box/tmp\x07${reset}\x1b]133;A\x07${reset}\x1b[23;1H$ \x1b]0;${ALT_MARK}vim\x07x`,
  );
  const whole = [...createTmuxStream({ rows: () => 24 }).feed(bytes)];
  expect(dec.decode(new Uint8Array(whole))).toContain(`\x1b8\x1b]133;A`);
  expect(dec.decode(new Uint8Array(whole))).toContain(`\x1b8\x1b]7;`);
  for (let k = 1; k < bytes.length; k++) {
    const s = createTmuxStream({ rows: () => 24 });
    expect([...s.feed(bytes.subarray(0, k)), ...s.feed(bytes.subarray(k))]).toEqual(whole);
  }
  // A byte at a time, and in threes.
  for (const n of [1, 3]) {
    const s = createTmuxStream({ rows: () => 24 });
    const got = [];
    for (let o = 0; o < bytes.length; o += n) got.push(...s.feed(bytes.subarray(o, o + n)));
    expect(got).toEqual(whole);
  }
  // An ESC held back at a chunk's end goes out with the next chunk, never
  // twice, and a reset forgets it.
  const s = createTmuxStream({ rows: () => 24 });
  expect([...s.feed(enc.encode("ab\x1b"))]).toEqual([0x61, 0x62]);
  expect(dec.decode(s.feed(enc.encode("[1mc")))).toBe("\x1b[1mc");
  s.feed(enc.encode("\x1b"));
  s.reset();
  expect(dec.decode(s.feed(enc.encode("d")))).toBe("d");
});

// --- The scroll region ------------------------------------------------------------

test("with tmux's status line on, a capped scroll fills the rows above it — region set or not", () => {
  const status = { rows: () => 24, statusRows: () => 1 };
  // Nothing set since a reset (a replay starts mid-stream): the pane's 23 rows.
  expect(run(undefined, status).out(`${"\n".repeat(23)}x`)).toContain(DROP);
  expect(run(undefined, status).out(`${"\n".repeat(22)}x`)).not.toContain(DROP);
  const { s, out } = run(undefined, status);
  out("\x1b[1;20r");
  expect(out(`${"\n".repeat(20)}x`)).toContain(DROP);
  s.reset(); // the region tmux set is forgotten; the pane's comes back
  expect(dec.decode(s.feed(enc.encode(`${"\n".repeat(20)}x`)))).not.toContain(DROP);
  expect(dec.decode(s.feed(enc.encode(`${"\n".repeat(23)}x`)))).toContain(DROP);
  // ESC [ r with no rows is the whole screen.
  const t = run(undefined, status);
  t.out("\x1b[r");
  expect(t.out(`${"\n".repeat(23)}x`)).not.toContain(DROP);
  expect(t.out(`${"\n".repeat(24)}x`)).toContain(DROP);
});

// --- A real tmux client, the snippet as the app hands it out ----------------------

/// Replays one recorded directory (support/<dir>/) the way terminals.js
/// does: the filter, xterm, the span tracker with its blank-row test, the
/// skipped-line marks, and resizes the way tmux does with what it knows
/// about tmux's history (createTmuxSync).
async function replay(dir, { chunk = 0, preamble = null, like = true, known = null } = {}) {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../vendor/xterm/xterm.js");
  const base = new URL(`./support/${dir}/`, import.meta.url);
  const phases = JSON.parse(readFileSync(new URL("phases.json", base), "utf8"));
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 10000 });
  term.options.scrollOnEraseInDisplay = true; // as terminals.js sets it for a tmux client
  const row = (i) => term.buffer.active.getLine(i)?.translateToString(true) ?? "";
  const sync = createTmuxSync(term);
  const overwrites = [];
  let cmdCol = 0;
  const spans = createCmdSpans({
    readCommand: (sp) => row(sp.cmdMark.line).slice(cmdCol).trim(),
    isBlank: (l) => !row(l).trim(),
  });
  const plain = term.resize.bind(term);
  term.resize = (c, r) => (like
    ? resizeLikeTmux(term, plain, c, r, {
      statusRows: 1, known: known ?? sync.known, more: sync.more,
      onOverwrite: (from, to) => {
        overwrites.push([from, to]);
        sync.overwritten();
      },
    })
    : plain(c, r));
  const stream = createTmuxStream({ rows: () => term.rows, statusRows: () => 1 });
  const drops = [];
  term.parser.registerOscHandler(133, (data) => {
    const [kind, code] = data.split(";");
    const mark = term.registerMarker(0);
    if (kind === "A") spans.promptStart(mark);
    else if (kind === "B") {
      cmdCol = term.buffer.active.cursorX;
      spans.commandStart(mark);
    } else if (kind === "C") spans.commandExec(mark, 0);
    else if (kind === "D") spans.commandEnd(+code, mark, 1);
    return true;
  });
  term.parser.registerOscHandler(DROP_OSC, () => {
    drops.push(term.registerMarker(-term.buffer.active.cursorY));
    sync.skipped();
    return true;
  });
  const write = (b) => new Promise((r) => term.write(b, r));
  if (preamble) await write(preamble);
  const sizes = { grow: 30, shrink: 20 };
  for (const [i, p] of phases.entries()) {
    if (sizes[p]) term.resize(80, sizes[p]);
    const bytes = new Uint8Array(readFileSync(new URL(`${String(i + 1).padStart(2, "0")}-${p}.bin`, base)));
    const parts = [];
    for (let o = 0; o < bytes.length; o += chunk || bytes.length) parts.push(bytes.subarray(o, o + (chunk || bytes.length)));
    for (const part of parts) term.write(stream.feed(part));
    await write(new Uint8Array(0));
    sync.drawn();
    // terminals.js checkRepaint: blocks a resize's repaint painted over go.
    for (const [from, to] of overwrites) {
      spans.dropIf((s) => repaintedAway(s, from, to, (a, b) => {
        let t = "";
        for (let l = a; l <= b; l++) t += row(l);
        return t;
      }));
    }
  }
  const buf = term.buffer.normal;
  const rows = Array.from({ length: buf.length }, (_, i) => row(i));
  const geoms = blockGeoms(spans.blocks(), buf.baseY + buf.cursorY);
  const out = (g) => (g.out ? rows.slice(g.out[0], g.out[1] + 1) : []);
  // The pane's rows on screen (the status line is the last).
  const screen = rows.slice(buf.baseY, buf.baseY + term.rows - 1).map((l) => l.trimEnd());
  return { term, rows, geoms, out, drops, overwrites, screen, base };
}

/// tmux's own idea of the pane's screen: the last rows of its capture.
function tmuxScreen(base, file, paneRows) {
  const lines = readFileSync(new URL(file, base), "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-paneRows).map((l) => l.trimEnd());
}

test("the app's snippet under a real tmux: marks on their rows, blank lines skipped quietly", async () => {
  // support/tmux-marks/: zsh with the snippet terminals.js hands out, a
  // two-line prompt ("top-line", then "$ "): `seq 1 5`, `echo hello`, a bare
  // Enter, 50 blank lines (`printf '\n%.0s' {1..50}`), `seq 1 23`, `echo after`.
  // The first prompt was drawn before the client attached, so `seq 1 5`
  // arrives as C without A (a synthesized span, no command line).
  const r = await replay("tmux-marks");
  const rows = (g) => r.out(g);
  expect(r.geoms.map((g) => [g.command, g.exit])).toEqual([
    ["", 0], ["echo hello", 0], ["printf '\\n%.0s' {1..50}", 0], ["seq 1 23", 0], ["echo after", 0],
  ]);
  // B (and so each block's command row) is the prompt's second line.
  for (const g of r.geoms.slice(1)) {
    expect(r.rows[g.cmd]).toBe(`$ ${g.command}`);
    expect(r.rows[g.top]).toBe("top-line");
  }
  expect(rows(r.geoms[0])).toEqual(["1", "2", "3", "4", "5"]);
  expect(rows(r.geoms[1])).toEqual(["hello"]);
  expect(rows(r.geoms[3])).toEqual(Array.from({ length: 23 }, (_, i) => String(i + 1)));
  expect(rows(r.geoms[4])).toEqual(["after"]);
  // The blank lines: tmux scrolled a screenful and skipped the rest, so the
  // row after the hole is marked — and every row from there down is blank,
  // which is what keeps terminals.js from saying lines are missing.
  const blanks = r.geoms[2];
  expect(rows(blanks).length).toBeLessThan(50);
  expect(rows(blanks).every((l) => l === "")).toBe(true);
  const holes = r.drops.filter((m) => m.line > blanks.cmd && m.line <= blanks.out[1]);
  expect(holes.length).toBeGreaterThan(0);
  // Fed in any chunking, the same rows.
  for (const chunk of [1, 5, 64]) {
    const c = await replay("tmux-marks", { chunk });
    expect(c.geoms.map((g) => [g.top, g.cmd, g.out])).toEqual(r.geoms.map((g) => [g.top, g.cmd, g.out]));
  }
});

test("a real burst fed in small chunks lands its marks where it does whole", async () => {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../vendor/xterm/xterm.js");
  const dir = new URL("./support/tmux/", import.meta.url);
  const phases = JSON.parse(readFileSync(new URL("phases.json", dir), "utf8"));
  const lines = async (chunk) => {
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 10000 });
    const stream = createTmuxStream({ rows: () => term.rows, statusRows: () => 1 });
    const marks = [];
    term.parser.registerOscHandler(133, (data) => {
      marks.push(`${data.split(";")[0]}@${term.registerMarker(0).line}`);
      return true;
    });
    for (const [i, p] of phases.entries()) {
      const bytes = new Uint8Array(readFileSync(new URL(`${String(i + 1).padStart(2, "0")}-${p}.bin`, dir)));
      for (let o = 0; o < bytes.length; o += chunk) term.write(stream.feed(bytes.subarray(o, o + chunk)));
    }
    await new Promise((r) => term.write(new Uint8Array(0), r));
    return marks;
  };
  const whole = await lines(1 << 20);
  expect(await lines(7)).toEqual(whole);
  expect(await lines(2)).toEqual(whole);
});

// --- Resizing (support/tmux-resize/: the same recording setup — `seq 1 100`,
// `echo aaa`, the client grown 24 → 30 rows, `echo bbb`, shrunk to 20,
// `echo ccc`) -------------------------------------------------------------------

async function replayResize(resizeLike) {
  const r = await replay("tmux-resize", { like: resizeLike });
  const outs = r.geoms.map((g) => (g.out ? r.rows[g.out[1]] : null));
  const nums = r.rows.filter((x) => /^\d+$/.test(x));
  return { outs, dupes: nums.length - new Set(nums).size };
}

test("resized like tmux, the blocks on screen keep their rows and nothing is scrolled back twice", async () => {
  const like = await replayResize(true);
  expect(like.outs).toEqual(["100", "aaa", "bbb", "ccc"]);
  expect(like.dupes).toBe(0);
  // What a plain xterm resize does with the same bytes: tmux pulls lines
  // back onto the taller screen and xterm doesn't, so the repaint lands
  // rows away from the markers, and the pulled lines are in the scrollback
  // twice.
  const plain = await replayResize(false);
  expect(plain.outs).not.toEqual(["100", "aaa", "bbb", "ccc"]);
  expect(plain.dupes).toBeGreaterThan(0);
});

test("grown after tmux skipped lines: xterm pulls as tmux does, and drops the marks on rows tmux repaints", async () => {
  // support/tmux-resize-drop/: `seq 1 3000 | cat` (tmux skips most of it on
  // screen), `echo aaa`, grown 24 → 30, `echo bbb`; cap-echob.txt is tmux's
  // capture after it.
  const r = await replay("tmux-resize-drop");
  expect(r.drops.length).toBeGreaterThan(0);
  // tmux pulled more of its history than xterm's scrollback is known to
  // match: those top rows were painted over, and said so.
  expect(r.overwrites.length).toBe(1);
  // xterm's screen is tmux's, row for row, and every block still ends on
  // its own text.
  expect(r.screen).toEqual(tmuxScreen(r.base, "cap-echob.txt", 29));
  expect(r.geoms.map((g) => [g.command, g.out ? r.rows[g.out[1]] : null])).toEqual([
    ["", "3000"], ["echo aaa", "aaa"], ["echo bbb", "bbb"],
  ]);
  for (const g of r.geoms.slice(1)) expect(r.rows[g.cmd]).toBe(`$ ${g.command}`);
});

test("grown over a restored snapshot on a fresh window: nothing pulled, nothing lost, blocks in place", async () => {
  // support/tmux-resize-fresh/: a new window — `echo aaa`, grown 24 → 30,
  // `echo bbb` — under 40 lines of a restored snapshot. tmux has no
  // history to pull; xterm's lines above the attach are not tmux's.
  const preamble = `${Array.from({ length: 40 }, (_, i) => `pre-${i + 1}`).join("\r\n")}\r\n`;
  const r = await replay("tmux-resize-fresh", { preamble });
  expect(r.screen).toEqual(tmuxScreen(r.base, "cap-echob.txt", 29));
  const pre = r.rows.filter((l) => l.startsWith("pre-"));
  expect(pre).toEqual(Array.from({ length: 40 }, (_, i) => `pre-${i + 1}`));
  expect(r.geoms.map((g) => [g.command, r.out(g)])).toEqual([["", ["aaa"]], ["echo bbb", ["bbb"]]]);
  // Pulling as if the snapshot were tmux's history (the old rule): tmux's
  // repaint lands on the pulled snapshot lines, which are gone, and on
  // blocks that now sit rows below their text.
  const old = await replay("tmux-resize-fresh", { preamble, known: Infinity });
  expect(old.rows.filter((l) => l.startsWith("pre-")).length).toBeLessThan(40);
  expect(old.geoms.map((g) => [g.command, old.out(g)])).not.toEqual([["", ["aaa"]], ["echo bbb", ["bbb"]]]);
});

test("not pulled when tmux did pull: the blocks its repaint shifted off their commands go, the rest stand", async () => {
  // support/tmux-resize/ again, told nothing in xterm's scrollback is known
  // to be tmux's: xterm grows without pulling, tmux pulls 6 lines and
  // repaints every row 6 lower than xterm's markers.
  const r = await replay("tmux-resize", { known: 0 });
  expect(r.overwrites.length).toBeGreaterThan(0);
  expect(r.geoms.length).toBeLessThan(4);
  for (const g of r.geoms) if (g.command) expect(r.rows[g.cmd]).toContain(g.command);
});

test("repaintedAway: a block whose command row in the range no longer reads its command", () => {
  const mk = (line) => ({ line, isDisposed: false });
  const span = { command: "echo aaa", cmdMark: mk(10), execMark: mk(11) };
  const text = { 10: "$ echo aaa" };
  const rowsText = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => text[a + i] ?? "").join("");
  expect(repaintedAway(span, 0, 20, rowsText)).toBe(false);
  text[10] = "97";
  expect(repaintedAway(span, 0, 20, rowsText)).toBe(true);
  expect(repaintedAway(span, 11, 20, rowsText)).toBe(false); // its row is outside
  expect(repaintedAway({ ...span, command: "" }, 0, 20, rowsText)).toBe(false); // nothing to check
  // A command wrapped over two rows is read across both.
  const long = { command: "echo aaaa bbbb", cmdMark: mk(5), execMark: mk(7) };
  Object.assign(text, { 5: "$ echo aaaa", 6: " bbbb" });
  expect(repaintedAway(long, 0, 20, rowsText)).toBe(false);
});

test("createTmuxSync counts the lines scrolled since the client drew its screen or tmux skipped some", async () => {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../vendor/xterm/xterm.js");
  const term = new Terminal({ cols: 20, rows: 5, allowProposedApi: true, scrollback: 100 });
  const write = (s) => new Promise((r) => term.write(s, r));
  const sync = createTmuxSync(term);
  expect([sync.known, sync.more]).toEqual([0, false]);
  await write("a\r\nb\r\nc\r\nd\r\ne\r\nf\r\ng"); // a snapshot: 2 lines in scrollback
  sync.drawn(); // the client drew its screen
  expect(sync.known).toBe(0);
  await write("\r\nh\r\ni");
  expect(sync.known).toBe(2);
  sync.drawn(); // later writes don't move the start
  expect(sync.known).toBe(2);
  sync.skipped();
  expect([sync.known, sync.more]).toEqual([0, true]);
  await write("\r\nj");
  expect(sync.known).toBe(1);
  sync.overwritten();
  expect([sync.known, sync.more]).toEqual([0, true]);
  sync.reset();
  expect([sync.known, sync.more]).toEqual([0, false]);
});

test("resizeLikeTmux pulls only what is known to match, unless tmux certainly pulls too", () => {
  // A stand-in xterm: the buffer fields resizeLikeTmux reads and xterm's
  // own growth rule (pull while the cursor is on the last line).
  const fake = (rows, ybase, y) => {
    const buf = { y, ybase };
    const term = { rows, buffer: { active: { type: "normal" } }, _core: { _bufferService: { buffer: buf } } };
    const resize = (_c, r) => {
      for (let n = term.rows; n < r; n++) {
        if (buf.ybase > 0 && buf.y === n - 1) {
          buf.ybase--;
          buf.y++;
        }
      }
      term.rows = r;
    };
    return { term, buf, resize };
  };
  const grow = (opts) => {
    const f = fake(24, 100, 10);
    const hit = [];
    resizeLikeTmux(f.term, f.resize, 80, 30, { ...opts, onOverwrite: (a, b) => hit.push([a, b]) });
    return { pulled: 100 - f.buf.ybase, hit, y: f.buf.y };
  };
  expect(grow({ known: 50 })).toEqual({ pulled: 6, hit: [], y: 16 });
  expect(grow({ known: 2, more: true })).toEqual({ pulled: 6, hit: [[94, 98]], y: 16 });
  expect(grow({ known: 2, more: false })).toEqual({ pulled: 0, hit: [[100, 130]], y: 10 });
  expect(grow({})).toEqual({ pulled: 6, hit: [], y: 16 }); // nothing said: as before
});
