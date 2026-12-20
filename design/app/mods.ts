// Claude Code mods in the clickable app's demo shell (app/demo.ts): ten
// proposed plugins of TypeScript hooks for Claude Code in Conch, each played
// as a scene. `claude mods` lists them, `claude mod <n>` plays one and
// `claude mod all` plays them back to back.
//
// A scene is a made-up Claude Code session drawn the way the TUI draws it
// (⏺ tool rows, ⎿ results, the prompt box) on the alternate screen, with the
// mod's own UI where a mod would put it: a band above the prompt, a boxed
// column on the right, an entry on the status line, a toast, a guard's deny,
// a slash command's output. Every frame is drawn whole from the scene's
// state, at the pane's size, so a resize or a split redraws cleanly.
//
// Where the mod would reach Conch, the scene does it for real, through
// ModIO: the escape sequences Conch reads (OSC 0 titles, OSC 9;4 progress,
// OSC 9 messages and BEL marking the tab, OSC 7501 program status, OSC 11/12
// colours) go out in the pane's output, and the demo backend turns the rest
// into the events the app already listens for: a split opens a real panel
// beside the pane (menu://action new-panel), a touched file is revealed in
// the Files sidebar (ide://tool_call openFile), a detached agent joins the
// agents list, and the scene's screen and title feed the Sessions view as a
// card of its own. The outputs, files and hosts are made up; the secret
// values are fake.
//
// Deterministic: no randomness, and every wait goes through ModIO.delay, so
// a test can run a scene at speed 0 (ui/test/designMods.test.js).

export type StatusRecord = {
  id: string | null;
  state: "idle" | "working" | "done" | "blocked" | "error";
  kind: "permission" | "question" | "auth" | null;
  app: string | null;
  title: string | null;
  msg: string | null;
  progress: number | null;
};

export type Pane = { write(s: string): void };

export type ModIO = {
  cols(): number;
  rows(): number;
  /// Bytes to the pane.
  write(s: string): void;
  /// A wait, at the demo's speed.
  delay(ms: number): Promise<void>;
  /// The pane's program status records changed (as the holder reports them).
  status(records: StatusRecord[]): void;
  /// A shell beside this one (the sibling panel, opened once and reused), or
  /// null when the app didn't open one.
  split(): Promise<Pane | null>;
  /// Show a repo file (relative path) in the Files sidebar.
  reveal(path: string): void;
  /// A detached agent appears in the agents list.
  detach(row: unknown): void;
  /// The scene's title and screen as text, for the Sessions view; nulls when it ends.
  live(title: string | null, screen: string | null): void;
};

export const MODS = [
  { id: "status-bridge", name: "Status bridge", line: "Claude's turn drives the tab: working, blocked on a permission, done (OSC 7501, 9;4)" },
  { id: "pane-mentions", name: "@pane mentions", line: "@pane:<name> attaches another Conch pane's screen to your prompt" },
  { id: "sibling-runner", name: "Sibling-pane runner", line: "`cmd &` becomes `conch split -- cmd`; Claude waits on the pane, not a dead job" },
  { id: "collision-guard", name: "Multi-agent collision guard", line: "pauses an edit to a file another agent changed minutes ago" },
  { id: "cache-keeper", name: "Cache keeper band", line: "context, 5h and weekly limits, and the prompt cache's countdown, above the prompt" },
  { id: "touch-map", name: "Touch map pane", line: "a column of every file read, edited or created this session, with ⌘⇧Y Review" },
  { id: "secret-shield", name: "Secret shield", line: "denies a command that would print a secret, redacts one in tool output" },
  { id: "host-theme", name: "Host-tinted theme + band", line: "host, jj change and workspace in a band; the accent follows the host" },
  { id: "detach", name: "/detach", line: "moves the session to a detached Conch agent that keeps working" },
  { id: "kit-guard", name: "kit-in-a-mod", line: "kit's guard in-process (no git writes in a jj repo) and a SessionStart banner" },
];

const PLUGIN = "~/.claude/plugins/conch-mods";

/* ---- styles ---- */

const ESC = "\x1b[";
const R = `${ESC}0m`;
const fg = (n: number, s: string) => `${ESC}38;5;${n}m${s}${R}`;
const dim = (s: string) => `${ESC}2m${s}${R}`;
const bold = (s: string) => `${ESC}1m${s}${R}`;
const ORANGE = 209, GRAY = 244, GREEN = 114, RED = 203, YELLOW = 221, BLUE = 75, VIOLET = 141, WHITE = 255;
const HEX: Record<number, string> = { [ORANGE]: "#ff875f", [RED]: "#ff5f5f" };

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const plain = (s: string) => s.replace(ANSI, "");
const vlen = (s: string) => [...plain(s)].length;

/// `s` cut or padded to exactly `w` columns, its styles kept.
function fit(s: string, w: number): string {
  let out = "", n = 0, i = 0;
  while (i < s.length && n < w) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(s.slice(i, i + 24));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    i += ch.length;
    n++;
  }
  return out + R + " ".repeat(Math.max(0, w - n));
}

