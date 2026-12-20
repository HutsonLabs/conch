// Claude Code mods in the clickable app's demo shell (app/demo.ts): the nine
// plugins of TypeScript hooks for Claude Code that ship with Conch, each
// played as a scene. `claude mods` lists them (an off one dimmed: Settings ›
// Claude mods turns them on and off, the demo backend's claude_mods_list /
// claude_mods_set), `claude mod <n>` plays one and `claude mod all` plays
// the ones that are on back to back.
//
// A scene is a made-up Claude Code session drawn the way the TUI draws it
// (⏺ tool rows, ⎿ results, the prompt box) on the alternate screen, and all
// of the mod's UI stays inside that TUI, in the one terminal:
//   - the conversation on the left;
//   - the mod's pane, a bordered column on the right with a title bar and a
//     key hint (a mod opens it with `$.ui.open({ id, title })`), whose
//     content updates as the scene runs. Under 90 columns it waits below the
//     conversation: boxed when there are rows for it, else a one-line tab
//     strip of its title and latest row;
//   - the mod's treatment above the prompt (a `ui.render` hook on
//     `AbovePrompt`), a different one per scene: a status band, an
//     autocomplete list and an attached chip, a process chip row with
//     buttons, an amber warning band with buttons, a meter band with a
//     countdown, a slim summary, a red alert band and a toast, a toast with
//     buttons, a banner that collapses and a suggestion row;
//   - the prompt box, and the status line under it.
//
// The mod's touches on Conch itself are the light ones a hook can make
// through the tty, and the scene makes them for real, through ModIO: OSC 0
// titles, OSC 9;4 tab progress, OSC 9 messages and BEL marking the tab, OSC
// 7501 program status (pty://status); a detached agent
// joins the agents list (/detach), and the scene's screen and title feed the
// Sessions view as a card of its own. Nothing opens a second Conch pane or
// panel. The outputs, files and hosts are made up; the secret values are fake.
//
// Deterministic: no randomness, and every wait goes through ModIO.delay, so
// a test can run a scene at speed 0 (ui/test/designMods.test.js).

import CATALOG from "../../claude-mods/catalog.json";

export type StatusRecord = {
  id: string | null;
  state: "idle" | "working" | "done" | "blocked" | "error";
  kind: "permission" | "question" | "auth" | null;
  app: string | null;
  title: string | null;
  msg: string | null;
  progress: number | null;
};

export type ModIO = {
  cols(): number;
  rows(): number;
  /// Bytes to the pane.
  write(s: string): void;
  /// A wait, at the demo's speed.
  delay(ms: number): Promise<void>;
  /// The pane's program status records changed (as the holder reports them).
  status(records: StatusRecord[]): void;
  /// A detached agent appears in the agents list.
  detach(row: unknown): void;
  /// The scene's title and screen as text, for the Sessions view; nulls when it ends.
  live(title: string | null, screen: string | null): void;
};

/// The nine, as they ship with Conch (claude-mods/, the `conch` plugin
/// marketplace), in scene order. `id` is the plugin's name and `line` the
/// short line `claude mods` prints; the rest comes from
/// claude-mods/catalog.json at load, so the demo can't drift from what ships:
/// `name` is its title in Settings › Claude mods, `description` its
/// description there, `defaultEnabled` whether a first install turns it on.
const LINES: [id: string, line: string][] = [
  ["conch-status-bridge", "Claude's turn drives the tab: working, blocked on a permission, done (OSC 7501, 9;4)"],
  ["conch-pane-mentions", "@pane:<name> attaches another Conch pane's screen to your prompt, previewed in a pane"],
  ["conch-process-dock", "`cmd &` becomes a managed process: its log in a pane, ready detection, Restart / Stop"],
  ["conch-collision-guard", "pauses an edit to a file another agent changed minutes ago"],
  ["conch-cache-keeper", "context, 5h and weekly limits, and the prompt cache's countdown, above the prompt"],
  ["conch-touch-map", "a column of every file read, edited or created this session, with ⌘⇧Y Review"],
  ["conch-secret-shield", "denies a command that would print a secret, redacts one in tool output"],
  ["conch-detach", "moves the session to a detached Conch agent that keeps working"],
  ["conch-kit-guard", "kit's guard in-process (no git writes in a jj repo) and a SessionStart banner"],
];

type CatalogEntry = { name: string; title: string; description: string; defaultEnabled: boolean };

export const MODS = (CATALOG as CatalogEntry[]).map((c, i) => {
  const [id, line] = LINES[i] ?? [];
  if (id !== c.name) throw new Error(`design/app/mods.ts: scene ${i + 1} is ${id ?? "missing"}, catalog.json has ${c.name}`);
  return { id, name: c.title, line, description: c.description, defaultEnabled: c.defaultEnabled === true };
});
if (MODS.length !== LINES.length) throw new Error(`design/app/mods.ts: ${LINES.length} scenes, ${MODS.length} in catalog.json`);

const PLUGIN = "~/.conch/claude-mods/plugins";

/// The pane goes beside the conversation from this width; under it, below.
export const PANE_BESIDE = 90;
/// Under PANE_BESIDE, the pane is boxed below the conversation from this
/// many rows; with fewer it's a one-line tab strip.
export const PANE_STACK = 28;

/* ---- styles ---- */

const ESC = "\x1b[";
const R = `${ESC}0m`;
/// A colour: a 256-colour index, or "#rrggbb" (a Claude Code theme's hex).
type Color = number | string;
const sgr = (layer: 38 | 48, c: Color) =>
  typeof c === "number" ? `${ESC}${layer};5;${c}m` : `${ESC}${layer};2;${[1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).join(";")}m`;
const fg = (n: Color, s: string) => `${sgr(38, n)}${s}${R}`;
const bgc = (n: Color) => sgr(48, n);
const dim = (s: string) => `${ESC}2m${s}${R}`;
const bold = (s: string) => `${ESC}1m${s}${R}`;
const ORANGE = 209, GRAY = 244, GREEN = 114, RED = 203, YELLOW = 221, BLUE = 75, VIOLET = 141, WHITE = 255;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const plain = (s: string) => s.replace(ANSI, "");
const vlen = (s: string) => [...plain(s)].length;

