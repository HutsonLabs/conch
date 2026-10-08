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
  createTmuxStream, splitTitle, exactOutput, resizeLikeTmux, ALT_MARK, DROP_OSC, REFRESH_KEY, COPY_MODE_KEY,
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

// --- Resizing (support/tmux-resize/: the same recording setup — `seq 1 100`,
// `echo aaa`, the client grown 24 → 30 rows, `echo bbb`, shrunk to 20,
// `echo ccc`) -------------------------------------------------------------------

async function replayResize(resizeLike) {
  const require = createRequire(import.meta.url);
  const { Terminal } = require("../vendor/xterm/xterm.js");
  const dir = new URL("./support/tmux-resize/", import.meta.url);
  const phases = JSON.parse(readFileSync(new URL("phases.json", dir), "utf8"));
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, scrollback: 10000 });
  const plain = term.resize.bind(term);
  term.resize = (c, r) => (resizeLike ? resizeLikeTmux(term, plain, c, r, 1) : plain(c, r));
  const stream = createTmuxStream({ rows: () => term.rows });
  const spans = createCmdSpans({});
  term.parser.registerOscHandler(133, (data) => {
    const [kind, code] = data.split(";");
    const mark = term.registerMarker(0);
    if (kind === "A") spans.promptStart(mark);
    else if (kind === "B") spans.commandStart(mark);
    else if (kind === "C") spans.commandExec(mark, 0);
    else if (kind === "D") spans.commandEnd(+code, mark, 1);
    return true;
  });
  const sizes = { grow: 30, shrink: 20 };
  for (const [i, p] of phases.entries()) {
    if (sizes[p]) term.resize(80, sizes[p]);
    const bytes = new Uint8Array(readFileSync(new URL(`${String(i + 1).padStart(2, "0")}-${p}.bin`, dir)));
    await new Promise((r) => term.write(stream.feed(bytes), r));
  }
  const buf = term.buffer.normal;
  const row = (i) => buf.getLine(i).translateToString(true);
  const rows = Array.from({ length: buf.length }, (_, i) => row(i));
  const outs = blockGeoms(spans.blocks(), buf.baseY + buf.cursorY).map((g) => (g.out ? row(g.out[1]) : null));
  const nums = rows.filter((r) => /^\d+$/.test(r));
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