/// A transcript line wrapped at `w` columns, on a space where there is one,
/// its continuation rows indented under the text (past `⏺ ` or `  ⎿  `) and
/// in the style that was on where it broke.
function wrap(s: string, w: number): string[] {
  if (vlen(s) <= w) return [s];
  const p = plain(s);
  const indent = /^[⏺>] /.test(p) ? 2 : /^ {2}⎿ {2}| {5}/.test(p) ? 5 : 0;
  const rows: string[] = [];
  let cur = "", n = 0, sgr = "", lastSpace = -1, i = 0;
  while (i < s.length) {
    const m = s[i] === "\x1b" ? /^\x1b\[[0-9;?]*m/.exec(s.slice(i, i + 24)) : null;
    if (m) {
      cur += m[0];
      sgr = m[0] === R ? "" : sgr + m[0];
      i += m[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    i += ch.length;
    if (n >= w) {
      const head = lastSpace > (rows.length ? indent : 0) ? cur.slice(0, lastSpace) : cur;
      const tail = lastSpace > (rows.length ? indent : 0) ? cur.slice(lastSpace + 1) : "";
      rows.push(head + R);
      cur = " ".repeat(indent) + sgr + tail;
      n = vlen(cur);
      lastSpace = -1;
    }
    if (ch === " ") lastSpace = cur.length;
    cur += ch;
    n++;
  }
  rows.push(cur);
  return rows;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const osc = (s: string) => `\x1b]${s}\x07`;

/// A ▰▱ meter, coloured by how full it is.
function meter(frac: number, w: number) {
  const on = Math.round(Math.max(0, Math.min(1, frac)) * w);
  const col = frac < 0.6 ? GREEN : frac < 0.8 ? YELLOW : RED;
  return fg(col, "▰".repeat(on)) + fg(238, "▱".repeat(w - on));
}

/* ---- a frame ---- */

type Side = { title: string; rows: string[]; foot?: string };
type Box = { lines: string[]; border: number };

type Frame = {
  log: string[];
  spin: string | null;
  band: string[];
  chips: string[];
  input: string;
  box: Box | null;
  below: string[];
  statusR: string;
  hint: string | null;
  side: Side | null;
  toast: { lines: string[]; color: number } | null;
  accent: number;
};

function render(f: Frame, cols: number, rows: number): { text: string; screen: string } {
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const sideW = f.side ? Math.max(24, Math.min(40, Math.floor(cols * 0.34))) : 0;
  const W = cols - (sideW ? sideW + 1 : 0);
  const box = (inner: string[], col: number) => [
    fg(col, "╭" + "─".repeat(W - 2) + "╮"),
    ...inner.map((l) => fg(col, "│") + " " + fit(l, W - 4) + " " + fg(col, "│")),
    fg(col, "╰" + "─".repeat(W - 2) + "╯"),
  ];

  const bottom: string[] = [];
  if (f.spin) bottom.push(f.spin);
  bottom.push("");
  bottom.push(...f.band, ...f.chips);
  const promptAt = bottom.length + 1;
  if (f.box) bottom.push(...box(f.box.lines, f.box.border));
  else bottom.push(...box([`${fg(WHITE, ">")} ${f.input}`], f.accent === ORANGE ? GRAY : f.accent));
  if (f.below.length) bottom.push(...f.below);
  else {
    const left = dim("  ? for shortcuts");
    const gap = W - vlen(left) - vlen(f.statusR) - 1;
    bottom.push(left + " ".repeat(Math.max(1, gap)) + f.statusR);
  }
  if (f.hint) bottom.push(f.hint);

  const room = Math.max(0, rows - bottom.length);
  const top = f.log.slice(-rows).flatMap((l) => wrap(l, W)).slice(-room);
  const left = [...top, ...bottom];
  const cursorRow = f.box || f.hint ? -1 : top.length + promptAt;
  while (left.length < rows) left.push("");

  const tw = f.toast ? Math.min(W - 6, Math.max(...f.toast.lines.map(vlen)) + 4) : 0;
  const toast = f.toast
    ? [
        fg(f.toast.color, "╭" + "─".repeat(tw - 2) + "╮"),
        ...f.toast.lines.map((l) => fg(f.toast!.color, "│") + " " + fit(l, tw - 4) + " " + fg(f.toast!.color, "│")),
        fg(f.toast.color, "╰" + "─".repeat(tw - 2) + "╯"),
      ]
    : [];

  const sideRow = (r: number) => {
    const s = f.side!;
    const col = GRAY;
    if (r === 0) {
      const t = ` ${s.title} `;
      return fg(col, "╭─") + bold(t) + fg(col, "─".repeat(Math.max(0, sideW - 3 - vlen(t))) + "╮");
    }
    if (r === rows - 1) return fg(col, "╰" + "─".repeat(sideW - 2) + "╯");
    const footAt = rows - 2;
    const body = r === footAt && s.foot ? s.foot : s.rows[r - 1] ?? "";
    return fg(col, "│") + fit(" " + body, sideW - 2) + fg(col, "│");
  };

  const out = left.slice(0, rows).map((l, r) => {
    let row: string;
    if (toast.length && r >= 1 && r <= toast.length) row = fit(l, W - tw - 1) + " " + toast[r - 1];
    else row = fit(l, W);
    if (sideW) row += " " + sideRow(r);
    return row;
  });
  let text = `${ESC}?25l${ESC}H` + out.join("\r\n");
  if (cursorRow >= 0 && cursorRow < rows) text += `${ESC}${cursorRow + 1};${5 + vlen(f.input)}H${ESC}?25h`;
  return { text, screen: out.map((l) => plain(l).trimEnd()).join("\n") };
}

/* ---- a scene ---- */

const STOP = Symbol("stop");
const SKIP = Symbol("skip");

type Ctl = { stop: boolean; skip: boolean; records: StatusRecord[] };

class Scene {
  f: Frame = {
    log: [], spin: null, band: [], chips: [], input: "", box: null, below: [], statusR: "",
    hint: null, side: null, toast: null, accent: ORANGE,
  };
  task = "Claude Code";
  shown = "";
  /// Ticking state (the cache keeper's countdown): seconds of scene time.
  clock = 0;
  warp = 1;
  ticking = false;
  bandFn: (() => string[]) | null = null;
  onDraw: (() => void) | null = null;

  constructor(public io: ModIO, private ctl: Ctl) {}

  check() {
    if (this.ctl.stop) throw STOP;
    if (this.ctl.skip) throw SKIP;
  }

  draw() {
    if (this.bandFn) this.f.band = this.bandFn();
    this.onDraw?.();
    const { text, screen } = render(this.f, this.io.cols(), this.io.rows());
    this.io.write(text);
    this.io.live(this.shown || null, screen);
  }

  async wait(ms: number) {
    while (ms > 0) {
      const step = this.ticking ? Math.min(ms, 250) : ms;
      await this.io.delay(step);
      this.check();
      ms -= step;
      this.clock += (step / 1000) * this.warp;
      if (this.ticking) this.draw();
    }
  }

  /* -- the transcript -- */

  log(...lines: string[]) {
    this.f.log.push(...lines);
    this.draw();
  }
  welcome(n: number) {
    const m = MODS[n - 1];
    const w = 52;
    const row = (s: string) => fg(ORANGE, "│") + " " + fit(s, w - 4) + " " + fg(ORANGE, "│");
    this.f.log.push(
      fg(ORANGE, "╭" + "─".repeat(w - 2) + "╮"),
      row(`${fg(ORANGE, "✻")} Welcome to ${bold("Claude Code")}!`),
      row(""),
      row(dim("  /help for help, /status for your setup")),
      row(""),
      row(dim("  cwd: ~/code/conch")),
      fg(ORANGE, "╰" + "─".repeat(w - 2) + "╯"),
      "",
      dim(` ※ ${m.name} (mod ${n} of 10) — ${PLUGIN}/${m.id}`),
      "",
    );
    this.draw();
  }
  user(text: string) {
    this.log(`${fg(GRAY, ">")} ${fg(250, text)}`, "");
  }
  say(text: string) {
    this.log(`${fg(WHITE, "⏺")} ${text}`, "");
  }
  tool(name: string, arg: string) {
    this.log(`${fg(ORANGE, "⏺")} ${bold(name)}(${arg})`);
  }
  out(...lines: string[]) {
    const style = (l: string) => (l.includes("\x1b") ? l : dim(l));
    this.log(...lines.map((l, i) => (i === 0 ? `  ${dim("⎿")}  ` : "     ") + style(l)), "");
  }
  deny(...lines: string[]) {
    this.out(...lines.map((l, i) => (i === 0 ? fg(RED, "✗ " + l) : fg(RED, "  ") + l)));
  }
  diff(file: string, rows: [string, number, string][]) {
    const adds = rows.filter((r) => r[0] === "+").length, dels = rows.filter((r) => r[0] === "-").length;
    const num = (n: number) => String(n).padStart(5);
    this.out(
      `Updated ${bold(file)} with ${adds} addition${adds === 1 ? "" : "s"} and ${dels} removal${dels === 1 ? "" : "s"}`,
      ...rows.map(([k, n, t]) =>
        k === "+" ? `${ESC}48;5;22m${num(n)} + ${t} ${R}` : k === "-" ? `${ESC}48;5;52m${num(n)} - ${t} ${R}` : dim(`${num(n)}   ${t}`),
      ),
    );
  }

  /* -- the prompt -- */

  async type(text: string, each = 38) {
    for (const ch of text) {
      this.f.input += ch;
      this.draw();
      await this.wait(each);
    }
  }
  async send() {
    const t = this.f.input;
    this.f.input = "";
    this.f.chips = [];
    this.f.below = [];
    this.user(t);
    await this.wait(250);
  }
  async spin(label: string, ms: number) {
    const frames = "✢✳✶✻✽✻✶✳";
    for (let t = 0, k = 0; t < ms; t += 150, k++) {
      this.f.spin = `${fg(ORANGE, frames[k % frames.length])} ${fg(ORANGE, label + "…")} ${dim(`(${Math.floor(t / 1000)}s · esc to interrupt)`)}`;
      this.title(`${Math.floor(t / 960) % 2 ? "◑" : "◐"} ${this.task}`);
      this.draw();
      await this.wait(150);
    }
    this.f.spin = null;
    this.draw();
  }
  /// A dialog in place of the prompt; the selection walks `moves` (option
  /// indexes, the last one taken), with `extra` lines shown under the
  /// options once the selection reaches `extraAt`.
  async choose(head: string[], options: string[], moves: number[], border = BLUE, extra?: { at: number; lines: string[] }) {
    let sel = 0, shown = false;
    const draw = () => {
      this.f.box = {
        border,
        lines: [
          ...head,
          ...options.map((o, i) => (i === sel ? fg(BLUE, `❯ ${i + 1}. ${o}`) : `  ${i + 1}. ${o}`)),
          ...(shown && extra ? ["", ...extra.lines] : []),
        ],
      };
      this.draw();
    };
    draw();
    await this.wait(1800);
    for (const m of moves) {
      while (sel !== m) {
        sel += m > sel ? 1 : -1;
        draw();
        await this.wait(450);
      }
      await this.wait(500);
      if (extra && m === extra.at) {
        shown = true;
        draw();
        await this.wait(2600);
      }
    }
    this.f.box = null;
    this.draw();
    return sel;
  }

  /* -- Conch's chrome, for real -- */

  title(t: string) {
    if (t === this.shown) return;
    this.shown = t;
    this.io.write(osc(`0;${t}`));
  }
  progress(state: 0 | 1 | 2 | 3 | 4, pct?: number) {
    this.io.write(osc(`9;4;${state}${pct == null ? "" : ";" + Math.round(pct)}`));
  }
  notify(text: string) {
    this.io.write(osc(`9;${text}`) + "\x07");
  }
  state(state: StatusRecord["state"], opt: { kind?: StatusRecord["kind"]; msg?: string } = {}) {
    let body = `state=${state}:app=claude:title=${b64(this.task)}`;
    if (opt.kind) body += `:kind=${opt.kind}`;
    if (opt.msg) body += `:msg=${b64(opt.msg)}`;
    this.io.write(osc(`7501;${body}`));
    const rec: StatusRecord = { id: null, state, kind: opt.kind ?? null, app: "claude", title: this.task, msg: opt.msg ?? null, progress: null };
    this.ctl.records = [rec];
    this.io.status(this.ctl.records);
  }
  /// The turn starts: the title spins, Conch hears working.
  start(task: string) {
    this.task = task;
    this.title(`◐ ${task}`);
    this.state("working");
  }
  /// The turn ends: the idle title, Conch hears done.
  finish(msg: string) {
    this.title(`✳ ${this.task}`);
    this.state("done", { msg });
  }
  async toast(lines: string[], color: number, ms = 2600) {
    this.f.toast = { lines, color };
    this.draw();
    await this.wait(ms);
    this.f.toast = null;
    this.draw();
  }
}

/* ---- the scenes ---- */

const SCENES: ((sc: Scene) => Promise<void>)[] = [];

// 1. Status bridge: Stop/Notification/PreToolUse hooks write OSC 7501 (and
// the title and 9;4 progress) to the tty, so the tab, the notch and the
// Sessions view know where the turn is without reading the screen.
SCENES.push(async (sc) => {
  const entry = (s: string) => (sc.f.statusR = `${dim("conch")} ${s}`);
  entry(fg(GRAY, "○ idle"));
  sc.welcome(1);
  await sc.type("fix the flaky minimap test");
  await sc.send();
  sc.start("Fix the flaky minimap test");
  sc.progress(3);
  entry(fg(YELLOW, "● working") + dim(" ⇢ OSC 7501"));
  await sc.spin("Reading", 1500);
  sc.tool("Read", "ui/test/minimap.test.js");
  sc.out("Read 212 lines");
  sc.tool("Search", 'pattern: "requestAnimationFrame", path: "ui/src"');
  sc.out("Found 3 files");
  await sc.spin("Thinking", 1600);
  sc.say("The test reads the canvas before the first frame is painted. I'll await a frame first, then run the suite.");
  sc.tool("Update", "ui/test/minimap.test.js");
  sc.diff("ui/test/minimap.test.js", [[" ", 86, "  mm.scrollTo(caret);"], ["+", 87, "  await nextFrame();"], [" ", 88, "  expect(mm.firstRow).toBe(0);"]]);
  await sc.spin("Running", 700);
  // Blocked on a permission: the tab is marked and Conch hears blocked.
  sc.state("blocked", { kind: "permission", msg: "Bash: bun test ui/test/minimap.test.js" });
  sc.progress(4);
  sc.notify("Claude needs your permission: bun test ui/test/minimap.test.js");
  sc.title(`✳ ${sc.task}`);
  entry(fg(ORANGE, "◆ blocked · permission") + dim(" ⇢ OSC 7501"));
  await sc.choose(
    [bold("Bash command"), "", "  bun test ui/test/minimap.test.js", dim("  Run the minimap suite"), "", "Do you want to proceed?"],
    ["Yes", "Yes, and don't ask again for bun test commands", `No, and tell Claude what to do differently ${dim("(esc)")}`],
    [0],
  );
  sc.state("working");
  entry(fg(YELLOW, "● working") + dim(" ⇢ OSC 7501"));
  sc.tool("Bash", "bun test ui/test/minimap.test.js");
  for (const p of [25, 50, 75, 100]) {
    sc.progress(1, p);
    await sc.spin("Running", 400);
  }
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Ran 12 tests across 1 file. [184ms]");
  sc.say("Fixed: the test now awaits the first frame. 12/12 pass.");
  sc.progress(0);
  sc.finish("Fixed the minimap flake — 12/12 pass");
  sc.notify("Claude is done: fixed the minimap flake — 12/12 pass");
  entry(fg(GREEN, "✓ done") + dim(" ⇢ OSC 7501"));
  sc.draw();
});

// 2. @pane mentions: a UserPromptSubmit hook expands @pane:<name> with
// `conch read`, and the mod's autocomplete lists the workspace's panes.
SCENES.push(async (sc) => {
  sc.welcome(2);
  const tests = await sc.io.split();
  const fail = [
    "\x1b]0;tests\x07\x1b[H\x1b[2J\x1b[35m~/c/conch\x1b[0m \x1b[34mmain\x1b[0m ❯ bun test --watch ui/test/minimap.test.js\r\n",
    "bun test v1.3.4\r\n\r\nui/test/minimap.test.js:\r\n",
    "\x1b[32m✓\x1b[0m draws the visible rows \x1b[2m[3.1ms]\x1b[0m\r\n",
    "\x1b[31m✗\x1b[0m scrolls to the caret \x1b[2m[12.4ms]\x1b[0m\r\n",
    "\r\n  expect(received).toBe(expected)\r\n\r\n  Expected: \x1b[32m0\x1b[0m\r\n  Received: \x1b[31m-18\x1b[0m\r\n\r\n",
    "      at ui/test/minimap.test.js:88:29\r\n\r\n",
    " \x1b[32m11 pass\x1b[0m\r\n \x1b[31m1 fail\x1b[0m\r\n\x1b[2mWatching for changes…\x1b[0m\r\n",
  ];
  for (const l of fail) {
    tests?.write(l);
    await sc.wait(120);
  }
  if (!tests) sc.log(dim(" (the tests pane would sit beside this one: bun test --watch, 1 fail)"), "");
  await sc.type("fix this @pane:");
  const panes: [string, string][] = [
    ["@pane:tests", "bun test --watch · 1 fail · right of this pane"],
    ["@pane:shell-1", "this pane"],
    ["@pane:nas", "ssh nas · ~/stacks"],
  ];
  const menu = (sel: number) =>
    (sc.f.below = panes.map(([p, d], i) => (i === sel ? fg(BLUE, `  ❯ ${p.padEnd(16)}`) + fg(BLUE, d) : `    ${p.padEnd(16)}` + dim(d))));
  menu(0);
  sc.draw();
  await sc.wait(1600);
  sc.f.below = [];
  sc.f.input = "fix this @pane:tests ";
  sc.f.chips = [`  ${fg(BLUE, "⧉ pane:tests")} ${dim("· 14 lines · bun test --watch · attached on send")}`];
  sc.draw();
  await sc.wait(1200);
  await sc.send();
  sc.f.log.pop();
  sc.out(`${fg(BLUE, "⧉ pane:tests")} — 14 lines from conch read`, "✗ scrolls to the caret", "  Expected: 0  Received: -18", "  at ui/test/minimap.test.js:88:29");
  sc.start("Fix the failing minimap test");
  await sc.spin("Reading", 1300);
  sc.tool("Read", "ui/src/minimap.js");
  sc.io.reveal("ui/src/minimap.js");
  sc.out("Read 318 lines");
  await sc.spin("Thinking", 1200);
  sc.say("firstRow goes negative when the caret is above the first row. Clamping it.");
  sc.tool("Update", "ui/src/minimap.js");
  sc.diff("ui/src/minimap.js", [[" ", 141, "const rows = Math.ceil(h / LINE);"], ["-", 142, "this.firstRow = Math.floor(y / LINE) - pad;"], ["+", 142, "this.firstRow = Math.max(0, Math.floor(y / LINE) - pad);"]]);
  const pass = [
    "\r\n\x1b[2m[rerun] ui/src/minimap.js changed\x1b[0m\r\n",
    "\x1b[32m✓\x1b[0m draws the visible rows \x1b[2m[2.9ms]\x1b[0m\r\n",
    "\x1b[32m✓\x1b[0m scrolls to the caret \x1b[2m[4.0ms]\x1b[0m\r\n",
    "\r\n \x1b[32m12 pass\x1b[0m\r\n 0 fail\r\n\x1b[2mWatching for changes…\x1b[0m\r\n",
  ];
  for (const l of pass) {
    tests?.write(l);
    await sc.wait(200);
  }
  sc.tool("conch_read", 'pane: "tests", tail: 3');
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Watching for changes…");
  sc.say("Fixed: firstRow is clamped at 0, and the tests pane is green (12 pass).");
  sc.finish("Fixed — the tests pane is green");
  sc.draw();
});

// 3. Sibling-pane runner: a PreToolUse hook rewrites a backgrounded Bash
// command to `conch split --`, and the mod's conch_wait tool waits on the
// pane's output.
SCENES.push(async (sc) => {
  sc.welcome(3);
  await sc.type("start the dev server and check the page loads");
  await sc.send();
  sc.start("Start the dev server");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", "bun run dev &");
  sc.out(fg(YELLOW, "PreToolUse:Bash · conch-sibling rewrote the command"), `→ ${bold("conch split -- bun run dev")}`, "a job backgrounded here dies with the turn; it runs in a pane beside you");
  await sc.wait(900);
  sc.tool("Bash", "conch split -- bun run dev");
  const dev = await sc.io.split();
  sc.out(dev ? "opened pane p2 to the right · bun run dev" : "opened pane p2 to the right · bun run dev (drawn here: no panel opened)");
  sc.f.statusR = fg(YELLOW, "◌ p2 bun run dev");
  const lines = [
    "\x1b]0;p2 · bun run dev\x07\x1b[H\x1b[2J\x1b[35m~/c/conch\x1b[0m \x1b[34mmain\x1b[0m ❯ bun run dev\r\n",
    "\x1b[2m$ vite --port 5173\x1b[0m\r\n\r\n",
    "  \x1b[32m\x1b[1mVITE\x1b[0m \x1b[32mv6.0.7\x1b[0m  ready in \x1b[1m2318\x1b[0m ms\r\n\r\n",
    "  \x1b[32m➜\x1b[0m  \x1b[1mLocal\x1b[0m:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[0m\x1b[36m/\x1b[0m\r\n",
    "  \x1b[2m➜  Network: use --host to expose\x1b[0m\r\n",
    "  ready on :5173\r\n",
  ];
  sc.tool("conch_wait", 'pane: "p2", match: "ready on :5173", timeout: "30s"');
  const steps = [300, 700, 700, 150, 150, 250];
  for (let i = 0; i < lines.length; i++) {
    dev?.write(lines[i]);
    await sc.spin("Waiting on p2", steps[i]);
  }
  sc.out("matched after 2.3s", "ready on :5173");
  sc.f.statusR = fg(GREEN, "● p2 dev :5173");
  sc.tool("Fetch", "http://localhost:5173/");
  await sc.spin("Fetching", 700);
  sc.out("200 OK · 14.2 KB · <title>Conch</title>");
  sc.say("The dev server is up in the pane on the right (p2, :5173), and the page loads.");
  sc.finish("Dev server up on :5173");
  sc.draw();
});

// 4. Multi-agent collision guard: PreToolUse on Edit/Write asks Conch which
// agent last touched the file, and asks you before stepping on it.
SCENES.push(async (sc) => {
  sc.welcome(4);
  await sc.type("make the reconnect retry faster after the Mac wakes");
  await sc.send();
  sc.start("Faster reconnect after wake");
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/terminals.js");
  sc.io.reveal("ui/src/terminals.js");
  sc.out("Read 4012 lines");
  sc.say("I'll shorten the first retry in the link's backoff.");
  sc.tool("Update", "ui/src/terminals.js");
  sc.state("blocked", { kind: "question", msg: "terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago" });
  sc.notify("Collision: ui/src/terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago");
  sc.title(`✳ ${sc.task}`);
  await sc.choose(
    [
      `${bold("Edit file")} ${dim("· paused by conch-collision")}`,
      "",
      "  ui/src/terminals.js",
      fg(YELLOW, `  ⚠ agent 'Fix ssh reconnect backoff' edited this 6m ago`),
      dim("    hut_sh_backoff · m5max · +14 −3 in link.nudge() and backoff()"),
      "",
      "Do you want to proceed?",
    ],
    ["Allow — edit it anyway", "Deny — leave it to that agent", "Show diff"],
    [2, 1],
    YELLOW,
    {
      at: 2,
      lines: [
        dim("  their change, 6m ago:"),
        `${ESC}48;5;52m  2481 - const FIRST_RETRY_MS = 2000; ${R}`,
        `${ESC}48;5;22m  2481 + const FIRST_RETRY_MS = 250;   // woke: retry at once ${R}`,
        `${ESC}48;5;22m  2482 + const MAX_RETRY_MS = 30_000;              ${R}`,
      ],
    },
  );
  sc.state("working");
  sc.deny("Denied by conch-collision: 'Fix ssh reconnect backoff' is still working on this file");
  await sc.spin("Thinking", 1100);
  sc.say("Another agent is mid-change in terminals.js and already shortened the first retry. I'll send it the wake case instead of editing over it.");
  sc.tool("conch_send", `agent: "Fix ssh reconnect backoff", text: "also retry at once on wake (NSWorkspace didWake)"`);
  sc.out("queued for its next turn");
  sc.finish("Left terminals.js to the other agent");
  sc.draw();
});

// 5. Cache keeper band: a band above the prompt from the statusline JSON and
// the usage API, a countdown to the prompt cache's expiry, and 9;4 progress
// mirroring the context's fill on the tab.
SCENES.push(async (sc) => {
  let ctx = 142;
  let warmUntil = 222; // 3:42
  let lastPct = -1;
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  sc.bandFn = () => {
    const left = Math.max(0, warmUntil - sc.clock);
    const warm = left > 60 ? fg(GREEN, "♨ cache warm") : fg(YELLOW, "♨ cache cooling");
    return [
      ` ${fg(BLUE, "ctx")} ${meter(ctx / 200, 12)} ${ctx}k/200k ${dim("│")} 5h ${meter(0.61, 6)} 61% ${dim("│")} wk ${meter(0.23, 6)} 23% ${dim("│")} ${warm} ${bold(mmss(left))}`,
    ];
  };
  sc.onDraw = () => {
    const pct = Math.round((ctx / 200) * 100);
    if (pct !== lastPct) {
      lastPct = pct;
      sc.progress(1, pct);
    }
  };
  sc.ticking = true;
  sc.welcome(5);
  await sc.type("add a test for the cache countdown");
  await sc.send();
  sc.start("Test the cache countdown");
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/usage.js");
  ctx += 4;
  sc.out("Read 188 lines");
  sc.tool("Read", "ui/test/usage.test.js");
  ctx += 3;
  sc.out("Read 240 lines");
  await sc.spin("Writing", 1400);
  sc.tool("Write", "ui/test/cacheCountdown.test.js");
  ctx += 2;
  sc.out("Wrote 48 lines to ui/test/cacheCountdown.test.js");
  sc.tool("Bash", "bun test ui/test/cacheCountdown.test.js");
  await sc.spin("Running", 1000);
  ctx += 1;
  sc.out(fg(GREEN, "6 pass"), "0 fail");
  sc.say("Added ui/test/cacheCountdown.test.js: 6 cases, all green.");
  sc.finish("Added the cache countdown test");
  sc.log(dim("  (idle: the band keeps counting down — fast-forward ×40)"), "");
  sc.warp = 40;
  while (warmUntil - sc.clock > 14) await sc.wait(250);
  sc.warp = 1;
  sc.notify("Cache keeper re-warmed the prompt cache (5:00)");
  warmUntil = sc.clock + 300;
  await sc.toast([fg(GREEN, "♨ cache keeper"), "re-warmed before expiry · 5:00", dim("1 ping · 152k tokens read from cache")], GREEN, 3200);
  sc.ticking = false;
});

// 6. Touch map pane: PostToolUse on Read/Edit/Write keeps a list, drawn as a
// column beside the transcript; each touched file is revealed in Conch's
// Files sidebar, and ⌘⇧Y opens the review of the edits.
SCENES.push(async (sc) => {
  const files: { icon: string; path: string; note: string }[] = [];
  const touch = (kind: "read" | "edit" | "new", path: string, note: string) => {
    const icon = kind === "read" ? fg(BLUE, "◎") : kind === "edit" ? fg(YELLOW, "✎") : fg(GREEN, "✚");
    const at = files.findIndex((f) => f.path === path);
    const row = { icon, path, note };
    if (at >= 0) files[at] = row;
    else files.push(row);
    const changed = files.filter((f) => !f.note.startsWith("read")).length;
    sc.f.side = {
      title: `Touched · ${files.length}`,
      rows: [...files.flatMap((f) => [`${f.icon} ${f.path.replace(/^ui\//, "")}`, `  ${dim(f.note)}`]), "", dim(`${fg(BLUE, "◎")} read  ${fg(YELLOW, "✎")} edited  ${fg(GREEN, "✚")} new`)],
      foot: changed ? `${fg(ORANGE, "⌘⇧Y")} Review ${changed} →` : dim("nothing changed yet"),
    };
    sc.io.reveal(path);
    sc.draw();
  };
  sc.f.side = { title: "Touched · 0", rows: [dim("nothing yet")], foot: dim("nothing changed yet") };
  sc.welcome(6);
  await sc.type("rename minimap's firstRow to topRow everywhere");
  await sc.send();
  sc.start("Rename firstRow to topRow");
  await sc.spin("Searching", 1100);
  sc.tool("Search", 'pattern: "firstRow", path: "ui"');
  sc.out("Found 2 files");
  sc.tool("Read", "ui/src/minimap.js");
  touch("read", "ui/src/minimap.js", "read · 318 lines");
  sc.out("Read 318 lines");
  sc.tool("Read", "ui/test/minimap.test.js");
  touch("read", "ui/test/minimap.test.js", "read · 212 lines");
  sc.out("Read 212 lines");
  await sc.spin("Editing", 1200);
  sc.tool("Update", "ui/src/minimap.js");
  touch("edit", "ui/src/minimap.js", "+6 −6");
  sc.out("Updated ui/src/minimap.js with 6 additions and 6 removals");
  sc.tool("Update", "ui/test/minimap.test.js");
  touch("edit", "ui/test/minimap.test.js", "+2 −2");
  sc.out("Updated ui/test/minimap.test.js with 2 additions and 2 removals");
  await sc.spin("Writing", 900);
  sc.tool("Write", "ui/test/minimapRows.test.js");
  touch("new", "ui/test/minimapRows.test.js", "new · 31 lines");
  sc.out("Wrote 31 lines to ui/test/minimapRows.test.js");
  sc.tool("Bash", "bun test ui/test/minimap");
  await sc.spin("Running", 900);
  sc.out(fg(GREEN, "14 pass"), "0 fail");
  sc.say(`Renamed in 2 files and added a test. Press ${fg(ORANGE, "⌘⇧Y")} to review the 3 changes.`);
  sc.finish("Renamed firstRow → topRow");
  sc.draw();
});

// 7. Secret shield: PreToolUse denies a command that would print a secret's
// value; PostToolUse redacts one that turns up in a tool's output.
SCENES.push(async (sc) => {
  let blocked = 0, redacted = 0;
  const entry = () => (sc.f.statusR = fg(VIOLET, `◈ shield · ${blocked} blocked · ${redacted} redacted`));
  entry();
  sc.welcome(7);
  await sc.type("push the dev image to ghcr");
  await sc.send();
  sc.start("Push the dev image");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", "TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  blocked++;
  entry();
  sc.deny(
    "Denied by secret-shield: this prints the ghcr secret into the transcript (echo $TOKEN)",
    dim("Pass it on stdin instead: kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin"),
  );
  sc.notify("Secret shield blocked a command that would print the ghcr secret");
  await sc.toast([fg(VIOLET, "◈ secret-shield"), "blocked: echo of $TOKEN (ghcr)"], VIOLET, 2200);
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 900);
  sc.out("Login Succeeded");
  sc.tool("Bash", "cat ~/.docker/config.json");
  redacted++;
  entry();
  sc.out("{", '  "auths": {', `    "ghcr.io": { "auth": "${fg(VIOLET, "••••redacted")}" }`, "  }", "}", fg(VIOLET, "secret-shield redacted 1 value (ghcr) before Claude saw it"));
  sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
  await sc.spin("Pushing", 1500);
  sc.out("dev: digest: sha256:4f1c9a…e902 size: 1784");
  sc.say("Pushed ghcr.io/hutsonlabs/conch:dev. The token went through stdin and never reached the transcript.");
  sc.finish("Pushed conch:dev to ghcr");
  sc.draw();
});

// 8. Host-tinted theme + band: SessionStart and a PostToolUse on ssh set the
// band (host, jj change, workspace) and the accent, and tint the pane itself
// with OSC 11/12.
SCENES.push(async (sc) => {
  type Host = { name: string; where: string; path: string; change: string; ws: string; accent: number; bg: string | null };
  const m5 = { name: "m5max", where: "hutson@m5max", path: "~/code/conch", change: "kxryzmor", ws: "agent-aa50", accent: ORANGE, bg: null };
  const nas = { name: "nas", where: "homelab@nas.lan", path: "~/stacks", change: "prqlwmzt", ws: "default", accent: RED, bg: "#22141a" };
  const use = (h: Host) => {
    sc.f.accent = h.accent;
    sc.f.band = [` ${fg(h.accent, "●")} ${fg(h.accent, bold(h.name))}  ${dim(h.where + " · " + h.path)}  ${dim("│")} ${fg(VIOLET, "@")} ${h.change}  ${dim("│")} ws ${h.ws}`];
    sc.f.statusR = fg(h.accent, `● ${h.name}`);
    sc.io.write(osc(`12;${HEX[h.accent]}`) + (h.bg ? osc(`11;${h.bg}`) : osc("111")));
    sc.title(`✳ ${h.name} · ${h.path.split("/").pop()}`);
  };
  use(m5);
  sc.welcome(8);
  await sc.type("what's filling the disk on the nas?");
  await sc.send();
  sc.task = "nas disk";
  sc.state("working");
  await sc.spin("Thinking", 1000);
  sc.say("I'll look on the nas.");
  sc.tool("Bash", "kit ssh nas");
  await sc.spin("Connecting", 900);
  sc.out("connected · homelab@nas.lan (kit host nas)");
  use(nas);
  sc.notify("Host changed: nas — the accent is red");
  await sc.toast([fg(RED, "● nas"), "host changed · accent red", dim("homelab@nas.lan · jj @ prqlwmzt")], RED, 2400);
  sc.tool("Bash", "df -h /volume1");
  await sc.spin("Running", 700);
  sc.out("Filesystem  Size  Used Avail Use% Mounted on", "/dev/md2     11T  9.8T  1.2T  90% /volume1");
  sc.tool("Bash", "du -sh /volume1/* | sort -h | tail -3");
  await sc.spin("Running", 1100);
  sc.out("1.1T  /volume1/photos", "2.4T  /volume1/backups", "5.9T  /volume1/media");
  sc.say("The nas is 90% full: media is 5.9T and the backups 2.4T. The oldest backup sets are the cheapest win.");
  sc.finish("nas is 90% full: media and backups");
  sc.draw();
});

// 9. /detach: a slash command that hands the session to a detached Conch
// agent (`conch agent run --resume`), which keeps working after you quit.
SCENES.push(async (sc) => {
  sc.welcome(9);
  sc.user("bisect the minimap flake over the last 40 nightly runs");
  sc.start("Bisect the minimap flake");
  sc.tool("Task", "Bisect the nightly runs 1140–1183");
  sc.out("Running… (9 tool uses)");
  await sc.spin("Bisecting", 1600);
  await sc.type("/det", 90);
  const cmds: [string, string][] = [
    ["/detach", "Move this session to a Conch agent; it keeps working when you quit (conch-mods)"],
    ["/doctor", "Check the health of your Claude Code install"],
  ];
  sc.f.below = cmds.map(([c, d], i) => (i === 0 ? fg(BLUE, `  ❯ ${c.padEnd(10)}`) + fg(BLUE, d) : `    ${c.padEnd(10)}` + dim(d)));
  sc.draw();
  await sc.wait(1600);
  await sc.type("ach", 90);
  await sc.wait(400);
  await sc.send();
  sc.f.log.pop();
  await sc.spin("Detaching", 900);
  sc.io.detach({
    id: "ag-7f3",
    live: true,
    midTurn: true,
    turns: 3,
    mtime: Math.floor(Date.now() / 1000),
    meta: { cwd: "~/code/conch", label: "Bisect the minimap flake", runtime: "claude" },
  });
  sc.out(
    `moved to Conch agent ${bold("ag-7f3")} · ${fg(BLUE, "conch://pane/ag-7f3?line=1")}`,
    "it keeps working with this session's context; it's in the sidebar's Sessions",
    `watch it: ${bold("conch agent attach ag-7f3")} · stop it: conch agent stop ag-7f3`,
  );
  sc.task = "detached → ag-7f3";
  sc.title("✳ detached → ag-7f3");
  sc.state("done", { msg: "Detached to Conch agent ag-7f3" });
  sc.notify("Moved to Conch agent ag-7f3 — it keeps working after you quit");
  sc.f.statusR = fg(GREEN, "⇱ detached · ag-7f3");
  sc.say("This session now runs as ag-7f3. You can quit here; it'll ring when the bisect is done.");
  await sc.toast([fg(GREEN, "⇱ /detach"), "ag-7f3 is working · Sessions"], GREEN, 2600);
});

// 10. kit-in-a-mod: kit's guard and session context as the mod's own hooks,
// in-process: a SessionStart banner of machines and secret names (no
// values), and git writes in a jj repo denied with the jj command to use.
SCENES.push(async (sc) => {
  sc.welcome(10);
  sc.log(
    `  ${dim("⎿")}  ${bold("SessionStart · kit")}`,
    `     ${dim("machines")}  m5max ${dim("(here)")} · nas · studio · box · pi ${fg(RED, "(down)")}`,
    `     ${dim("secrets ")}  ghcr · spaces · anthropic-ci · asc-key · tailscale ${dim("(names only: kit secret get NAME)")}`,
    `     ${dim("repo    ")}  jj · trunk main · workspace agent-aa50 · @ kxryzmor`,
    "",
  );
  sc.f.statusR = fg(GREEN, "⛭ kit guard on");
  await sc.type("commit the minimap fix");
  await sc.send();
  sc.start("Commit the minimap fix");
  await sc.spin("Thinking", 1100);
  sc.tool("Bash", 'git commit -am "fix(minimap): await the first frame"');
  sc.deny("Denied by kit guard (in-process): git writes bypass jj in a jj repo", `Use: ${bold('jj commit -m "fix(minimap): await the first frame"')}`);
  sc.notify("kit guard: use jj commit, not git commit, in a jj repo");
  await sc.toast([fg(GREEN, "⛭ kit guard"), "git commit → jj commit"], GREEN, 1800);
  sc.tool("Bash", 'jj commit -m "fix(minimap): await the first frame"');
  await sc.spin("Running", 700);
  sc.out("Working copy  (@) now at: zpqrsnlk 1c9e04a2 (empty) (no description set)", "Parent commit (@-)      : kxryzmor 7d2f61b0 fix(minimap): await the first frame");
  sc.say("Committed as kxryzmor. Land it with kit merge when you're ready.");
  sc.finish("Committed kxryzmor");
  sc.draw();
});

/* ---- the menu and the player ---- */

export function modsMenu(): string {
  const rows = MODS.map((m, i) => `  ${fg(ORANGE, String(i + 1).padStart(2))}  ${bold(m.name.padEnd(28))} ${dim(m.line)}`);
  return [
    `${fg(ORANGE, "✻")} ${bold("Claude Code mods for Conch")} ${dim("— 10 proposals, each a plugin of TypeScript hooks")}`,
    "",
    ...rows,
    "",
    `  Play one: ${bold("claude mod 3")} · all ten: ${bold("claude mod all")} · in a scene: n next · p back · r replay · q quit`,
    "",
  ].join("\r\n");
}

/// `claude mod <n|all>` as what to play, or null when the line isn't one.
export function parseModCommand(line: string): { from: number; auto: boolean } | "usage" | null {
  const [cmd, sub, arg] = line.trim().split(/\s+/);
  if (cmd !== "claude" || sub !== "mod") return null;
  if (arg === "all") return { from: 1, auto: true };
  const n = Number(arg);
  return Number.isInteger(n) && n >= 1 && n <= MODS.length ? { from: n, auto: false } : "usage";
}

export type Player = { key(ch: string): void; redraw(): void; done: Promise<void> };

/// Plays from mod `from` on the alternate screen until q (or, with `auto`,
/// through the last one). Keys while a scene runs: n skips it, q / esc /
/// ^C quits; once it's played: n ⏎ next, p back, r replay, 1–9 0 a mod, q quit.
export function playMods(io: ModIO, from: number, auto: boolean): Player {
  const ctl: Ctl = { stop: false, skip: false, records: [] };
  let waiting: ((k: string | null) => void) | null = null;
  let scene: Scene | null = null;

  const key = (ch: string) => {
    if (waiting) {
      const w = waiting;
      waiting = null;
      return w(ch);
    }
    if (ch === "\x03" || ch === "q" || ch === "\x1b") ctl.stop = true;
    else if (ch === "n") ctl.skip = true;
  };
  const nextKey = (ms: number | null) =>
    new Promise<string | null>((res) => {
      waiting = res;
      if (ms != null)
        io.delay(ms).then(() => {
          if (waiting === res) {
            waiting = null;
            res(null);
          }
        });
    });

  const run = async () => {
    io.write(`${ESC}?1049h${ESC}H${ESC}2J`);
    let n = from;
    try {
      while (n >= 1 && n <= MODS.length) {
        ctl.skip = false;
        io.write(`${ESC}H${ESC}2J`);
        scene = new Scene(io, ctl);
        try {
          await SCENES[n - 1](scene);
        } catch (e) {
          if (e !== SKIP) throw e;
          n++;
          continue;
        }
        const last = n === MODS.length;
        scene.f.hint =
          `  ${fg(ORANGE, "■")} ${bold(`mod ${n}/10`)} ${MODS[n - 1].name} ${dim("—")} ` +
          (auto && !last ? dim("next in 4s · ") : "") +
          dim(`${last ? "" : "n next · "}p back · r replay · q quit`);
        scene.draw();
        const k = await nextKey(auto && !last ? 4000 : null);
        if (k === null || k === "n" || k === "\r" || k === " ") n++;
        else if (k === "p") n = Math.max(1, n - 1);
        else if (k === "r") continue;
        else if (/^[0-9]$/.test(k)) n = k === "0" ? 10 : Number(k);
        else break;
        // Between scenes the pane is a fresh one: its marks and colours reset.
        io.write(osc("9;4;0") + osc("111") + osc("112"));
      }
    } catch (e) {
      if (e !== STOP) throw e;
    } finally {
      // A new prompt drops working and blocked; done stays until you type
      // in the pane (programStatus.js).
      io.status(ctl.records.filter((r) => r.state === "done" || r.state === "error"));
      io.live(null, null);
      io.write(osc("9;4;0") + osc("111") + osc("112") + osc("0;") + `${ESC}?1049l${ESC}?25h`);
    }
  };

  return { key, redraw: () => scene?.draw(), done: run() };
}