/// `s` cut or padded to exactly `w` columns, its styles kept; with `bg`, the
/// whole row (padding too) on that background.
function fit(s: string, w: number, bg?: Color): string {
  const B = bg == null ? "" : bgc(bg);
  let out = B, n = 0, i = 0;
  while (i < s.length && n < w) {
    if (s[i] === "\x1b") {
      const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(s.slice(i, i + 24));
      if (m) {
        out += m[0] + (B && m[0] === R ? B : "");
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    out += ch;
    i += ch.length;
    n++;
  }
  return out + R + B + " ".repeat(Math.max(0, w - n)) + (B ? R : "");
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
const mmss = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, "0")}`;

/// A ▰▱ meter, coloured by how full it is.
function meter(frac: number, w: number) {
  const on = Math.round(Math.max(0, Math.min(1, frac)) * w);
  const col = frac < 0.6 ? GREEN : frac < 0.8 ? YELLOW : RED;
  return fg(col, "▰".repeat(on)) + fg(238, "▱".repeat(w - on));
}

/// A button as a mod draws one in its AbovePrompt row; the focused one filled.
const btn = (label: string, on = false, color = BLUE) =>
  on ? `${bgc(color)}${ESC}38;5;16m${ESC}1m[ ${label} ]${R}` : `${fg(GRAY, "[")} ${label} ${fg(GRAY, "]")}`;
/// A chip: a filled tag.
const chip = (label: string, bg = 237, col = WHITE) => `${bgc(bg)}${ESC}38;5;${col}m ${label} ${R}`;

/* ---- a frame ---- */

/// A row above the prompt: text, or text with a right-aligned part (dropped
/// when there's no room), a shorter text for narrow panes, and a background
/// across the whole width.
type Row = string | { text: string; right?: string; short?: string; bg?: Color };

/// The mod's pane ($.ui.open): title bar, rows (the latest when `tail`), a
/// foot row, and a key hint in its bottom border; `peek` is its gist when it
/// can only be a one-line strip.
/// `sig` (live): what counts as the pane changing, when its rows tick (a countdown) without news.
type PaneView = { title: string; rows: string[]; foot?: string; keys?: string; tail?: boolean; color?: Color; peek?: string; sig?: string };

type Toast = { lines: string[]; color: Color; shift: number; fade: boolean };

type Frame = {
  log: string[];
  spin: string | null;
  /// The AbovePrompt treatment.
  above: Row[];
  toast: Toast | null;
  input: string;
  placeholder: string | null;
  box: { lines: string[]; border: Color } | null;
  below: string[];
  statusR: string;
  hint: string | null;
  pane: PaneView | null;
  accent: number;
};

function rowText(r: Row, w: number): string {
  if (typeof r === "string") return fit(r, w);
  if (r.short && vlen(r.text) > w - 1) return fit(r.short, w, r.bg);
  const right = r.right ?? "";
  const gap = w - vlen(r.text) - vlen(right) - 1;
  const s = right && gap >= 1 ? r.text + " ".repeat(gap) + right + " " : r.text;
  return fit(s, w, r.bg);
}

function paneBox(p: PaneView, w: number, h: number): string[] {
  const col = p.color ?? GRAY;
  const close = " ✕ ";
  const tl = Math.min(vlen(p.title) + 4, w - 4 - close.length);
  const top = fg(col, "╭─") + bold(fit(` ◫ ${p.title} `, tl)) + fg(col, "─".repeat(Math.max(0, w - 4 - tl - close.length))) + dim(close) + fg(col, "─╮");
  const keys = p.keys ? ` ${p.keys} ` : "";
  const kl = Math.min(vlen(keys), w - 3);
  const bottom = fg(col, "╰─") + dim(fit(keys, kl)) + fg(col, "─".repeat(Math.max(0, w - 3 - kl)) + "╯");
  const body = Math.max(0, h - 2 - (p.foot ? 1 : 0));
  const rows = p.tail && p.rows.length > body ? p.rows.slice(-body) : p.rows.slice(0, body);
  while (rows.length < body) rows.push("");
  if (p.foot && h > 2) rows.push(p.foot);
  return [top, ...rows.map((r) => fg(col, "│") + fit(" " + r, w - 2) + fg(col, "│")), bottom].slice(0, Math.max(2, h));
}

/// The pane as a one-line tab strip (no room for it): its title and latest row.
function paneStrip(p: PaneView, w: number): string {
  const col = p.color ?? GRAY;
  const rows = p.tail ? [...p.rows].reverse() : p.rows;
  const peek = plain(p.peek ?? rows.find((r) => plain(r).trim()) ?? "").trim();
  const right = dim(`pane ≥${PANE_BESIDE} cols`);
  const left = `${fg(col, "▸ ◫")} ${bold(p.title)} ${dim("›")} ${peek}`;
  const room = w - vlen(right) - 2;
  return room > 30 ? fit(left, room) + "  " + fit(right, w - room - 2) : fit(left, w);
}

function toastRows(t: Toast, cols: number): string[] {
  const col = t.fade ? 239 : t.color;
  const tw = Math.min(cols - 2, Math.max(...t.lines.map(vlen)) + 4);
  const lines = t.fade ? t.lines.map((l) => fg(240, plain(l))) : t.lines;
  const pad = " ".repeat(Math.max(0, cols - tw - 1 + t.shift));
  return [
    fg(col, "╭" + "─".repeat(tw - 2) + "╮"),
    ...lines.map((l) => fg(col, "│") + " " + fit(l, tw - 4) + " " + fg(col, "│")),
    fg(col, "╰" + "─".repeat(tw - 2) + "╯"),
  ].map((r) => fit(pad + r, cols));
}

/// Claude Code's prompt: a rule above and a rule below the `> ` line, no
/// sides, in the theme's promptBorder. A dialog in its place (the permission
/// prompt) keeps its own rounded frame, as Claude Code draws it.
function promptRows(inner: string[], border: Color, box: boolean, cols: number): string[] {
  if (box)
    return [
      fg(border, "╭" + "─".repeat(cols - 2) + "╮"),
      ...inner.map((l) => fg(border, "│") + " " + fit(l, cols - 4) + " " + fg(border, "│")),
      fg(border, "╰" + "─".repeat(cols - 2) + "╯"),
    ];
  const rule = fg(border, "─".repeat(cols));
  return [rule, ...inner.map((l) => fit(l, cols)), rule];
}
/// The input's first column (1-based) on the prompt row: after `> `.
const PROMPT_COL = 3;

function render(f: Frame, cols: number, rows: number): { text: string; screen: string } {
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const beside = !!f.pane && cols >= PANE_BESIDE;
  const paneW = beside ? Math.max(30, Math.min(44, Math.floor(cols * 0.36))) : 0;
  const W = beside ? cols - paneW - 1 : cols;

  // The bottom, full width: spinner, the mod's AbovePrompt treatment, the
  // prompt, the status line.
  const bottom: string[] = [];
  if (f.spin) bottom.push(fit(f.spin, cols));
  bottom.push(fit("", cols));
  if (f.toast) bottom.push(...toastRows(f.toast, cols));
  bottom.push(...f.above.map((r) => rowText(r, cols)));
  const promptAt = bottom.length + 1;
  const border = f.box ? f.box.border : f.accent === ORANGE ? GRAY : f.accent;
  const inner = f.box ? f.box.lines : [`${fg(WHITE, ">")} ${f.input || (f.placeholder ? dim(f.placeholder) : "")}`];
  bottom.push(...promptRows(inner, border, !!f.box, cols));
  if (f.below.length) bottom.push(...f.below.map((l) => fit(l, cols)));
  else bottom.push(rowText({ text: dim("  ? for shortcuts"), right: f.statusR }, cols));
  if (f.hint) bottom.push(fit(f.hint, cols));

  // The pane below the conversation, when it can't go beside.
  let under: string[] = [];
  if (f.pane && !beside) {
    if (rows >= PANE_STACK) {
      const want = f.pane.rows.length + 2 + (f.pane.foot ? 1 : 0);
      under = paneBox(f.pane, cols, Math.max(4, Math.min(want, Math.floor(rows * 0.3))));
    } else under = [paneStrip(f.pane, cols)];
  }

  const room = Math.max(0, rows - bottom.length - under.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const side = beside && room >= 4 ? paneBox(f.pane!, paneW, room) : null;
  const upper = top.map((l, r) => (side ? fit(l, W) + " " + side[r] : fit(l, cols)));

  const all = [...upper, ...under, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box || f.hint ? -1 : upper.length + under.length + promptAt - cut;
  let text = `${ESC}?25l${ESC}H` + out.join("\r\n");
  if (cursorRow >= 0 && cursorRow < rows) text += `${ESC}${cursorRow + 1};${PROMPT_COL + vlen(f.input)}H${ESC}?25h`;
  return { text, screen: out.map((l) => plain(l).trimEnd()).join("\n") };
}

/* ---- a scene ---- */

const STOP = Symbol("stop");
const SKIP = Symbol("skip");

type Ctl = { stop: boolean; skip: boolean; records: StatusRecord[] };

/// The transcript's colours: Claude Code's default dark look (the single-mod
/// scenes), or a theme's (the live scene takes this Mac's, themeOf).
export type Theme = {
  claude: Color; text: Color; subtle: Color; ok: Color; err: Color; warn: Color;
  border: Color; userBg: Color | null; addBg: Color; delBg: Color; mode: Color; tool: Color;
};
const CLASSIC: Theme = {
  claude: ORANGE, text: WHITE, subtle: GRAY, ok: GREEN, err: RED, warn: YELLOW,
  border: GRAY, userBg: null, addBg: 22, delBg: 52, mode: VIOLET, tool: ORANGE,
};

class Scene {
  th: Theme = CLASSIC;
  f: Frame = {
    log: [], spin: null, above: [], toast: null, input: "", placeholder: null, box: null, below: [], statusR: "",
    hint: null, pane: null, accent: ORANGE,
  };
  task = "Claude Code";
  shown = "";
  /// What the turn is doing (the last spinner label or tool), for bands.
  doing = "";
  /// Seconds of scene time (every wait adds to it, `warp` times over).
  clock = 0;
  warp = 1;
  /// Redraw every 250ms of a wait (a countdown on screen).
  ticking = false;
  /// Live parts, recomputed on every draw.
  aboveFn: (() => Row[]) | null = null;
  paneFn: (() => PaneView | null) | null = null;
  onDraw: (() => void) | null = null;

  constructor(public io: ModIO, protected ctl: Ctl) {}

  check() {
    if (this.ctl.stop) throw STOP;
    if (this.ctl.skip) throw SKIP;
  }

  draw() {
    if (this.aboveFn) this.f.above = this.aboveFn();
    if (this.paneFn) this.f.pane = this.paneFn();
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
    const C = this.th.claude;
    const row = (s: string) => fg(C, "│") + " " + fit(s, w - 4) + " " + fg(C, "│");
    this.f.log.push(
      fg(C, "╭" + "─".repeat(w - 2) + "╮"),
      row(`${fg(C, "✻")} Welcome to ${bold("Claude Code")}!`),
      row(""),
      row(dim("  /help for help, /status for your setup")),
      row(""),
      row(dim("  cwd: ~/code/conch")),
      fg(C, "╰" + "─".repeat(w - 2) + "╯"),
      "",
      dim(` ※ ${m.name} (mod ${n} of ${MODS.length}) — ${PLUGIN}/${m.id}`),
      "",
    );
    this.draw();
  }
  user(text: string) {
    const u = this.th.userBg;
    this.log(u == null ? `${fg(GRAY, ">")} ${fg(250, text)}` : `${bgc(u)}${fg(GRAY, ">")}${bgc(u)} ${fg(this.th.text, text)}${bgc(u)} ${R}`, "");
  }
  say(text: string) {
    this.log(`${fg(this.th.text, "⏺")} ${text}`, "");
  }
  tool(name: string, arg: string) {
    this.doing = `${name} ${arg}`;
    this.log(`${fg(this.th.tool, "⏺")} ${bold(name)}(${arg})`);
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
        k === "+" ? `${bgc(this.th.addBg)}${num(n)} + ${t} ${R}` : k === "-" ? `${bgc(this.th.delBg)}${num(n)} - ${t} ${R}` : dim(`${num(n)}   ${t}`),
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
    this.f.below = [];
    this.user(t);
    await this.wait(250);
  }
  async spin(label: string, ms: number) {
    const frames = "✢✳✶✻✽✻✶✳";
    this.doing = label + "…";
    for (let t = 0, k = 0; t < ms; t += 150, k++) {
      this.f.spin = `${fg(this.th.claude, frames[k % frames.length])} ${fg(this.th.claude, label + "…")} ${dim(`(${Math.floor(t / 1000)}s · esc to interrupt)`)}`;
      this.title(`${Math.floor(t / 960) % 2 ? "◑" : "◐"} ${this.task}`);
      this.draw();
      await this.wait(150);
    }
    this.f.spin = null;
    this.draw();
  }
  /// Claude Code's own dialog in place of the prompt; the selection walks
  /// `moves` (option indexes, the last one taken).
  async choose(head: string[], options: string[], moves: number[], border = BLUE) {
    let sel = 0;
    const draw = () => {
      this.f.box = { border, lines: [...head, ...options.map((o, i) => (i === sel ? fg(BLUE, `❯ ${i + 1}. ${o}`) : `  ${i + 1}. ${o}`))] };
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
    }
    this.f.box = null;
    this.draw();
    return sel;
  }
  /// Walks a focus over a row of the mod's buttons (or a list): `on(i)` at
  /// each step, the last one taken.
  async focus(moves: number[], on: (i: number) => void, each = 500) {
    let sel = 0;
    on(sel);
    this.draw();
    await this.wait(1400);
    for (const m of moves) {
      while (sel !== m) {
        sel += m > sel ? 1 : -1;
        on(sel);
        this.draw();
        await this.wait(each);
      }
      await this.wait(900);
    }
    return sel;
  }

  /* -- a toast above the prompt: it slides in from the right and fades -- */

  async toastIn(lines: string[], color: number) {
    for (const shift of [30, 16, 7, 2, 0]) {
      this.f.toast = { lines, color, shift, fade: false };
      this.draw();
      await this.wait(70);
    }
  }
  async toastOut() {
    if (!this.f.toast) return;
    this.f.toast = { ...this.f.toast, fade: true };
    this.draw();
    await this.wait(450);
    this.f.toast = null;
    this.draw();
  }
  async toast(lines: string[], color: number, ms = 2600) {
    await this.toastIn(lines, color);
    await this.wait(ms);
    await this.toastOut();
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
}

/* ---- the scenes ---- */

const SCENES: ((sc: Scene) => Promise<void>)[] = [];

// 1. Status bridge: Stop/Notification/PreToolUse hooks write OSC 7501 (and
// the title and 9;4 progress) to the tty, so the tab, the notch and the
// Sessions view know where the turn is without reading the screen.
// Pane: the turn's timeline as Conch heard it. Above the prompt: a one-line
// live status band.
SCENES.push(async (sc) => {
  const tl: string[] = [];
  const mark = (glyph: string, label: string, sent: string) => {
    tl.push(`${dim(mmss(sc.clock))} ${glyph} ${label}`, `     ${dim("⇢ " + sent)}`);
  };
  let st = { col: GRAY, glyph: "○", name: "idle", tab: "tab ✳" };
  const set = (col: number, glyph: string, name: string, tab: string) => (st = { col, glyph, name, tab });
  let since = 0;
  sc.paneFn = () => ({
    title: "Turn timeline",
    rows: [dim("mirrored to Conch as it happens"), "", ...(tl.length ? tl : [dim("no turn yet")])],
    foot: `${fg(st.col, st.glyph)} ${st.name}`,
    keys: "⌥T hide",
    tail: true,
  });
  sc.aboveFn = () => {
    const what =
      st.name === "working" ? sc.doing : st.name === "idle" ? "waiting for a prompt" : st.name === "done" ? "12/12 pass" : "Bash: bun test ui/test/minimap.test.js";
    return [{
      bg: 235,
      text: ` ${fg(st.col, "▌")}${fg(st.col, st.glyph)} ${fg(st.col, bold(st.name))} ${dim("·")} ${what}${st.name === "working" ? dim(" · " + mmss(sc.clock - since)) : ""}`,
      right: dim(`Conch: ${st.tab} · notch · Sessions`),
    }];
  };
  const entry = (s: string) => (sc.f.statusR = `${dim("conch")} ${s}`);
  entry(fg(GRAY, "○ idle"));
  sc.welcome(1);
  await sc.type("fix the flaky minimap test");
  await sc.send();
  sc.start("Fix the flaky minimap test");
  since = sc.clock;
  sc.progress(3);
  set(YELLOW, "●", "working", "tab ◐");
  mark(fg(YELLOW, "●"), "working", "7501 working · 9;4;3");
  entry(fg(YELLOW, "● working"));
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
  set(ORANGE, "◆", "blocked · permission", "tab marked");
  mark(fg(ORANGE, "◆"), "blocked · permission", "7501 blocked · 9;4;4 · OSC 9");
  entry(fg(ORANGE, "◆ blocked · permission"));
  await sc.choose(
    [bold("Bash command"), "", "  bun test ui/test/minimap.test.js", dim("  Run the minimap suite"), "", "Do you want to proceed?"],
    ["Yes", "Yes, and don't ask again for bun test commands", `No, and tell Claude what to do differently ${dim("(esc)")}`],
    [0],
  );
  sc.state("working");
  set(YELLOW, "●", "working", "tab ◐ · progress");
  mark(fg(YELLOW, "●"), "working · allowed", "7501 working");
  entry(fg(YELLOW, "● working"));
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
  set(GREEN, "✓", "done", "tab ✳ · notified");
  mark(fg(GREEN, "✓"), "done · 12/12 pass", "7501 done · 9;4;0 · OSC 9");
  entry(fg(GREEN, "✓ done"));
  sc.draw();
});

// 2. @pane mentions: a UserPromptSubmit hook expands @pane:<name> with
// `conch read`, and the mod's autocomplete (above the prompt) lists the
// workspace's panes. The mod's pane previews the mentioned Conch pane's
// screen, live; it doesn't open one.
SCENES.push(async (sc) => {
  const FAIL = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`,
    dim("ui/test/minimap.test.js:"),
    `${fg(GREEN, "✓")} draws the visible rows ${dim("[3.1ms]")}`,
    `${fg(RED, "✗")} scrolls to the caret ${dim("[12.4ms]")}`,
    "  expect(received).toBe(expected)",
    `  Expected: ${fg(GREEN, "0")}`,
    `  Received: ${fg(RED, "-18")}`,
    dim("  at ui/test/minimap.test.js:88:29"),
    ` ${fg(GREEN, "11 pass")} ${fg(RED, "1 fail")}`,
    dim("Watching for changes…"),
  ];
  const PASS = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`,
    dim("[rerun] ui/src/minimap.js changed"),
    `${fg(GREEN, "✓")} draws the visible rows ${dim("[2.9ms]")}`,
    `${fg(GREEN, "✓")} scrolls to the caret ${dim("[4.0ms]")}`,
    "",
    ` ${fg(GREEN, "12 pass")} 0 fail`,
    dim("Watching for changes…"),
  ];
  const NAS = [`${fg(VIOLET, "~/stacks")} ❯ docker compose ps`, "immich    Up 3 days", "jellyfin  Up 3 days", "restic    Exited (0) 2h ago"];
  let tests = FAIL;
  const panes: { name: string; desc: string; screen: () => string[] }[] = [
    { name: "tests", desc: "bun test --watch · 1 fail · right", screen: () => tests },
    { name: "shell-1", desc: "this pane", screen: () => [dim("this pane — Claude Code")] },
    { name: "nas", desc: "ssh nas · ~/stacks", screen: () => NAS },
  ];
  let shown: number | null = null;
  let attached = false;
  sc.paneFn = () =>
    shown == null
      ? null
      : {
          title: `pane:${panes[shown].name} · ${attached ? "attached" : "preview"}`,
          rows: panes[shown].screen(),
          foot: dim(`conch read · live · ${panes[shown].screen().length} lines`),
          keys: "⌥P pin",
          color: BLUE,
          peek: panes[shown].screen().find((l) => /pass/.test(plain(l))),
        };
  sc.welcome(2);
  await sc.type("fix this @pane:");
  let sel = 0;
  sc.aboveFn = () => [
    dim("  panes in this Conch workspace · ↑↓ ⇥"),
    ...panes.map((p, i) =>
      i === sel
        ? `${bgc(236)}${fg(BLUE, `  ❯ @pane:${p.name.padEnd(9)}`)}${bgc(236)} ${fg(BLUE, p.desc)}${R}`
        : `    ${"@pane:" + p.name.padEnd(9)} ${dim(p.desc)}`,
    ),
  ];
  shown = 0;
  await sc.focus([2, 0], (i) => {
    sel = i;
    shown = i;
  }, 600);
  sc.f.input = "fix this @pane:tests ";
  attached = true;
  sc.aboveFn = () => [`  ${chip("⧉ pane:tests", 24)} ${chip("10 lines", 236, 250)} ${dim("attached on send · ⌫ removes")}`];
  sc.draw();
  await sc.wait(1600);
  await sc.send();
  sc.aboveFn = null;
  sc.f.above = [];
  sc.f.log.pop();
  sc.out(`${fg(BLUE, "⧉ pane:tests")} — 10 lines from conch read`, "✗ scrolls to the caret", "  Expected: 0  Received: -18", "  at ui/test/minimap.test.js:88:29");
  sc.start("Fix the failing minimap test");
  await sc.spin("Reading", 1300);
  sc.tool("Read", "ui/src/minimap.js");
  sc.out("Read 318 lines");
  await sc.spin("Thinking", 1200);
  sc.say("firstRow goes negative when the caret is above the first row. Clamping it.");
  sc.tool("Update", "ui/src/minimap.js");
  sc.diff("ui/src/minimap.js", [[" ", 141, "const rows = Math.ceil(h / LINE);"], ["-", 142, "this.firstRow = Math.floor(y / LINE) - pad;"], ["+", 142, "this.firstRow = Math.max(0, Math.floor(y / LINE) - pad);"]]);
  await sc.wait(700);
  tests = PASS;
  sc.draw();
  sc.tool("conch_read", 'pane: "tests", tail: 3');
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Watching for changes…");
  sc.say("Fixed: firstRow is clamped at 0, and the tests pane is green (12 pass).");
  sc.finish("Fixed — the tests pane is green");
  sc.f.above = [`  ${chip("⧉ pane:tests", 22)} ${fg(GREEN, "12 pass")} ${dim("· still watching · @pane:tests attaches it again")}`];
  sc.draw();
});

// 3. Process dock: a PreToolUse hook takes a backgrounded Bash command (a job
// that would die with the turn) and runs it as a process the mod manages; the
// mod's pane shows its log, a matcher spots "ready", and dock_wait lets
// Claude wait on it. Above the prompt: the process as a chip, with Restart
// and Stop.
SCENES.push(async (sc) => {
  const log: string[] = [];
  let state: "none" | "starting" | "ready" = "none";
  let focus = -1;
  let upAt = 0;
  sc.paneFn = () =>
    state === "none"
      ? null
      : {
          title: "dev · bun run dev",
          rows: log,
          tail: true,
          foot: state === "ready" ? `${fg(GREEN, "✓ ready")} · :5173 ${dim("· matched /ready in/")}` : `${fg(YELLOW, "◌ starting")} ${dim("· waiting for /ready in/")}`,
          keys: "⌥L follow · ⌥K stop",
          color: state === "ready" ? GREEN : YELLOW,
        };
  sc.aboveFn = () =>
    state === "none"
      ? []
      : [
          `  ${state === "ready" ? chip("● dev :5173 ready", 22, 120) : chip("◌ dev starting…", 58, 229)} ${btn("Restart", focus === 0)} ${btn("Stop", focus === 1, RED)}  ${dim("pid 48121 · up " + mmss(sc.clock - upAt))}`,
        ];
  sc.welcome(3);
  await sc.type("start the dev server and check the page loads");
  await sc.send();
  sc.start("Start the dev server");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", "bun run dev &");
  sc.out(
    fg(YELLOW, "PreToolUse:Bash · process-dock took the job"),
    `→ ${bold("dock start dev -- bun run dev")}`,
    "a job backgrounded here dies with the turn; the dock keeps it and shows its log",
  );
  state = "starting";
  upAt = sc.clock;
  sc.f.statusR = fg(YELLOW, "◌ dev starting");
  sc.draw();
  sc.tool("dock_wait", 'name: "dev", ready: /ready in/, timeout: "30s"');
  const lines = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun run dev`,
    dim("$ vite --port 5173"),
    "",
    `  ${fg(GREEN, bold("VITE"))} ${fg(GREEN, "v6.0.7")}  ready in ${bold("2318")} ms`,
    "",
    `  ${fg(GREEN, "➜")}  ${bold("Local")}:   ${fg(80, "http://localhost:5173/")}`,
    dim("  ➜  Network: use --host to expose"),
  ];
  const steps = [300, 700, 300, 700, 150, 150, 250];
  for (let i = 0; i < lines.length; i++) {
    log.push(lines[i]);
    if (i === 3) {
      state = "ready";
      sc.f.statusR = fg(GREEN, "● dev :5173");
    }
    await sc.spin("Waiting on dev", steps[i]);
  }
  sc.out('ready after 2.3s · matched "ready in 2318 ms"', "http://localhost:5173/");
  sc.tool("Fetch", "http://localhost:5173/");
  await sc.spin("Fetching", 700);
  log.push(dim("  GET / 200 · 14.2 KB"));
  sc.out("200 OK · 14.2 KB · <title>Conch</title>");
  sc.say("The dev server is up on :5173 in the process dock, and the page loads. It keeps running after this turn.");
  sc.finish("Dev server up on :5173");
  focus = 0;
  sc.draw();
  await sc.wait(900);
  focus = -1;
  sc.draw();
});

// 4. Collision guard: PreToolUse on Edit/Write asks Conch which
// agent last touched the file, and asks you before stepping on it. Pane: the
// other agent's diff. Above the prompt: an amber warning band with buttons.
SCENES.push(async (sc) => {
  const AGENTS = [
    `${fg(YELLOW, "✶")} Fix ssh reconnect backoff`,
    dim("  working · ui/src/terminals.js +14 −3"),
    `${fg(GRAY, "✳")} Cut the 26.10.33 release`,
    dim("  idle · 20m"),
    `${fg(ORANGE, "●")} this session`,
  ];
  const DIFF = [
    bold("Fix ssh reconnect backoff"),
    dim("hut_sh_backoff · m5max · 6m ago"),
    dim("ui/src/terminals.js · +14 −3"),
    "",
    fg(VIOLET, "@@ backoff() @@"),
    `${bgc(52)}- const FIRST_RETRY_MS = 2000;${R}`,
    `${bgc(22)}+ const FIRST_RETRY_MS = 250;${R}`,
    `${bgc(22)}+ const MAX_RETRY_MS = 30_000;${R}`,
    fg(VIOLET, "@@ link.nudge() @@"),
    `${bgc(52)}- if (asleep) return;${R}`,
    `${bgc(22)}+ if (asleep) this.retry();${R}`,
  ];
  let mode: "agents" | "diff" = "agents";
  let showing = false;
  sc.paneFn = () =>
    mode === "agents"
      ? { title: "Agents · this repo", rows: AGENTS, foot: dim("conch-collision is watching"), keys: "⌥A" }
      : {
          title: "Their diff · terminals.js",
          rows: DIFF,
          foot: showing ? fg(YELLOW, "▸ opened by [ Show diff ]") : dim("their change, not yet landed"),
          keys: "j/k scroll",
          color: YELLOW,
          peek: "'Fix ssh reconnect backoff' · +14 −3",
        };
  sc.welcome(4);
  await sc.type("make the reconnect retry faster after the Mac wakes");
  await sc.send();
  sc.start("Faster reconnect after wake");
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/terminals.js");
  sc.out("Read 4012 lines");
  sc.say("I'll shorten the first retry in the link's backoff.");
  sc.tool("Update", "ui/src/terminals.js");
  sc.out(fg(YELLOW, "PreToolUse:Update · paused by conch-collision"));
  sc.state("blocked", { kind: "question", msg: "terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago" });
  sc.notify("Collision: ui/src/terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago");
  sc.title(`✳ ${sc.task}`);
  mode = "diff";
  sc.f.placeholder = "paused by conch-collision — choose above (←/→ ⏎)";
  sc.f.statusR = fg(YELLOW, "⚠ collision · terminals.js");
  let sel = 0;
  sc.aboveFn = () => [
    {
      bg: 94,
      text: ` ${fg(229, bold("⚠ ui/src/terminals.js"))} ${fg(230, "was edited by")} ${fg(229, bold("'Fix ssh reconnect backoff'"))} ${fg(230, "6m ago")}`,
      right: fg(223, "m5max · +14 −3"),
      short: ` ${fg(229, bold("⚠ terminals.js"))} ${fg(230, "edited by")} ${fg(229, bold("'Fix ssh reconnect backoff'"))} ${fg(230, "6m ago")}`,
    },
    {
      bg: 58,
      text: `   ${btn("Allow", sel === 0, YELLOW)} ${btn("Deny", sel === 1, YELLOW)} ${btn("Show diff", sel === 2, YELLOW)}  ${fg(223, "edit anyway · leave it to them · their change →")}`,
      short: `   ${btn("Allow", sel === 0, YELLOW)} ${btn("Deny", sel === 1, YELLOW)} ${btn("Show diff", sel === 2, YELLOW)}`,
    },
  ];
  await sc.focus([2, 1], (i) => {
    sel = i;
    if (i === 2) showing = true;
  }, 450);
  sc.f.placeholder = null;
  sc.aboveFn = () => [{ bg: 52, text: ` ${fg(RED, "✗")} ${fg(224, "Denied — left ui/src/terminals.js to 'Fix ssh reconnect backoff'")}`, short: ` ${fg(RED, "✗")} ${fg(224, "Denied — left terminals.js to the other agent")}` }];
  sc.state("working");
  sc.deny("Denied by conch-collision: 'Fix ssh reconnect backoff' is still working on this file");
  await sc.spin("Thinking", 1100);
  sc.say("Another agent is mid-change in terminals.js and already shortened the first retry. I'll send it the wake case instead of editing over it.");
  sc.tool("conch_send", `agent: "Fix ssh reconnect backoff", text: "also retry at once on wake (NSWorkspace didWake)"`);
  sc.out("queued for its next turn");
  sc.aboveFn = () => [{ bg: 235, text: ` ${fg(GREEN, "✓")} sent to 'Fix ssh reconnect backoff' ${dim("· queued for its next turn")}`, short: ` ${fg(GREEN, "✓")} sent to 'Fix ssh reconnect backoff'` }];
  sc.f.statusR = fg(GREEN, "✓ no collision");
  sc.finish("Left terminals.js to the other agent");
  sc.draw();
});

// 5. Cache keeper: a band above the prompt from the statusline JSON and
// the usage API, a countdown to the prompt cache's expiry, and 9;4 progress
// mirroring the context's fill on the tab. Pane: the usage in detail.
SCENES.push(async (sc) => {
  let ctx = 142;
  let warmUntil = 222; // 3:42
  let lastPct = -1;
  let rewarmed = false;
  sc.aboveFn = () => {
    const left = Math.max(0, warmUntil - sc.clock);
    const warm = rewarmed ? fg(GREEN, "♨ re-warmed") : left > 60 ? fg(GREEN, "♨ cache warm") : fg(YELLOW, "♨ cache cooling");
    return [{
      bg: 235,
      text: ` ${fg(BLUE, "ctx")} ${meter(ctx / 200, 12)} ${ctx}k/200k ${dim("│")} 5h ${meter(0.61, 6)} 61% ${dim("│")} wk ${meter(0.23, 6)} 23% ${dim("│")} ${warm} ${bold(mmss(left))}`,
      short: ` ${fg(BLUE, "ctx")} ${meter(ctx / 200, 6)} ${ctx}k ${dim("│")} 5h 61% ${dim("│")} wk 23% ${dim("│")} ${warm} ${bold(mmss(left))}`,
    }];
  };
  sc.paneFn = () => {
    const left = Math.max(0, warmUntil - sc.clock);
    const parts: [string, number][] = [["system", 3.1], ["tools", 18.4], ["memory", 2.2], ["files", 23.7 + (ctx - 142)], ["messages", 94.6]];
    return {
      title: "Usage",
      rows: [
        `${bold("context")}  ${ctx}k / 200k`,
        ` ${meter(ctx / 200, 20)}`,
        ...parts.map(([k, v]) => ` ${dim(k.padEnd(9))}${v.toFixed(1).padStart(5)}k ${fg(BLUE, "▪".repeat(Math.max(1, Math.round(v / 10))))}`),
        "",
        bold("limits"),
        ` 5h ${meter(0.61, 10)} 61% ${dim("· resets 2:14")}`,
        ` wk ${meter(0.23, 10)} 23% ${dim("· resets Thu")}`,
        "",
        bold("prompt cache"),
        ` ${left > 60 ? fg(GREEN, "♨ warm") : fg(YELLOW, "♨ cooling")} · ${mmss(left)} left of 5:00`,
        ` ${meter(left / 300, 20)}`,
        dim(` ${rewarmed ? "re-warmed · 1 ping" : "last write 12:41"} · ${ctx}k cached`),
      ],
      foot: dim("statusline JSON + usage API"),
      keys: "⌥U",
      peek: `${ctx}k ctx · cache ${mmss(left)}`,
    };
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
  rewarmed = true;
  sc.f.statusR = fg(GREEN, "♨ re-warmed before expiry");
  sc.draw();
  await sc.wait(2400);
  rewarmed = false;
  sc.draw();
  sc.ticking = false;
});

// 6. Touch map: PostToolUse on Read/Edit/Write keeps a list, drawn as
// the mod's pane; ⌘⇧Y opens the review of the edits. Above the prompt: a
// slim one-line summary.
SCENES.push(async (sc) => {
  const files: { kind: "read" | "edit" | "new"; path: string; note: string }[] = [];
  let reads = 0;
  const icon = (k: string) => (k === "read" ? fg(BLUE, "◎") : k === "edit" ? fg(YELLOW, "✎") : fg(GREEN, "✚"));
  const count = (k: string) => files.filter((f) => f.kind === k).length;
  const touch = (kind: "read" | "edit" | "new", path: string, note: string) => {
    if (kind === "read") reads++;
    const at = files.findIndex((f) => f.path === path);
    const row = { kind, path, note };
    if (at >= 0) files[at] = row;
    else files.push(row);
    sc.draw();
  };
  sc.paneFn = () => {
    const changed = count("edit") + count("new");
    return {
      title: `Touched · ${files.length}`,
      rows: files.length
        ? [...files.flatMap((f) => [`${icon(f.kind)} ${f.path.replace(/^ui\//, "")}`, `  ${dim(f.note)}`]), "", dim(`${icon("read")} read  ${icon("edit")} edited  ${icon("new")} new`)]
        : [dim("nothing yet")],
      foot: changed ? `${fg(ORANGE, "⌘⇧Y")} Review ${changed} →` : dim("nothing changed yet"),
      keys: "⏎ open · ⌘⇧Y review",
      peek: files.length ? `${files.at(-1)!.path.replace(/^ui\//, "")} · ${changed} to review` : "nothing yet",
    };
  };
  sc.aboveFn = () => {
    const changed = count("edit") + count("new");
    return [
      `  ${fg(BLUE, "R")} ${reads} ${dim("·")} ${fg(YELLOW, "E")} ${count("edit")} ${dim("·")} ${fg(GREEN, "C")} ${count("new")}` +
        (changed ? ` ${dim("·")} ${fg(ORANGE, "⌘⇧Y")} Review` : ""),
    ];
  };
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
  sc.tool("Read", "ui/src/minimapCanvas.js");
  touch("read", "ui/src/minimapCanvas.js", "read · 96 lines · no hits");
  sc.out("Read 96 lines");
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
// value; PostToolUse redacts one that turns up in a tool's output. Pane: the
// shield's log. Above the prompt: a red alert band, then a toast.
SCENES.push(async (sc) => {
  let blocked = 0, redacted = 0;
  const events: string[] = [];
  const ev = (glyph: string, text: string, sub?: string) => {
    events.push(`${dim(mmss(sc.clock))} ${glyph} ${text}`);
    if (sub) events.push(`     ${dim(sub)}`);
  };
  sc.paneFn = () => ({
    title: "Shield log",
    rows: [dim("guarding kit secrets (names only):"), dim("ghcr · spaces · anthropic-ci · …"), "", ...(events.length ? events : [dim("nothing caught yet")])],
    foot: `${fg(RED, `✗ ${blocked}`)} blocked · ${fg(VIOLET, `◈ ${redacted}`)} redacted`,
    keys: "⌥S",
    color: blocked ? VIOLET : GRAY,
    tail: true,
  });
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
  ev(fg(RED, "✗"), "blocked echo $TOKEN", "would print ghcr");
  sc.deny(
    "Denied by secret-shield: this prints the ghcr secret into the transcript (echo $TOKEN)",
    dim("Pass it on stdin instead: kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin"),
  );
  sc.notify("Secret shield blocked a command that would print the ghcr secret");
  sc.f.above = [
    {
      bg: 52,
      text: ` ${fg(RED, bold("✗ secret-shield blocked"))} ${fg(224, "echo $TOKEN would print the ghcr secret into the transcript")}`,
      short: ` ${fg(RED, bold("✗ secret-shield blocked"))} ${fg(224, "echo $TOKEN (ghcr)")}`,
    },
    {
      bg: 52,
      text: `   ${fg(217, "↳ on stdin:")} ${fg(224, "kit secret get ghcr | docker login ghcr.io --password-stdin")}`,
      short: `   ${fg(217, "↳ pass it on stdin:")} ${fg(224, "… | docker login --password-stdin")}`,
    },
  ];
  sc.draw();
  await sc.wait(2200);
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 900);
  ev(fg(GREEN, "✓"), "ghcr passed on stdin");
  sc.f.above = [];
  sc.out("Login Succeeded");
  sc.tool("Bash", "cat ~/.docker/config.json");
  redacted++;
  entry();
  ev(fg(VIOLET, "◈"), "redacted 1 value", "ghcr · docker config.json");
  sc.out("{", '  "auths": {', `    "ghcr.io": { "auth": "${fg(VIOLET, "••••redacted")}" }`, "  }", "}", fg(VIOLET, "secret-shield redacted 1 value (ghcr) before Claude saw it"));
  await sc.toast([`${fg(VIOLET, "◈ secret-shield")} redacted 1 value`, dim("ghcr, in cat ~/.docker/config.json")], VIOLET, 2000);
  sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
  await sc.spin("Pushing", 1500);
  sc.out("dev: digest: sha256:4f1c9a…e902 size: 1784");
  sc.say("Pushed ghcr.io/hutsonlabs/conch:dev. The token went through stdin and never reached the transcript.");
  sc.f.above = [{ bg: 235, text: ` ${fg(VIOLET, "◈")} shield ${dim("·")} ${fg(RED, "1 blocked")} ${dim("·")} ${fg(VIOLET, "1 redacted")} ${dim("·")} ${fg(GREEN, "no secret reached the transcript")}`, short: ` ${fg(VIOLET, "◈")} shield ${dim("·")} ${fg(RED, "1 blocked")} ${dim("·")} ${fg(VIOLET, "1 redacted")} ${dim("·")} ${fg(GREEN, "nothing leaked")}` }];
  sc.finish("Pushed conch:dev to ghcr");
  sc.draw();
});

// 8. /detach: a slash command that hands the session to a detached Conch
// agent (`conch agent run --resume`), which keeps working after you quit.
// Pane: the agent's live progress. Above the prompt: a toast and [ Open ]
// [ Follow ].
SCENES.push(async (sc) => {
  const steps: [number, number, string][] = [];
  let lo = 1140, hi = 1183, detached = false, follow = false, focus = -1;
  sc.paneFn = () =>
    !detached
      ? null
      : {
          title: `ag-7f3 · ${follow ? "following" : "detached"}`,
          rows: [
            `${fg(YELLOW, "●")} working ${dim(`· turn ${3 + steps.length}`)}`,
            dim("Bisect the minimap flake"),
            "",
            `range ${bold(`${lo}–${hi}`)} ${dim(`(${hi - lo + 1} runs)`)}`,
            `${meter(steps.length / 6, 12)} ${dim(`step ${steps.length}/6`)}`,
            "",
            ...steps.map(([run, of, note]) => ` ${run} ${note === "good" ? fg(GREEN, "✓ good") : fg(RED, `✗ flaky ${of}/20`)}`),
          ],
          tail: true,
          foot: dim("conch agent attach ag-7f3"),
          keys: "⌥F follow",
          color: GREEN,
        };
  sc.welcome(8);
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
  detached = true;
  sc.aboveFn = () => [`  ${btn("Open", focus === 0, GREEN)} ${btn("Follow", focus === 1, GREEN)}  ${dim(follow ? "following ag-7f3 in the pane" : "open it in Conch · follow it here")}`];
  await sc.toastIn([`${fg(GREEN, "⇱")} Moved to Conch agent ${bold("ag-7f3")}`, dim("it keeps working after you quit · Sessions")], GREEN);
  sc.say("This session now runs as ag-7f3. You can quit here; it'll ring when the bisect is done.");
  await sc.focus([1], (i) => (focus = i), 500);
  follow = true;
  focus = -1;
  sc.draw();
  const plan: [number, number, string, number, number][] = [
    [1161, 0, "good", 1162, 1183],
    [1172, 3, "flaky", 1162, 1172],
    [1167, 0, "good", 1168, 1172],
    [1170, 2, "flaky", 1168, 1170],
  ];
  for (const [run, of, note, nlo, nhi] of plan) {
    await sc.wait(700);
    steps.push([run, of, note]);
    lo = nlo;
    hi = nhi;
    sc.draw();
    if (steps.length === 2) await sc.toastOut();
  }
});

// 9. kit guard: kit's guard and session context as the mod's own hooks,
// in-process: a SessionStart banner of machines and secret names (no
// values), and git writes in a jj repo denied with the jj command to use.
// Pane: the guard's rules and its decisions. Above the prompt: the banner,
// collapsing to one line, and a suggestion row after the deny.
SCENES.push(async (sc) => {
  const decisions: string[] = [];
  sc.paneFn = () => ({
    title: "kit guard",
    rows: [
      bold("rules"),
      ` ${fg(RED, "✗")} git writes in a jj repo ${dim("→ jj")}`,
      ` ${fg(RED, "✗")} moving main ${dim("→ kit merge")}`,
      ` ${fg(RED, "✗")} jj git push ${dim("→ kit push")}`,
      ` ${fg(RED, "✗")} secret values in output`,
      ` ${fg(GREEN, "✓")} read-only git`,
      "",
      bold("decisions"),
      ...(decisions.length ? decisions : [dim(" none yet")]),
    ],
    foot: dim("in-process · no kit call per hook"),
    keys: "⌥G",
    color: GREEN,
    peek: decisions.length ? `${decisions.length > 2 ? "✓ jj commit" : "✗ git commit → jj"} · 5 rules` : "5 rules · no decisions yet",
  });
  const BANNER: Row[] = [
    { bg: 235, text: ` ${fg(GREEN, "⛭")} ${bold("SessionStart · kit")}`, right: dim("folds to a line in a moment") },
    { bg: 235, text: `   ${dim("machines")}  m5max ${dim("(here)")} · nas · studio · box · pi ${fg(RED, "(down)")}` },
    { bg: 235, text: `   ${dim("secrets ")}  ghcr · spaces · anthropic-ci · asc-key · tailscale ${dim("(names only)")}`, short: `   ${dim("secrets ")}  ghcr · spaces · anthropic-ci · asc-key · …` },
    { bg: 235, text: `   ${dim("repo    ")}  jj · trunk main · workspace agent-aa50 · @ kxryzmor`, short: `   ${dim("repo    ")}  jj · main · agent-aa50 · @ kxryzmor` },
  ];
  const LINE: Row = {
    bg: 235,
    text: ` ${fg(GREEN, "⛭")} kit ${dim("·")} m5max ${dim("·")} 5 machines ${fg(RED, "(pi down)")} ${dim("·")} 5 secrets ${dim("·")} jj ${fg(VIOLET, "@")} kxryzmor ${dim("·")} ${fg(GREEN, "guard on")}`,
    short: ` ${fg(GREEN, "⛭")} kit ${dim("·")} 5 machines ${fg(RED, "(pi down)")} ${dim("·")} 5 secrets ${dim("·")} ${fg(VIOLET, "@")} kxryzmor`,
  };
  let suggest: Row | null = null;
  sc.f.above = BANNER;
  sc.f.statusR = fg(GREEN, "⛭ kit guard on");
  sc.welcome(9);
  await sc.wait(2400);
  for (const n of [3, 2]) {
    sc.f.above = BANNER.slice(0, n);
    sc.draw();
    await sc.wait(150);
  }
  sc.aboveFn = () => [LINE, ...(suggest ? [suggest] : [])];
  sc.draw();
  await sc.type("commit the minimap fix");
  await sc.send();
  sc.start("Commit the minimap fix");
  await sc.spin("Thinking", 1100);
  sc.tool("Bash", 'git commit -am "fix(minimap): await the first frame"');
  decisions.push(` ${fg(RED, "✗")} git commit -am …`, `   ${dim("→ jj commit -m …")}`);
  sc.deny("Denied by kit guard (in-process): git writes bypass jj in a jj repo", `Use: ${bold('jj commit -m "fix(minimap): await the first frame"')}`);
  sc.notify("kit guard: use jj commit, not git commit, in a jj repo");
  suggest = {
    text: `  ${fg(YELLOW, "↳ in a jj repo:")} ${bold('jj commit -m "fix(minimap): await the first frame"')}  ${btn("⇥ use", true, YELLOW)} ${btn("esc")}`,
    short: `  ${fg(YELLOW, "↳")} ${bold('jj commit -m "fix(minimap): …"')}  ${btn("⇥ use", true, YELLOW)} ${btn("esc")}`,
  };
  sc.draw();
  await sc.wait(1800);
  sc.tool("Bash", 'jj commit -m "fix(minimap): await the first frame"');
  await sc.spin("Running", 700);
  decisions.push(` ${fg(GREEN, "✓")} jj commit -m …`);
  sc.out("Working copy  (@) now at: zpqrsnlk 1c9e04a2 (empty) (no description set)", "Parent commit (@-)      : kxryzmor 7d2f61b0 fix(minimap): await the first frame");
  sc.say("Committed as kxryzmor. Land it with kit merge when you're ready.");
  suggest = `  ${fg(GREEN, "↳ next:")} ${btn("kit merge", true, GREEN)} ${btn("jj log")} ${btn("kit push")}`;
  sc.finish("Committed kxryzmor");
  sc.draw();
});

/* ---- the menu and the player ---- */

/// The `claude mods` list; a mod in `off` (by id) is dimmed and says so.
export function modsMenu(off: Set<string> = new Set()): string {
  const rows = MODS.map((m, i) =>
    off.has(m.id)
      ? `  ${dim(String(i + 1).padStart(2))}  ${dim(m.name.padEnd(28))} ${dim("off")} ${dim(m.line)}`
      : `  ${fg(ORANGE, String(i + 1).padStart(2))}  ${bold(m.name.padEnd(28))} ${dim(m.line)}`,
  );
  return [
    `${fg(ORANGE, "✻")} ${bold("Claude Code mods for Conch")} ${dim(`— ${MODS.length} plugins of TypeScript hooks, shipped with Conch`)}`,
    "",
    ...rows,
    "",
    `  Play one: ${bold("claude mod 3")} · every one that's on: ${bold("claude mod all")} · in a scene: n next · p back · r replay · q quit`,
    `  All that are on, together in one session: ${bold("claude mods live")} ${dim("(1–9 turn mods on and off as it plays)")}`,
    `  Manage: ${bold("Settings → Claude mods")}`,
    "",
  ].join("\r\n");
}

/// What `claude mod <n>` says for a mod that is off, instead of playing it.
export function modOff(n: number): string {
  const m = MODS[n - 1];
  return `${m.name} (mod ${n}, ${m.id}) is off. Turn it on in Settings → Claude mods, then run claude mod ${n} again.\r\n`;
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
/// ^C quits; once it's played: n ⏎ next, p back, r replay, 1–9 a mod, q quit.
/// A mod `on` says is off is passed over, in the direction of travel.
export function playMods(io: ModIO, from: number, auto: boolean, on: (n: number) => boolean = () => true): Player {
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
    let dir = 1;
    try {
      while (n >= 1 && n <= MODS.length) {
        if (!on(n)) {
          n += dir;
          continue;
        }
        dir = 1;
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
        let last = true;
        for (let m = n + 1; m <= MODS.length; m++) if (on(m)) last = false;
        scene.f.hint =
          `  ${fg(ORANGE, "■")} ${bold(`mod ${n}/${MODS.length}`)} ${MODS[n - 1].name} ${dim("—")} ` +
          (auto && !last ? dim("next in 4s · ") : "") +
          dim(`${last ? "" : "n next · "}p back · r replay · q quit`);
        scene.draw();
        const k = await nextKey(auto && !last ? 4000 : null);
        if (k === null || k === "n" || k === "\r" || k === " ") n++;
        else if (k === "p") {
          n = Math.max(1, n - 1);
          dir = -1;
        }
        else if (k === "r") continue;
        else if (/^[1-9]$/.test(k) && Number(k) <= MODS.length) n = Number(k);
        else break;
        // Between scenes the pane is a fresh one: its marks reset.
        io.write(osc("9;4;0"));
      }
    } catch (e) {
      if (e !== STOP) throw e;
    } finally {
      // A new prompt drops working and blocked; done stays until you type
      // in the pane (programStatus.js).
      io.status(ctl.records.filter((r) => r.state === "done" || r.state === "error"));
      io.live(null, null);
      io.write(osc("9;4;0") + osc("0;") + `${ESC}?1049l${ESC}?25h`);
    }
  };

  return { key, redraw: () => scene?.draw(), done: run() };
}

/* ---- live: every mod that's on, together, in one session ---- */

// `claude mods live` plays one Claude Code session with every mod that's on
// running at once, so their sum shows: their panes share the column beside
// the conversation (the two most recently changed boxed, the rest one-line
// strips), their AbovePrompt rows stack in mod order, their entries share
// the status line's right side — except what a pane in the column already
// shows: while it's there, its mod's informational rows and entry go (its
// buttons and alerts stay), and they come back when the panes go below.
// Keys 1–9 turn a mod on or off mid-session (the same switch as Settings ›
// Claude mods) and the screen follows at once; what a mod would have done, it does from its next hook. Where a mod
// that's off would have acted, a dim ※ line says what didn't happen.
//
// The session looks like this Mac's Claude Code (a Look, read from
// ~/.claude by the demo backend): its theme's colours, its status line's
// own output on the left under the prompt, its permission mode, its output
// style (short replies), spinner tips as set, and the hooks settings.json
// already has (kit's own guard denies a git write even with kit guard off).

/// How this Mac's Claude Code looks, from ~/.claude/settings.json (and the
/// theme it names); demo.ts reads it, SNAPSHOT is the fallback.
export type Look = {
  /// Where it came from, shown in the session's header.
  source: string;
  model: string;
  version: string;
  themeName: string;
  /// The theme's overrides, Claude Code's names → "#rrggbb".
  theme: Record<string, string>;
  /// The status line command's output (ANSI), or null for none.
  statusLine: string | null;
  outputStyle: string;
  /// permissions.defaultMode.
  mode: string;
  spinnerTips: boolean;
  /// settings.json runs kit's hooks itself (kit hook guard / context).
  kitHooks: boolean;
};

/// This workstation's settings as of the mockup (Dec 2026).
export const SNAPSHOT: Look = {
  source: "snapshot of ~/.claude/settings.json",
  model: "Opus 5.5",
  version: "2.1.353",
  themeName: "Conch — Subliminal",
  theme: {
    claude: "#6699cc", text: "#d4d4d4", subtle: "#7f7f7f", success: "#a9cfa4", error: "#e15a60", warning: "#ffe2a9",
    promptBorder: "#707278", userMessageBackground: "#343840", diffAdded: "#45514f", diffRemoved: "#543a41", autoAccept: "#f1a5ab",
  },
  statusLine: "\x1b[36m~/code/conch\x1b[0m \x1b[35mmain\x1b[0m",
  outputStyle: "Concise",
  mode: "auto",
  spinnerTips: false,
  kitHooks: true,
};

/// A Look's theme as the transcript's colours.
export function themeOf(look: Look): Theme {
  const t = look.theme;
  return {
    claude: t.claude ?? ORANGE, text: t.text ?? WHITE, subtle: t.subtle ?? GRAY, ok: t.success ?? GREEN, err: t.error ?? RED,
    warn: t.warning ?? YELLOW, border: t.promptBorder ?? GRAY, userBg: t.userMessageBackground ?? null,
    addBg: t.diffAdded ?? 22, delBg: t.diffRemoved ?? 52, mode: t.autoAccept ?? VIOLET, tool: t.success ?? GREEN,
  };
}

/// The permission mode's line under the prompt, as Claude Code words it.
const MODE_LINE: Record<string, string> = {
  auto: "⏵⏵ auto mode on",
  acceptEdits: "⏵⏵ accept edits on",
  plan: "⏸ plan mode on",
  bypassPermissions: "⏵⏵ bypass permissions on",
};

/// Short names for the legend, in MODS order.
const SHORT = ["bridge", "@pane", "dock", "collide", "cache", "touch", "shield", "detach", "kit"];

type Slot = { view: () => PaneView | null; sig: string; at: number };

class LiveScene extends Scene {
  /// Each mod's parts, by mod id; drawn only while the mod is on.
  panes = new Map<string, Slot>();
  /// A mod's informational AbovePrompt rows (what its pane shows too):
  /// drawn only while its pane isn't in the column beside the conversation.
  aboves = new Map<string, () => Row[]>();
  /// A mod's AbovePrompt rows that ask for something (buttons, an alert,
  /// autocomplete): always drawn while the mod is on.
  acts = new Map<string, () => Row[]>();
  /// A mod's status line entry: like aboves, only while its pane isn't shown.
  entries = new Map<string, () => string>();
  dirty = false;
  ticks = 0;
  legendNote = "";

  constructor(io: ModIO, ctl: Ctl, public look: Look, public isOn: (id: string) => boolean) {
    super(io, ctl);
    this.th = themeOf(look);
  }

  on(id: string) {
    return this.isOn(id);
  }
  pane(id: string, view: () => PaneView | null) {
    this.panes.set(id, { view, sig: "", at: 0 });
  }
  /// What didn't happen because a mod is off.
  note(text: string) {
    this.log(dim(`※ ${text}`), "");
  }
  /// The status bridge's OSC 7501: only while it's on.
  state(state: StatusRecord["state"], opt: { kind?: StatusRecord["kind"]; msg?: string } = {}) {
    if (this.on("conch-status-bridge")) super.state(state, opt);
  }

  draw() {
    this.onDraw?.();
    const ids = MODS.map((m) => m.id).filter((id) => this.on(id));
    const panes: { p: PaneView; at: number }[] = [];
    const paned = new Set<string>();
    for (const id of ids) {
      const slot = this.panes.get(id);
      const p = slot?.view();
      if (!slot || !p) continue;
      const sig = p.sig ?? p.title + "\n" + p.rows.join("\n") + (p.foot ?? "");
      if (sig !== slot.sig) {
        slot.sig = sig;
        slot.at = ++this.ticks;
      }
      panes.push({ p, at: slot.at });
      paned.add(id);
    }
    // A pane in the column beside the conversation already says what the
    // mod's band and status entry would; those go while it's there, so the
    // prompt isn't crowded. Narrow (the pane below, one at a time), they're back.
    const shown = (id: string) => paned.has(id) && Math.max(40, this.io.cols()) >= PANE_BESIDE;
    const above = ids.flatMap((id) => [...(shown(id) ? [] : this.aboves.get(id)?.() ?? []), ...(this.acts.get(id)?.() ?? [])]);
    const right = ids.map((id) => (shown(id) ? "" : this.entries.get(id)?.() ?? "")).filter(Boolean).join(dim(" · "));
    let status = this.look.statusLine ?? "";
    if (status && this.dirty && !plain(status).trimEnd().endsWith("!")) status += fg(YELLOW, "!");
    const legend = MODS.map((m, i) =>
      this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}${SHORT[i]}` : dim(`${i + 1}○${SHORT[i]}`),
    ).join(" ");
    const { text, screen } = renderLive({
      f: this.f, th: this.th, panes, above, status, right,
      mode: MODE_LINE[this.look.mode] ?? "",
      legend: { text: ` ${legend}`, right: this.legendNote || dim("1–9 on/off · r replay · q quit") },
    }, this.io.cols(), this.io.rows());
    this.io.write(text);
    this.io.live(this.shown || null, screen);
  }
}

/// The column beside the conversation: every open pane, in mod order; the
/// two most recently changed boxed (as tall as they need, shared), the rest
/// one-line strips of their title and gist.
function paneColumn(panes: { p: PaneView; at: number }[], w: number, h: number): string[] {
  if (!panes.length || h < 1) return [];
  const recent = panes.map((_, i) => i).sort((a, b) => panes[b].at - panes[a].at);
  const natural = (p: PaneView) => p.rows.length + 2 + (p.foot ? 1 : 0);
  // Box the most recent first, each as tall as it needs, while the rest
  // still get a strip row each; the newest gets what's left if it's short.
  const boxes = new Map<number, number>();
  let left = h - panes.length;
  for (const i of recent) {
    const want = Math.max(4, natural(panes[i].p)) - 1;
    if (want <= left) boxes.set(i, want + 1), (left -= want);
    else if (!boxes.size && left >= 3) boxes.set(i, left + 1), (left = 0);
  }
  const out: string[] = [];
  panes.forEach(({ p }, i) => {
    const bh = boxes.get(i);
    if (bh) out.push(...paneBox(p, w, bh));
    else out.push(stripRow(p, w));
  });
  while (out.length < h) out.push(" ".repeat(w));
  return out.slice(0, h);
}

function stripRow(p: PaneView, w: number): string {
  const rows = p.tail ? [...p.rows].reverse() : p.rows;
  const peek = plain(p.peek ?? rows.find((r) => plain(r).trim()) ?? "").trim();
  return fit(`${fg(p.color ?? GRAY, "▸ ◫")} ${bold(p.title)} ${dim("› " + peek)}`, w);
}

type LiveView = {
  f: Frame; th: Theme; panes: { p: PaneView; at: number }[]; above: Row[];
  status: string; right: string; mode: string; legend: { text: string; right: string };
};

function renderLive(v: LiveView, cols: number, rows: number): { text: string; screen: string } {
  const { f, th } = v;
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const beside = v.panes.length > 0 && cols >= PANE_BESIDE;
  const paneW = beside ? Math.max(30, Math.min(46, Math.floor(cols * 0.36))) : 0;
  const W = beside ? cols - paneW - 1 : cols;

  const bottom: string[] = [];
  if (f.spin) bottom.push(fit(f.spin, cols));
  bottom.push(fit("", cols));
  if (f.toast) bottom.push(...toastRows(f.toast, cols));
  bottom.push(...v.above.map((r) => rowText(r, cols)));
  const promptAt = bottom.length + 1;
  const border = f.box ? f.box.border : th.border;
  const inner = f.box ? f.box.lines : [`${fg(th.text, ">")} ${f.input || (f.placeholder ? dim(f.placeholder) : "")}`];
  bottom.push(...promptRows(inner, border, !!f.box, cols));
  if (f.below.length) bottom.push(...f.below.map((l) => fit(l, cols)));
  else {
    bottom.push(rowText({ text: "  " + (v.status || dim("? for shortcuts")), right: v.right }, cols));
    if (v.mode) bottom.push(fit(`  ${fg(th.mode, v.mode)} ${dim("(shift+tab to cycle)")}`, cols));
  }
  // The demo's own row, not Claude Code's: which mods are on.
  bottom.push(rowText({ text: v.legend.text, right: v.legend.right, bg: 234 }, cols));

  let under: string[] = [];
  if (v.panes.length && !beside) {
    const top = [...v.panes].sort((a, b) => b.at - a.at)[0].p;
    const more = v.panes.length > 1 ? dim(` +${v.panes.length - 1}`) : "";
    if (rows >= PANE_STACK) under = paneBox(top, cols, Math.max(4, Math.min(top.rows.length + 3, Math.floor(rows * 0.3))));
    else under = [fit(stripRow(top, cols - 4) + more, cols)];
  }

  const room = Math.max(0, rows - bottom.length - under.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const side = beside ? paneColumn(v.panes, paneW, room) : null;
  const upper = top.map((l, r) => (side ? fit(l, W) + " " + side[r] : fit(l, cols)));

  const all = [...upper, ...under, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box ? -1 : upper.length + under.length + promptAt - cut;
  let text = `${ESC}?25l${ESC}H` + out.join("\r\n");
  if (cursorRow >= 0 && cursorRow < rows) text += `${ESC}${cursorRow + 1};${PROMPT_COL + vlen(f.input)}H${ESC}?25h`;
  return { text, screen: out.map((l) => plain(l).trimEnd()).join("\n") };
}

/// The session: fix a failing test, check the page, commit, push the dev
/// image, detach. Every mod that's on acts where it would.
async function liveScene(sc: LiveScene) {
  const L = sc.look;
  const th = sc.th;
  const ON = (id: string) => sc.on(id);

  /* -- 1 status bridge: the turn's timeline, a band, the entry -- */
  const tl: string[] = [];
  let st = { col: GRAY as Color, glyph: "○", name: "idle", what: "waiting for a prompt" };
  let since = 0;
  const turn = (col: Color, glyph: string, name: string, sent: string, what = "") => {
    st = { col, glyph, name, what };
    if (ON("conch-status-bridge")) tl.push(`${dim(mmss(sc.clock))} ${fg(col, glyph)} ${name}`, `     ${dim("⇢ " + sent)}`);
  };
  sc.pane("conch-status-bridge", () => ({
    title: "Turn timeline", rows: tl.length ? tl : [dim("no turn yet")], foot: `${fg(st.col, st.glyph)} ${st.name}`,
    keys: "⌥T", tail: true, peek: `${st.glyph} ${st.name}`,
  }));
  sc.aboves.set("conch-status-bridge", () => [{
    bg: 235,
    text: ` ${fg(st.col, "▌" + st.glyph)} ${fg(st.col, bold(st.name))} ${dim("·")} ${st.name === "working" ? sc.doing + dim(" · " + mmss(sc.clock - since)) : st.what}`,
    right: dim("Conch: tab · notch · Sessions"),
  }]);
  sc.entries.set("conch-status-bridge", () => fg(st.col, `${st.glyph} ${st.name.split(" ")[0]}`));

  /* -- 2 @pane mentions -- */
  let tests = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`,
    `${fg(RED, "✗")} scrolls to the caret`,
    `  Expected: ${fg(GREEN, "0")}  Received: ${fg(RED, "-18")}`,
    dim("  at ui/test/minimap.test.js:88:29"),
    ` ${fg(GREEN, "11 pass")} ${fg(RED, "1 fail")}`,
  ];
  let mention: "none" | "preview" | "attached" = "none";
  sc.pane("conch-pane-mentions", () => mention === "none" ? null : {
    title: `pane:tests · ${mention}`, rows: tests, foot: dim("conch read · live"), color: BLUE, keys: "⌥P",
    peek: plain(tests.at(-1)!).trim(),
  });
  let mentionRows: Row[] = [];
  sc.acts.set("conch-pane-mentions", () => mentionRows);

  /* -- 3 process dock -- */
  const dockLog: string[] = [];
  let dock: "none" | "starting" | "ready" = "none";
  let upAt = 0;
  sc.pane("conch-process-dock", () => dock === "none" ? null : {
    title: "dev · bun run dev", rows: dockLog, tail: true, color: dock === "ready" ? GREEN : YELLOW, keys: "⌥L",
    foot: dock === "ready" ? `${fg(GREEN, "✓ ready")} · :5173` : fg(YELLOW, "◌ starting"),
    peek: dock === "ready" ? "ready · :5173" : "starting",
  });
  sc.aboves.set("conch-process-dock", () => dock === "none" ? [] : [
    `  ${dock === "ready" ? chip("● dev :5173", 22, 120) : chip("◌ dev starting…", 58, 229)} ${btn("Restart")} ${btn("Stop", false, RED)}  ${dim("pid 48121 · up " + mmss(sc.clock - upAt))}`,
  ]);
  sc.entries.set("conch-process-dock", () => dock === "ready" ? fg(GREEN, "● dev") : dock === "starting" ? fg(YELLOW, "◌ dev") : "");

  /* -- 4 collision guard -- */
  let collide: "watch" | "paused" | "allowed" = "watch";
  let collideSel = 0;
  const THEIRS = [
    bold("Tidy minimap scroll"), dim("hut_sh_tidy · m5max · 4m ago"), "", fg(VIOLET, "@@ scrollTo() @@"),
    `${bgc(th.delBg)}- const pad = 2;${R}`, `${bgc(th.addBg)}+ const pad = PAD_ROWS;${R}`,
  ];
  sc.pane("conch-collision-guard", () => collide === "watch"
    ? { title: "Agents · this repo", rows: [`${fg(YELLOW, "✶")} Tidy minimap scroll`, dim("  working · ui/src/minimap.js")], keys: "⌥A", peek: "1 other agent" }
    : { title: "Their diff · minimap.js", rows: THEIRS, color: YELLOW, keys: "j/k", peek: "Tidy minimap scroll · line 31" });
  sc.acts.set("conch-collision-guard", () => collide === "paused" ? [
    { bg: 94, text: ` ${fg(229, bold("⚠ ui/src/minimap.js"))} ${fg(230, "was edited by")} ${fg(229, bold("'Tidy minimap scroll'"))} ${fg(230, "4m ago")}`, short: ` ${fg(229, bold("⚠ minimap.js"))} ${fg(230, "edited by another agent 4m ago")}` },
    { bg: 58, text: `   ${btn("Allow", collideSel === 0, YELLOW)} ${btn("Deny", collideSel === 1, YELLOW)} ${btn("Show diff", collideSel === 2, YELLOW)}  ${fg(223, "theirs: line 31 · yours: line 142")}` },
  ] : []);
  sc.entries.set("conch-collision-guard", () => collide === "paused" ? fg(YELLOW, "⚠ collision") : "");

  /* -- 5 cache keeper -- */
  let ctx = 38;
  let warmUntil = 300;
  let rewarmed = false;
  sc.aboves.set("conch-cache-keeper", () => {
    const left = Math.max(0, warmUntil - sc.clock);
    const warm = rewarmed ? fg(GREEN, "♨ re-warmed") : left > 60 ? fg(GREEN, "♨ cache warm") : fg(YELLOW, "♨ cache cooling");
    return [{
      bg: 235,
      text: ` ${fg(BLUE, "ctx")} ${meter(ctx / 200, 12)} ${ctx}k/200k ${dim("│")} 5h ${meter(0.61, 6)} 61% ${dim("│")} wk ${meter(0.23, 6)} 23% ${dim("│")} ${warm} ${bold(mmss(left))}`,
      short: ` ${fg(BLUE, "ctx")} ${ctx}k ${dim("│")} 5h 61% ${dim("│")} ${warm} ${bold(mmss(left))}`,
    }];
  });
  sc.pane("conch-cache-keeper", () => ({
    title: "Usage",
    rows: [` ctx ${meter(ctx / 200, 14)} ${ctx}k`, ` 5h  ${meter(0.61, 14)} 61%`, ` wk  ${meter(0.23, 14)} 23%`, ` cache ${mmss(warmUntil - sc.clock)} left of 5:00`],
    keys: "⌥U", peek: `${ctx}k ctx · cache ${mmss(warmUntil - sc.clock)}`, sig: `${ctx} ${rewarmed}`,
  }));

  /* -- 6 touch map -- */
  const files: { kind: "read" | "edit" | "new"; path: string }[] = [];
  let reads = 0;
  const icon = (k: string) => (k === "read" ? fg(BLUE, "◎") : k === "edit" ? fg(YELLOW, "✎") : fg(GREEN, "✚"));
  const count = (k: string) => files.filter((f) => f.kind === k).length;
  const touch = (kind: "read" | "edit" | "new", path: string) => {
    if (!ON("conch-touch-map")) return;
    if (kind === "read") reads++;
    const at = files.findIndex((f) => f.path === path);
    if (at >= 0) files[at] = { kind, path };
    else files.push({ kind, path });
  };
  sc.pane("conch-touch-map", () => files.length ? {
    title: `Touched · ${files.length}`, rows: files.map((f) => `${icon(f.kind)} ${f.path.replace(/^ui\//, "")}`),
    foot: count("edit") + count("new") ? `${fg(th.claude, "⌘⇧Y")} Review ${count("edit") + count("new")} →` : undefined,
    keys: "⌘⇧Y", peek: `${files.at(-1)!.path.replace(/^ui\//, "")}`,
  } : null);
  sc.aboves.set("conch-touch-map", () => files.length
    ? [`  ${fg(BLUE, "R")} ${reads} ${dim("·")} ${fg(YELLOW, "E")} ${count("edit")} ${dim("·")} ${fg(GREEN, "C")} ${count("new")}${count("edit") ? ` ${dim("·")} ${fg(th.claude, "⌘⇧Y")} Review` : ""}`]
    : []);

  /* -- 7 secret shield -- */
  let redacted = 0;
  const shieldLog: string[] = [];
  let shieldBand: Row[] = [];
  sc.pane("conch-secret-shield", () => ({
    title: "Shield log", rows: shieldLog.length ? shieldLog : [dim("nothing caught yet")], tail: true,
    color: redacted ? VIOLET : GRAY, keys: "⌥S", peek: `${redacted} redacted`,
  }));
  sc.acts.set("conch-secret-shield", () => shieldBand);
  sc.entries.set("conch-secret-shield", () => fg(VIOLET, `◈ ${redacted}`));

  /* -- 8 detach -- */
  let agent = false;
  const steps: string[] = [];
  sc.pane("conch-detach", () => agent ? {
    title: "ag-7f3 · following", rows: [`${fg(YELLOW, "●")} working`, dim("Push the dev image"), ...steps], tail: true,
    color: GREEN, keys: "⌥F", peek: steps.at(-1) ?? "working",
  } : null);
  sc.entries.set("conch-detach", () => agent ? fg(GREEN, "⇱ ag-7f3") : "");

  /* -- 9 kit guard -- */
  const decisions: string[] = [];
  let banner = 4;
  let suggest: Row | null = null;
  const BANNER: Row[] = [
    { bg: 235, text: ` ${fg(GREEN, "⛭")} ${bold("SessionStart · kit")}`, right: dim("folds to a line") },
    { bg: 235, text: `   ${dim("machines")}  m5max ${dim("(here)")} · m1pro · nas · mini · dev` },
    { bg: 235, text: `   ${dim("secrets ")}  apple-signing · ghcr · spaces · site · … ${dim("(names only)")}` },
    { bg: 235, text: `   ${dim("repo    ")}  jj · trunk main · @ kxryzmor` },
  ];
  sc.aboves.set("conch-kit-guard", () => [
    ...(banner > 1 ? BANNER.slice(0, banner) : [{ bg: 235 as Color, text: ` ${fg(GREEN, "⛭")} kit ${dim("·")} m5max ${dim("·")} 5 machines ${dim("·")} 15 secrets ${dim("·")} jj ${fg(VIOLET, "@")} kxryzmor ${dim("·")} ${fg(GREEN, "guard on")}` }]),
  ]);
  sc.acts.set("conch-kit-guard", () => (suggest ? [suggest] : []));
  sc.pane("conch-kit-guard", () => ({
    title: "kit guard", rows: decisions.length ? decisions : [dim("no decisions yet")], color: GREEN, keys: "⌥G",
    peek: decisions.length ? plain(decisions.at(-1)!).trim() : "5 rules",
  }));
  sc.entries.set("conch-kit-guard", () => fg(GREEN, "⛭ guard"));

  /* -- the header -- */
  const C = th.claude;
  sc.f.log.push(
    `${fg(C, "✻")} ${bold("Claude Code")} ${dim("v" + L.version)}`,
    `  ${dim(`${L.model} · ~/code/conch`)}`,
    "",
    dim(`※ as this Mac has it (${L.source}): theme ${L.themeName} · ${L.outputStyle} output style · ${L.mode} mode · ${L.statusLine ? "its status line" : "no status line"} · spinner tips ${L.spinnerTips ? "on" : "off"}${L.kitHooks ? " · kit's hooks" : ""}`),
    "",
  );
  sc.ticking = true;
  sc.draw();
  if (ON("conch-kit-guard")) {
    await sc.wait(2200);
    for (const n of [3, 2, 1]) {
      banner = n;
      sc.draw();
      await sc.wait(150);
    }
  }

  /* -- the prompt: @pane, or a plain description -- */
  const usedMention = ON("conch-pane-mentions");
  if (usedMention) {
    await sc.type("fix the failing test in @pane:");
    const names = [["tests", "bun test --watch · 1 fail"], ["shell-1", "this pane"], ["nas", "ssh nas"]];
    let sel = 0;
    mentionRows = [];
    const list = () => (mentionRows = [
      dim("  panes in this Conch workspace · ↑↓ ⇥"),
      ...names.map(([n, d], i) => i === sel ? `${bgc(236)}${fg(BLUE, `  ❯ @pane:${n.padEnd(9)}`)}${bgc(236)} ${fg(BLUE, d)}${R}` : `    @pane:${n.padEnd(9)} ${dim(d)}`),
    ]);
    mention = "preview";
    await sc.focus([1, 0], (i) => { sel = i; list(); }, 450);
    sc.f.input = "fix the failing test in @pane:tests ";
    mention = "attached";
    mentionRows = [`  ${chip("⧉ pane:tests", 24)} ${chip("5 lines", 236, 250)} ${dim("attached on send")}`];
    sc.draw();
    await sc.wait(1200);
  } else await sc.type("fix the failing minimap test");
  await sc.send();
  mentionRows = [];
  if (usedMention) {
    sc.f.log.pop();
    sc.out(`${fg(BLUE, "⧉ pane:tests")} — 5 lines from conch read`, "✗ scrolls to the caret", "  Expected: 0  Received: -18");
  }
  sc.start("Fix the failing minimap test");
  since = sc.clock;
  turn(YELLOW, "●", "working", "7501 working · 9;4;3");
  if (ON("conch-status-bridge")) sc.progress(3);
  if (!usedMention) {
    await sc.spin("Running", 900);
    sc.tool("Bash", "bun test ui/test/minimap.test.js");
    ctx += 3;
    sc.out(fg(GREEN, "11 pass"), fg(RED, "1 fail"), "✗ scrolls to the caret — Expected: 0, Received: -18");
    sc.note("@pane mentions off — Claude re-ran the suite to find the failure (+1 tool call, +3k context) instead of reading the tests pane");
  }
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/minimap.js");
  touch("read", "ui/src/minimap.js");
  ctx += 6;
  sc.out("Read 318 lines");
  sc.say("firstRow goes negative above the first row; clamping it.");

  /* -- the edit: collision guard -- */
  sc.tool("Update", "ui/src/minimap.js");
  if (ON("conch-collision-guard")) {
    sc.out(fg(YELLOW, "PreToolUse:Update · paused by conch-collision"));
    collide = "paused";
    sc.state("blocked", { kind: "question", msg: "minimap.js was edited by 'Tidy minimap scroll' 4m ago" });
    if (ON("conch-status-bridge")) {
      sc.progress(4);
      sc.notify("Collision: ui/src/minimap.js was edited by 'Tidy minimap scroll' 4m ago");
    }
    turn(ORANGE, "◆", "blocked · question", "7501 blocked · 9;4;4 · OSC 9", "conch-collision is asking about minimap.js");
    sc.f.placeholder = "paused by conch-collision — choose above (←/→ ⏎)";
    await sc.focus([2, 0], (i) => (collideSel = i), 450);
    sc.f.placeholder = null;
    collide = "allowed";
    sc.state("working");
    if (ON("conch-status-bridge")) sc.progress(3);
    turn(YELLOW, "●", "working", "7501 working");
    sc.out(fg(GREEN, "allowed — their change is at line 31, this one at 142"));
  } else sc.note("collision guard off — nothing paused this edit; 'Tidy minimap scroll' changed this file 4m ago and isn't told");
  sc.diff("ui/src/minimap.js", [["-", 142, "this.firstRow = Math.floor(y / LINE) - pad;"], ["+", 142, "this.firstRow = Math.max(0, Math.floor(y / LINE) - pad);"]]);
  touch("edit", "ui/src/minimap.js");
  sc.dirty = true;
  ctx += 2;

  /* -- check: the tests pane, or a rerun -- */
  if (usedMention && ON("conch-pane-mentions")) {
    await sc.wait(600);
    tests = [
      `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`, dim("[rerun] ui/src/minimap.js changed"),
      `${fg(GREEN, "✓")} scrolls to the caret`, ` ${fg(GREEN, "12 pass")} 0 fail`,
    ];
    sc.tool("conch_read", 'pane: "tests", tail: 2');
    sc.out(fg(GREEN, "12 pass"), "0 fail");
  } else {
    sc.tool("Bash", "bun test ui/test/minimap.test.js");
    await sc.spin("Running", 900);
    ctx += 2;
    sc.out(fg(GREEN, "12 pass"), "0 fail");
  }

  /* -- the page: process dock -- */
  sc.tool("Bash", "bun run dev &");
  if (ON("conch-process-dock")) {
    sc.out(fg(YELLOW, "PreToolUse:Bash · process-dock took the job"), `→ ${bold("dock start dev -- bun run dev")}`);
    dock = "starting";
    upAt = sc.clock;
    sc.draw();
    sc.tool("dock_wait", 'name: "dev", ready: /ready in/');
    const lines = [dim("$ vite --port 5173"), `  ${fg(GREEN, bold("VITE"))} v6.0.7  ready in ${bold("2318")} ms`, `  ${fg(GREEN, "➜")}  Local: ${fg(80, "http://localhost:5173/")}`];
    for (let i = 0; i < lines.length; i++) {
      dockLog.push(lines[i]);
      if (i === 1) dock = "ready";
      await sc.spin("Waiting on dev", 600);
    }
    sc.out('ready after 2.3s · matched "ready in"');
  } else {
    sc.out("Running in the background (shell 1)");
    sc.tool("Bash", "sleep 5 && curl -sI localhost:5173 | head -1");
    await sc.spin("Running", 1500);
    sc.out("HTTP/1.1 200 OK");
    sc.note("process dock off — the server is this turn's background job: it dies with the session, no log pane, no ready match (Claude slept 5s)");
  }
  sc.tool("Fetch", "http://localhost:5173/");
  await sc.spin("Fetching", 600);
  ctx += 2;
  sc.out("200 OK · <title>Conch</title>");
  sc.say("Fixed (firstRow clamped at 0); 12/12 pass and the page loads.");
  sc.finish("Fixed the minimap test");
  turn(GREEN, "✓", "done", "7501 done · 9;4;0 · OSC 9", "12/12 pass · the tab rang");
  if (ON("conch-status-bridge")) {
    sc.progress(0);
    sc.notify("Claude is done: fixed the minimap test — 12/12 pass");
  } else sc.note("status bridge off — the tab, notch and Sessions guess from the screen; no done ring, no progress");
  await sc.wait(1400);

  /* -- commit: kit guard -- */
  await sc.type("commit it and push the dev image");
  await sc.send();
  sc.start("Commit and push the dev image");
  since = sc.clock;
  turn(YELLOW, "●", "working", "7501 working · 9;4;3");
  await sc.spin("Thinking", 900);
  sc.tool("Bash", 'git commit -am "fix(minimap): clamp firstRow at 0"');
  if (ON("conch-kit-guard")) {
    decisions.push(` ${fg(RED, "✗")} git commit → jj`);
    sc.deny("Denied by kit guard (in-process): git writes bypass jj in a jj repo", `Use: ${bold('jj commit -m "fix(minimap): clamp firstRow at 0"')}`);
    suggest = { text: `  ${fg(YELLOW, "↳ in a jj repo:")} ${bold('jj commit -m "fix(minimap): clamp firstRow at 0"')}  ${btn("⇥ use", true, YELLOW)} ${btn("esc")}` };
    sc.draw();
    await sc.wait(1400);
  } else if (L.kitHooks) {
    sc.deny("PreToolUse:Bash hook error: [kit hook guard]: git writes bypass jj in a jj repo — use jj commit");
    sc.note("kit guard off — settings.json's own kit hook still denied it (a kit process per tool call); no banner, rules pane or suggestion row");
  } else {
    sc.out("[main 7d2f61b] fix(minimap): clamp firstRow at 0", " 1 file changed, 1 insertion(+), 1 deletion(-)");
    sc.note("kit guard off — git wrote behind jj's back in a jj repo");
  }
  if (ON("conch-kit-guard") || L.kitHooks) {
    sc.tool("Bash", 'jj commit -m "fix(minimap): clamp firstRow at 0"');
    await sc.spin("Running", 600);
    if (ON("conch-kit-guard")) decisions.push(` ${fg(GREEN, "✓")} jj commit`);
    suggest = null;
    sc.out("Parent commit (@-): kxryzmor 7d2f61b0 fix(minimap): clamp firstRow at 0");
  }
  sc.dirty = false;

  /* -- push: secret shield -- */
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 700);
  sc.out("Login Succeeded");
  sc.tool("Bash", "cat ~/.docker/config.json");
  if (ON("conch-secret-shield")) {
    redacted++;
    shieldLog.push(`${dim(mmss(sc.clock))} ${fg(VIOLET, "◈")} redacted ghcr`, `     ${dim("docker config.json")}`);
    sc.out("{", `  "auths": { "ghcr.io": { "auth": "${fg(VIOLET, "••••redacted")}" } }`, "}", fg(VIOLET, "secret-shield redacted 1 value (ghcr) before Claude saw it"));
    shieldBand = [{ bg: 52, text: ` ${fg(VIOLET, bold("◈ secret-shield"))} ${fg(224, "redacted the ghcr credential in cat ~/.docker/config.json")}` }];
    sc.draw();
    await sc.wait(1600);
    shieldBand = [];
  } else {
    // A made-up value: base64 of "hutson:ghp_demo_not_a_real_token_000".
    sc.out("{", '  "auths": { "ghcr.io": { "auth": "aHV0c29uOmdocF9kZW1vX25vdF9hX3JlYWxfdG9rZW5fMDAw" } }', "}");
    sc.note("secret shield off — the ghcr credential (a fake one here) is now in the transcript and Claude's context");
  }
  ctx += 1;

  /* -- the rest of it in a detached agent -- */
  await sc.wait(400);
  await sc.type("/detach", 80);
  if (ON("conch-detach")) {
    sc.f.below = [fg(BLUE, `  ❯ /detach   Move this session to a Conch agent; it keeps working when you quit`)];
    sc.draw();
    await sc.wait(900);
    sc.f.below = [];
    await sc.send();
    sc.f.log.pop();
    await sc.spin("Detaching", 800);
    sc.io.detach({ id: "ag-7f3", live: true, midTurn: true, turns: 4, mtime: Math.floor(Date.now() / 1000), meta: { cwd: "~/code/conch", label: "Push the dev image", runtime: "claude" } });
    sc.out(`moved to Conch agent ${bold("ag-7f3")} · it's in the sidebar's Sessions`);
    agent = true;
    sc.title("✳ detached → ag-7f3");
    sc.state("done", { msg: "Detached to Conch agent ag-7f3" });
    turn(GREEN, "⇱", "detached", "7501 done", "ag-7f3 carries on in Conch");
    await sc.toast([`${fg(GREEN, "⇱")} Moved to Conch agent ${bold("ag-7f3")}`, dim("it keeps working after you quit")], GREEN, 1400);
    for (const s of ["docker push ghcr.io/hutsonlabs/conch:dev", "  digest sha256:4f1c9a…", fg(GREEN, "✓ pushed")]) {
      await sc.wait(700);
      steps.push(s);
      sc.draw();
    }
  } else {
    await sc.send();
    sc.f.log.pop();
    sc.out(fg(RED, "Unknown slash command: detach"));
    sc.note("detach off — quitting now stops the push; it runs here or not at all");
    sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
    await sc.spin("Pushing", 1500);
    sc.out("dev: digest: sha256:4f1c9a…e902");
    sc.say("Committed and pushed conch:dev.");
    sc.finish("Pushed conch:dev");
    turn(GREEN, "✓", "done", "7501 done · OSC 9", "pushed conch:dev");
  }

  /* -- idle: the cache keeper's countdown -- */
  if (ON("conch-cache-keeper")) {
    sc.log(dim("  (idle — fast-forward ×40)"), "");
    sc.warp = 40;
    while (warmUntil - sc.clock > 14 && ON("conch-cache-keeper")) await sc.wait(250);
    sc.warp = 1;
    if (ON("conch-cache-keeper")) {
      sc.notify("Cache keeper re-warmed the prompt cache (5:00)");
      warmUntil = sc.clock + 300;
      rewarmed = true;
      sc.draw();
    }
  } else sc.note(`cache keeper off — no meter; idle 5 minutes and the next prompt re-reads all ${ctx}k of context uncached`);
}

/// `claude mods live` (or `claude mod live`).
export const isLiveCommand = (line: string) => /^claude mods? live$/.test(line.trim().replace(/\s+/g, " "));

/// Plays the live session until q; 1–9 call `toggle` (and the screen
/// follows), r replays it from the start.
export function playLive(io: ModIO, look: Look, on: (n: number) => boolean, toggle: (n: number) => void): Player {
  const ctl: Ctl = { stop: false, skip: false, records: [] };
  let scene: LiveScene | null = null;
  let ended: (() => void) | null = null;
  let replay = false;
  const isOn = (id: string) => on(MODS.findIndex((m) => m.id === id) + 1);

  const key = (ch: string) => {
    if (/^[1-9]$/.test(ch) && Number(ch) <= MODS.length) {
      toggle(Number(ch));
      if (scene) {
        const m = MODS[Number(ch) - 1];
        scene.legendNote = `${m.name} ${on(Number(ch)) ? fg(GREEN, "on") : dim("off")}`;
        scene.draw();
      }
      return;
    }
    if (ch === "r") {
      replay = true;
      ctl.skip = true;
    } else if (ch === "\x03" || ch === "q" || ch === "\x1b") ctl.stop = true;
    else return;
    ended?.();
  };

  const run = async () => {
    io.write(`${ESC}?1049h${ESC}H${ESC}2J`);
    try {
      for (;;) {
        replay = false;
        ctl.skip = false;
        io.write(`${ESC}H${ESC}2J` + osc("9;4;0"));
        scene = new LiveScene(io, ctl, look, isOn);
        try {
          await liveScene(scene);
        } catch (e) {
          if (e !== SKIP) throw e;
          continue;
        }
        scene.ticking = false;
        scene.legendNote = dim("done · 1–9 on/off · r replay · q quit");
        scene.draw();
        await new Promise<void>((res) => (ended = res));
        ended = null;
        if (ctl.stop) break;
        if (!replay) break;
      }
    } catch (e) {
      if (e !== STOP) throw e;
    } finally {
      io.status(ctl.records.filter((r) => r.state === "done" || r.state === "error"));
      io.live(null, null);
      io.write(osc("9;4;0") + osc("0;") + `${ESC}?1049l${ESC}?25h`);
    }
  };
  return { key, redraw: () => scene?.draw(), done: run() };
}
