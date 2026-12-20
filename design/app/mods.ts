// Claude Code mods in the clickable app's demo shell (app/demo.ts): the nine
// plugins of TypeScript hooks for Claude Code that ship with Conch, each
// played as a scene. `claude mods` lists them (an off one dimmed: Settings ›
// Claude mods turns them on and off, the demo backend's claude_mods_list /
// claude_mods_set), `claude mod <n>` plays one and `claude mod all` plays
// the ones that are on back to back.
//
// A scene is a made-up Claude Code session drawn the way the TUI draws it
// (⏺ tool rows, ⎿ results, the prompt box) on the alternate screen, and all
// of the mod's UI is what Claude Code 2.1.353's mod API can draw in that
// TUI, in the one terminal:
//   - the conversation on the left;
//   - the mod's pane ($.ui.open), in the engine's chrome, not the mod's: a
//     single rule on its left and a top row with ✕ that lists the open
//     panes as tabs ("│ Usage   Touched   Process dock   ✕"; a lone pane's
//     row has no title), no foot row, no key hint. Where it goes is the
//     engine's call, by the terminal's width (seat()): docked to the right
//     of the transcript from 110 columns (DOCK_ASKED) for a pane the person
//     opened (a command, a prompt, a press), from 144 (DOCK_UNASKED) for one
//     the mod opened unasked (110 once the person has opened it). Below
//     that, a pane the person opened is a box above the prompt; one opened
//     unasked isn't placed at all, and the mod's band carries the news.
//     Unasked, on the mod's own events: status bridge's Turn pane when a
//     turn starts, process dock's when it takes a job, touch map's at the
//     first touched file, @pane mentions' preview when a prompt with an
//     @pane is sent, detach's follow pane after /detach, kit guard's on a
//     deny, collision guard's on a pause (and under 144 columns, where it
//     can't be placed, collision guard asks with Claude Code's own question
//     dialog instead). Cache keeper's and secret shield's open only on their
//     commands (/cache-keeper, /secret-shield);
//   - the mod's band above the prompt (a `ui.render` hook on `AbovePrompt`:
//     rows, a Box backgroundColor tinting one, Buttons drawn "[ Label ]"):
//     a status band, an attached chip, a process chip row with buttons, a
//     warning row with buttons, a meter row, a slim summary, a red row and a
//     toast, a toast with buttons, a banner that folds and a deny row;
//     @pane's autocomplete is Claude Code's own suggestion list under the
//     prompt, which the mod adds rows to;
//   - one-line notices in the transcript ($.ui.log), and the mod's status
//     line entry ($.ui.status) under the prompt;
//   - no ⌘ keys anywhere: a terminal never receives them.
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
  ["conch-cache-keeper", "context, the account's own limit windows and the prompt cache's countdown, above the prompt"],
  ["conch-touch-map", "every file read, edited or created this session (Bash redirects too), in a pane and /touched"],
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

/// A pane the person opened docks beside the transcript from this width
/// (Claude Code's fullscreen layout); under it, it's a box above the prompt.
export const DOCK_ASKED = 110;
/// A pane the mod opened unasked is placed (docked) only from this width, or
/// from DOCK_ASKED once the person has opened it; under it, it isn't placed.
export const DOCK_UNASKED = 144;

/// Where Claude Code seats a pane at `cols` columns: "dock" beside the
/// transcript, "inline" (a box above the prompt), or null (not placed).
export type Seat = "dock" | "inline" | null;
export function seat(asked: boolean, cols: number): Seat {
  if (cols >= DOCK_UNASKED || (asked && cols >= DOCK_ASKED)) return "dock";
  return asked ? "inline" : null;
}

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

/// The mod's pane ($.ui.open): its title (the engine's tab), the rows the
/// mod draws (the latest when `tail`), and `asked`: the person opened it (a
/// command, a prompt, a press) rather than the mod on its own, which is what
/// decides where Claude Code seats it (seat()).
type PaneView = { title: string; rows: string[]; tail?: boolean; asked?: boolean };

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

/// The engine's top row of the pane frame: the open panes as tabs (the one
/// shown bold) when there's more than one, nothing when it's alone, and ✕.
function tabRow(panes: PaneView[], active: number, w: number): string {
  const room = Math.max(0, w - 2);
  return fit(panes.length > 1 ? tabsText(panes, active, room) : "", room) + " " + dim("✕");
}

/// The tabs in `w` columns, the shown one bold; when they don't all fit,
/// the ones furthest from it go first, counted at the edge ("+2 ‹").
function tabsText(panes: PaneView[], active: number, w: number): string {
  let lo = active, hi = active;
  const width = (a: number, b: number) =>
    panes.slice(a, b + 1).reduce((n, p) => n + [...p.title].length + 3, -3) + (a > 0 ? 5 : 0) + (b < panes.length - 1 ? 5 : 0);
  for (let grew = true; grew; ) {
    grew = false;
    if (lo > 0 && width(lo - 1, hi) <= w) (lo--, (grew = true));
    if (hi < panes.length - 1 && width(lo, hi + 1) <= w) (hi++, (grew = true));
  }
  const shown = panes.slice(lo, hi + 1).map((p, i) => (lo + i === active ? bold(p.title) : dim(p.title))).join("   ");
  return (lo > 0 ? dim(`+${lo} ‹ `) : "") + shown + (hi < panes.length - 1 ? dim(` › +${panes.length - 1 - hi}`) : "");
}

/// The rows a pane's body shows in `h` rows: the first ones, or the latest
/// when it's a log (`tail`).
function bodyRows(p: PaneView, h: number): string[] {
  const rows = p.tail && p.rows.length > h ? p.rows.slice(-h) : p.rows.slice(0, h);
  while (rows.length < h) rows.push("");
  return rows;
}

/// Docked beside the transcript (`w` columns with the rule, `h` rows): the
/// engine's left rule, its top row, and the shown pane's body.
function dockColumn(panes: PaneView[], active: number, w: number, h: number): string[] {
  const rule = fg(GRAY, "│");
  const p = panes[active];
  return [tabRow(panes, active, w - 2), ...bodyRows(p, Math.max(0, h - 1))].slice(0, h).map((r) => rule + " " + fit(r, w - 2));
}

/// Inline above the prompt (a pane the person opened, too narrow to dock):
/// the engine's rounded border with ✕ in its top edge, the tab row while
/// there's more than one, the body as tall as it is (up to `maxH` rows).
function inlineBox(panes: PaneView[], active: number, cols: number, maxH: number): string[] {
  const p = panes[active];
  const tabs = panes.length > 1;
  const room = Math.max(1, maxH - 2 - (tabs ? 1 : 0));
  const body = bodyRows(p, Math.min(room, Math.max(1, p.rows.length)));
  const side = (s: string) => fg(GRAY, "│") + " " + fit(s, cols - 4) + " " + fg(GRAY, "│");
  return [
    fg(GRAY, "╭" + "─".repeat(cols - 6)) + dim(" ✕ ") + fg(GRAY, "─╮"),
    ...(tabs ? [side(tabsText(panes, active, cols - 4))] : []),
    ...body.map(side),
    fg(GRAY, "╰" + "─".repeat(cols - 2) + "╯"),
  ];
}

/// The dock's width at `cols` columns.
const dockWidth = (cols: number) => Math.max(34, Math.min(56, Math.floor(cols * 0.34)));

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
  const where = f.pane ? seat(!!f.pane.asked, cols) : null;
  const beside = where === "dock";
  const paneW = beside ? dockWidth(cols) : 0;
  const W = beside ? cols - paneW - 1 : cols;

  // The bottom, full width: spinner, a toast, the pane when it's inline, the
  // mod's AbovePrompt band, the prompt, the status line.
  const bottom: string[] = [];
  if (f.spin) bottom.push(fit(f.spin, cols));
  bottom.push(fit("", cols));
  if (f.toast) bottom.push(...toastRows(f.toast, cols));
  if (where === "inline") bottom.push(...inlineBox([f.pane!], 0, cols, Math.floor(rows * 0.4)));
  bottom.push(...f.above.map((r) => rowText(r, cols)));
  const promptAt = bottom.length + 1;
  const border = f.box ? f.box.border : f.accent === ORANGE ? GRAY : f.accent;
  const inner = f.box ? f.box.lines : [`${fg(WHITE, ">")} ${f.input || (f.placeholder ? dim(f.placeholder) : "")}`];
  bottom.push(...promptRows(inner, border, !!f.box, cols));
  if (f.below.length) bottom.push(...f.below.map((l) => fit(l, cols)));
  else bottom.push(rowText({ text: dim("  ? for shortcuts"), right: f.statusR }, cols));
  if (f.hint) bottom.push(fit(f.hint, cols));

  const room = Math.max(0, rows - bottom.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const side = beside && room >= 2 ? dockColumn([f.pane!], 0, paneW, room) : null;
  const upper = top.map((l, r) => (side ? fit(l, W) + " " + side[r] : fit(l, cols)));

  const all = [...upper, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box || f.hint ? -1 : upper.length + promptAt - cut;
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
  /// A mod's $.ui.log: one dim line in the transcript, like a system notice.
  notice(text: string) {
    this.log(dim(text), "");
  }
  tool(name: string, arg: string) {
    this.doing = `${name}: ${arg}`;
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
// Pane "Turn": the turn's timeline as Conch heard it, opened unasked when a
// turn starts (docked from 144 columns; under that only the band shows it).
// Above the prompt: the one-line status band, "● working · Edit: README.md ·
// 0:14" → "✓ done · <the reply's first line>"; its status line entry under
// the prompt.
SCENES.push(async (sc) => {
  const tl: string[] = [];
  const mark = (glyph: string, label: string, sent: string) => {
    tl.push(`${dim(mmss(sc.clock))} ${glyph} ${label}`, `     ${dim("⇢ " + sent)}`);
  };
  let st = { col: GRAY, glyph: "○", name: "idle", detail: "" };
  const set = (col: number, glyph: string, name: string, detail = "") => (st = { col, glyph, name, detail });
  let since = 0;
  let open = false;
  sc.paneFn = () => (open ? { title: "Turn", rows: [dim("as Conch hears it: tab, notch, Sessions"), "", ...tl], tail: true } : null);
  sc.aboveFn = () => {
    if (st.name === "idle") return [];
    const detail = st.name === "working" ? sc.doing : st.detail;
    const clock = st.name === "done" ? "" : dim(" · " + mmss(sc.clock - since));
    return [` ${fg(st.col, st.glyph)} ${st.name}${detail ? ` ${dim("·")} ${detail}` : ""}${clock}`];
  };
  const entry = (s: string) => (sc.f.statusR = s);
  sc.welcome(1);
  await sc.type("fix the flaky minimap test");
  await sc.send();
  sc.start("Fix the flaky minimap test");
  since = sc.clock;
  sc.progress(3);
  set(YELLOW, "●", "working");
  mark(fg(YELLOW, "●"), "working", "7501 working · 9;4;3");
  open = true;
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
  set(ORANGE, "◆", "blocked · permission", "Bash: bun test ui/test/minimap.test.js");
  mark(fg(ORANGE, "◆"), "blocked · permission", "7501 blocked · 9;4;4 · OSC 9");
  entry(fg(ORANGE, "◆ blocked · permission"));
  await sc.choose(
    [bold("Bash command"), "", "  bun test ui/test/minimap.test.js", dim("  Run the minimap suite"), "", "Do you want to proceed?"],
    ["Yes", "Yes, and don't ask again for bun test commands", `No, and tell Claude what to do differently ${dim("(esc)")}`],
    [0],
  );
  sc.state("working");
  set(YELLOW, "●", "working");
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
  set(GREEN, "✓", "done", "Fixed: the test now awaits the first frame. 12/12 pass.");
  mark(fg(GREEN, "✓"), "done · 12/12 pass", "7501 done · 9;4;0 · OSC 9");
  entry(fg(GREEN, "✓ done"));
  sc.draw();
});

// 2. @pane mentions: a prompt.submit hook expands @pane:<name> with `conch
// read`, and a prompt.autocomplete hook adds the workspace's panes to Claude
// Code's own suggestion list under the prompt, each by a unique name (its
// title and a disambiguator: bun·conch, claude·conch, zsh·2). Picked, it's a
// chip above the prompt until the prompt is sent; sent, the mod opens its
// preview pane unasked, the mentioned Conch pane's screen kept live. It
// never opens a Conch pane.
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
  let tests = FAIL;
  // The workspace's other panes (this one isn't offered), by unique name.
  const panes: [name: string, desc: string][] = [
    ["bun·conch", "bun test --watch · ~/code/conch"],
    ["claude·conch", "claude · ~/code/conch"],
    ["zsh·2", "ssh nas · ~/stacks"],
  ];
  let open = false;
  sc.paneFn = () => (open ? { title: "pane:bun·conch", rows: tests } : null);
  sc.welcome(2);
  await sc.type("fix this @pane:");
  // Claude Code's suggestion list under the prompt, the mod's rows in it.
  let sel = 0;
  const list = () =>
    (sc.f.below = panes.map(([n, d], i) =>
      i === sel ? fg(BLUE, `  ❯ ${("@pane:" + n).padEnd(20)}`) + fg(BLUE, d) : `    ${("@pane:" + n).padEnd(20)}` + dim(d),
    ));
  await sc.focus([2, 0], (i) => {
    sel = i;
    list();
  }, 600);
  sc.f.below = [];
  sc.f.input = "fix this @pane:bun·conch ";
  sc.aboveFn = () => [` ${chip("⧉ pane:bun·conch", 24)} ${dim("10 lines · attached on send")}`];
  sc.draw();
  await sc.wait(1600);
  await sc.send();
  sc.aboveFn = null;
  sc.f.above = [];
  sc.f.log.pop();
  sc.out(`${fg(BLUE, "⧉ pane:bun·conch")} — 10 lines from conch read`, "✗ scrolls to the caret", "  Expected: 0  Received: -18", "  at ui/test/minimap.test.js:88:29");
  // Sent: the preview opens by itself (unasked).
  open = true;
  sc.aboveFn = () => [` ${chip("⧉ pane:bun·conch", 24)} ${dim("previewing · " + plain(tests.find((l) => /pass/.test(plain(l))) ?? "").trim())}`];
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
  sc.tool("conch_read", 'pane: "bun·conch", tail: 3');
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Watching for changes…");
  sc.say("Fixed: firstRow is clamped at 0, and the bun·conch pane is green (12 pass).");
  sc.finish("Fixed — the bun·conch pane is green");
  sc.draw();
});

// 3. Process dock: a PreToolUse hook takes a backgrounded Bash command (a job
// that would die with the turn) and runs it as a process the mod manages; the
// mod's pane, opened unasked when it takes the job, shows its log; a matcher
// spots "ready", and dock_wait lets Claude wait on it. Above the prompt: the
// process as a chip row, "● http.server :8765 ready [ Restart ] [ Stop ] pid
// 4242 · up 0:12".
SCENES.push(async (sc) => {
  const log: string[] = [];
  let state: "none" | "starting" | "ready" = "none";
  let focus = -1;
  let upAt = 0;
  sc.paneFn = () =>
    state === "none"
      ? null
      : {
          title: "Process dock",
          rows: [
            `${state === "ready" ? fg(GREEN, "●") : fg(YELLOW, "◌")} http.server ${dim(`${state} · pid 4242 · up ${mmss(sc.clock - upAt)}`)}`,
            dim("python3 -m http.server 8765 · ~/code/conch/design"),
            "",
            ...log,
          ],
        };
  sc.aboveFn = () =>
    state === "none"
      ? []
      : [
          ` ${state === "ready" ? fg(GREEN, "● http.server :8765 ready") : fg(YELLOW, "◌ http.server starting")} ${btn("Restart", focus === 0)} ${btn("Stop", focus === 1, RED)} ${dim("pid 4242 · up " + mmss(sc.clock - upAt))}`,
        ];
  sc.welcome(3);
  await sc.type("serve the design site and check the index loads");
  await sc.send();
  sc.start("Serve the design site");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", "cd design && python3 -m http.server 8765 &");
  sc.notice("process-dock: took the background job as http.server (dock start)");
  state = "starting";
  upAt = sc.clock;
  sc.f.statusR = fg(YELLOW, "◌ http.server");
  sc.draw();
  sc.tool("dock_wait", 'name: "http.server", ready: /Serving HTTP/, timeout: "30s"');
  const lines = [
    dim("$ python3 -m http.server 8765"),
    "Serving HTTP on :: port 8765 (http://[::]:8765/) ...",
  ];
  const steps = [600, 900];
  for (let i = 0; i < lines.length; i++) {
    log.push(lines[i]);
    if (i === 1) {
      state = "ready";
      sc.f.statusR = fg(GREEN, "● http.server :8765");
    }
    await sc.spin("Waiting on http.server", steps[i]);
  }
  sc.out('ready after 1.5s · matched "Serving HTTP"', "http://localhost:8765/");
  sc.tool("Fetch", "http://localhost:8765/");
  await sc.spin("Fetching", 700);
  log.push(`::1 - - [20/Dec/2026 13:42:07] "GET / HTTP/1.1" 200 -`);
  sc.out("200 OK · 9.8 KB · <title>Conch — design</title>");
  sc.say("The design site is served on :8765 from the process dock, and the index loads. It keeps running after this turn.");
  sc.finish("Design site up on :8765");
  focus = 0;
  sc.draw();
  await sc.wait(900);
  focus = -1;
  sc.draw();
});

// 4. Collision guard: a tool.call hook on Edit/Write asks Conch's journal
// which session last changed the file, and holds the edit for the person.
// From 144 columns it opens its pane unasked (their change, and Allow the
// edit / Deny) with a warning row and buttons above the prompt. Under 144
// the pane can't be placed, so it asks with Claude Code's own question
// dialog instead: Allow / Deny / Show diff (which logs their change and asks
// again). Decided, a "Denied — …" row.
SCENES.push(async (sc) => {
  const DIFF = [
    fg(YELLOW, "ui/src/terminals.js"),
    dim(`changed 6m ago by "Fix ssh reconnect backoff" · Edit`),
    "",
    fg(RED, "- const FIRST_RETRY_MS = 2000;"),
    fg(GREEN, "+ const FIRST_RETRY_MS = 250;"),
    fg(GREEN, "+ const MAX_RETRY_MS = 30_000;"),
  ];
  let open = false;
  let paused = false;
  let sel = -1;
  sc.paneFn = () =>
    open
      ? {
          title: "Collision · terminals.js",
          rows: [...DIFF, ...(paused ? ["", `${btn("Allow the edit", sel === 0, YELLOW)} ${btn("Deny", sel === 1, YELLOW)}`] : [])],
        }
      : null;
  sc.welcome(4);
  await sc.type("make the reconnect retry faster after the Mac wakes");
  await sc.send();
  sc.start("Faster reconnect after wake");
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/terminals.js");
  sc.out("Read 4012 lines");
  sc.say("I'll shorten the first retry in the link's backoff.");
  sc.tool("Update", "ui/src/terminals.js");
  sc.state("blocked", { kind: "question", msg: "terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago" });
  sc.notify("Collision: ui/src/terminals.js was edited by 'Fix ssh reconnect backoff' 6m ago");
  sc.title(`✳ ${sc.task}`);
  paused = true;
  const wide = sc.io.cols() >= DOCK_UNASKED;
  sc.aboveFn = () =>
    paused
      ? [` ${fg(YELLOW, `⚠ terminals.js changed 6m ago by "Fix ssh reconnect backoff"`)} ${btn("Allow")} ${btn("Deny")} ${btn("Show diff")}`]
      : [];
  if (wide) {
    // The pane can be placed: it opens with the focus, and the person denies.
    open = true;
    await sc.focus([1], (i) => (sel = i), 450);
  } else {
    // It can't: Claude Code's own question, the same three answers.
    const head = [bold("Collision"), "", "terminals.js was changed by another session 6m ago. Edit it anyway?"];
    await sc.choose(head, ["Allow", "Deny", "Show diff"], [2], YELLOW);
    sc.notice(`Fix ssh reconnect backoff changed ui/src/terminals.js 6m ago: FIRST_RETRY_MS 2000 → 250`);
    await sc.choose(head, ["Allow", "Deny", "Show diff"], [1], YELLOW);
  }
  paused = false;
  sc.aboveFn = () => [{ bg: 52, text: ` ${fg(RED, "✗")} ${fg(224, "Denied — left ui/src/terminals.js to 'Fix ssh reconnect backoff'")}`, short: ` ${fg(RED, "✗")} ${fg(224, "Denied — left terminals.js to the other session")}` }];
  sc.state("working");
  sc.deny("conch-collision-guard: the person declined this edit. ui/src/terminals.js was changed 6m ago by another session");
  await sc.spin("Thinking", 1100);
  sc.say("Another agent is mid-change in terminals.js and already shortened the first retry. I'll send it the wake case instead of editing over it.");
  sc.tool("conch_send", `agent: "Fix ssh reconnect backoff", text: "also retry at once on wake (NSWorkspace didWake)"`);
  sc.out("queued for its next turn");
  sc.finish("Left terminals.js to the other agent");
  sc.draw();
});

// 5. Cache keeper: a session.measure hook keeps the engine's own readings
// (the context's fill, the account's limit windows as it reports them, the
// prompt cache's TTL and expiry) and draws them as one row above the prompt:
// "ctx ▰▰▰▰▱▱ 71% · wk 50% · cache 59m (1h)". This account has a weekly
// window and no 5h one, and a 1h cache, whose countdown goes by minutes and
// by seconds under ten. Five minutes before it goes cold, a toast; nothing
// re-warms it. /cache-keeper opens the Usage pane (asked: docked from 110
// columns, a box above the prompt under that).
SCENES.push(async (sc) => {
  let ctx = 142;
  const TTL = 3600;
  let coldAt = TTL;
  let open = false;
  const pct = () => Math.round((ctx / 200) * 100);
  const bar = (p: number, w: number) => "▰".repeat(Math.round((p / 100) * w)) + "▱".repeat(w - Math.round((p / 100) * w));
  const countdown = (s: number) => (s >= 600 ? `${Math.round(s / 60)}m` : mmss(Math.ceil(s)));
  const request = () => (coldAt = sc.clock + TTL);
  sc.aboveFn = () => {
    const left = coldAt - sc.clock;
    const cache = left > 0 ? fg(left <= 300 ? YELLOW : GREEN, `cache ${countdown(left)} (1h)`) : fg(RED, "cache cold");
    return [` ${dim(`ctx ${bar(pct(), 6)} ${pct()}% · wk 50% ·`)} ${cache}`];
  };
  sc.paneFn = () => {
    if (!open) return null;
    const left = coldAt - sc.clock;
    return {
      title: "Usage",
      asked: true,
      rows: [
        bold("Context"),
        `${bar(pct(), 20)} ${pct()}% · ${ctx}k of 200k`,
        bold("Limits"),
        `wk    ${bar(50, 20)} 50%${dim(" · resets 2026-12-24 09:00")}`,
        bold("Prompt cache"),
        left > 0 ? `warm · cold in ${countdown(left)} · TTL 1h` : "cold · TTL 1h",
        dim(`re-caching costs ~${ctx}k tokens once cold`),
        dim("cost so far ~$1.84 (a client-side estimate, not the bill)"),
      ],
    };
  };
  sc.ticking = true;
  sc.welcome(5);
  await sc.type("add a test for the cache countdown");
  await sc.send();
  request();
  sc.start("Test the cache countdown");
  await sc.spin("Reading", 1200);
  sc.tool("Read", "ui/src/usage.js");
  ctx += 4;
  request();
  sc.out("Read 188 lines");
  sc.tool("Read", "ui/test/usage.test.js");
  ctx += 3;
  request();
  sc.out("Read 240 lines");
  await sc.spin("Writing", 1400);
  sc.tool("Write", "ui/test/cacheCountdown.test.js");
  ctx += 2;
  request();
  sc.out("Wrote 48 lines to ui/test/cacheCountdown.test.js");
  sc.tool("Bash", "bun test ui/test/cacheCountdown.test.js");
  await sc.spin("Running", 1000);
  ctx += 1;
  request();
  sc.out(fg(GREEN, "6 pass"), "0 fail");
  sc.say("Added ui/test/cacheCountdown.test.js: 6 cases, all green.");
  sc.finish("Added the cache countdown test");
  await sc.wait(800);
  // The person asks for the pane.
  await sc.type("/cache-keeper", 70);
  await sc.send();
  sc.f.log.pop();
  open = true;
  sc.out("Usage pane opened.");
  sc.log(dim("  (idle: the row keeps counting down — fast-forward)"), "");
  sc.warp = 240;
  while (coldAt - sc.clock > 600) await sc.wait(250);
  sc.warp = 40;
  while (coldAt - sc.clock > 300) await sc.wait(250);
  sc.warp = 1;
  await sc.toast([`Prompt cache goes cold in ${countdown(coldAt - sc.clock)} · ~${ctx}k tokens to re-cache after`], YELLOW, 2600);
  sc.ticking = false;
  sc.draw();
});

// 6. Touch map: a tool hook on Read/Edit/Write, and on Bash commands that
// redirect into a file (`> file`, `>> file`, `tee`), keeps the list of files
// touched; its pane opens unasked at the first one (docked from 144
// columns), and /touched opens it on demand. Above the prompt: a slim one
// line, "R 3 · E 2 · C 1 · /touched".
SCENES.push(async (sc) => {
  const files: { kinds: Set<"read" | "edit" | "new">; path: string; at: number }[] = [];
  let asked = false;
  const count = (k: "read" | "edit" | "new") => files.filter((f) => f.kinds.has(k)).length;
  const touch = (kind: "read" | "edit" | "new", path: string) => {
    const f = files.find((f) => f.path === path);
    if (f) (f.kinds.add(kind), (f.at = sc.clock));
    else files.push({ kinds: new Set([kind]), path, at: sc.clock });
    sc.draw();
  };
  const marks = (k: Set<string>) =>
    (k.has("new") ? fg(GREEN, "C") : dim("·")) + (k.has("edit") ? fg(YELLOW, "E") : dim("·")) + (k.has("read") ? fg(BLUE, "R") : dim("·"));
  sc.paneFn = () =>
    files.length
      ? {
          title: "Touched",
          asked,
          rows: [
            dim(`${files.length} files · R ${count("read")} · E ${count("edit")} · C ${count("new")}`),
            ...[...files].sort((a, b) => b.at - a.at).map((f) => `${marks(f.kinds)} ${f.path}`),
          ],
        }
      : null;
  sc.aboveFn = () => (files.length ? [` ${dim(`R ${count("read")} · E ${count("edit")} · C ${count("new")} · /touched`)}`] : []);
  sc.welcome(6);
  await sc.type("rename minimap's firstRow to topRow everywhere");
  await sc.send();
  sc.start("Rename firstRow to topRow");
  await sc.spin("Searching", 1100);
  sc.tool("Search", 'pattern: "firstRow", path: "ui"');
  sc.out("Found 2 files");
  sc.tool("Read", "ui/src/minimap.js");
  touch("read", "ui/src/minimap.js");
  sc.out("Read 318 lines");
  sc.tool("Read", "ui/test/minimap.test.js");
  touch("read", "ui/test/minimap.test.js");
  sc.out("Read 212 lines");
  sc.tool("Read", "ui/src/minimapCanvas.js");
  touch("read", "ui/src/minimapCanvas.js");
  sc.out("Read 96 lines");
  await sc.spin("Editing", 1200);
  sc.tool("Update", "ui/src/minimap.js");
  touch("edit", "ui/src/minimap.js");
  sc.out("Updated ui/src/minimap.js with 6 additions and 6 removals");
  sc.tool("Update", "ui/test/minimap.test.js");
  touch("edit", "ui/test/minimap.test.js");
  sc.out("Updated ui/test/minimap.test.js with 2 additions and 2 removals");
  await sc.spin("Writing", 900);
  // A file made by a shell redirect counts as created too.
  sc.tool("Bash", "cat > ui/test/minimapRows.test.js <<'EOF' … EOF");
  touch("new", "ui/test/minimapRows.test.js");
  sc.out("(no output)");
  sc.tool("Bash", "bun test ui/test/minimap");
  await sc.spin("Running", 900);
  sc.out(fg(GREEN, "14 pass"), "0 fail");
  sc.say("Renamed in 2 files and added a test. /touched lists the 3 changes.");
  sc.finish("Renamed firstRow → topRow");
  await sc.wait(800);
  // The person opens it: placed at any width now (a box above the prompt
  // under 110 columns).
  await sc.type("/touched", 70);
  await sc.send();
  sc.f.log.pop();
  asked = true;
  sc.out("Touched: 4 files · R 3 · E 2 · C 1");
});

// 7. Secret shield: a tool hook denies a command that would print a secret's
// value, and masks one that turns up in a tool's output before the model
// sees it. Above the prompt: a red-tinted row while a deny stands; a toast
// for a mask. /secret-shield opens its log pane (asked; it never opens
// unasked).
SCENES.push(async (sc) => {
  let blocked = 0, redacted = 0;
  const events: string[] = [];
  let open = false;
  const ev = (deny: boolean, text: string) => events.push(deny ? fg(RED, `✗ 0m Bash ${text}`) : fg(YELLOW, `▒ 0m Bash ${text}`));
  sc.paneFn = () =>
    open
      ? {
          title: "Shield log",
          asked: true,
          rows: [dim("Commands that would print a secret are denied; credentials in tool output are masked."), ...[...events].reverse()],
        }
      : null;
  sc.welcome(7);
  await sc.type("push the dev image to ghcr");
  await sc.send();
  sc.start("Push the dev image");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", "TOKEN=$(kit secret get ghcr) && echo $TOKEN");
  blocked++;
  ev(true, "echo $TOKEN would print ghcr");
  sc.deny(
    "Denied by secret-shield: this prints the ghcr secret into the transcript (echo $TOKEN)",
    dim("Pass it on stdin instead: kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin"),
  );
  sc.notify("Secret shield blocked a command that would print the ghcr secret");
  sc.f.above = [{ bg: 52, text: ` ${fg(224, "✗ shield denied: echo $TOKEN would print the ghcr secret into the transcript")}`, short: ` ${fg(224, "✗ shield denied: echo $TOKEN (ghcr)")}` }];
  sc.draw();
  await sc.wait(2200);
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 900);
  sc.f.above = [];
  sc.out("Login Succeeded");
  sc.tool("Bash", "cat ~/.docker/config.json");
  redacted++;
  ev(false, "1 masked (docker auth)");
  sc.out("{", '  "auths": {', `    "ghcr.io": { "auth": "${fg(YELLOW, "••••masked")}" }`, "  }", "}");
  await sc.toast(["secret shield: masked 1 secret in Bash output"], YELLOW, 2000);
  sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
  await sc.spin("Pushing", 1500);
  sc.out("dev: digest: sha256:4f1c9a…e902 size: 1784");
  sc.say("Pushed ghcr.io/hutsonlabs/conch:dev. The token went through stdin and never reached the transcript.");
  sc.finish("Pushed conch:dev to ghcr");
  await sc.wait(800);
  // The person opens the log: it never opens unasked.
  await sc.type("/secret-shield", 70);
  await sc.send();
  sc.f.log.pop();
  open = true;
  sc.out(`Shield log opened: ${blocked} denied, ${redacted} masked.`);
});

// 8. /detach: a slash command that hands the session to a detached Conch
// agent (`conch agent run --resume`), which keeps working after you quit.
// Above the prompt: a toast, "Moved to Conch agent ag-7f3: …", and a row
// with [ Open ] [ Follow ]. The follow pane (the agent's live progress)
// opens unasked after /detach (docked from 144 columns); [ Follow ] is the
// person opening it, so it's placed at any width from then on.
SCENES.push(async (sc) => {
  const steps: [number, number, string][] = [];
  let lo = 1140, hi = 1183, detached = false, follow = false, focus = -1;
  sc.paneFn = () =>
    !detached
      ? null
      : {
          title: "ag-7f3 · following",
          asked: follow,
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
  detached = true;
  sc.aboveFn = () => [` ${fg(GREEN, "⇱ ag-7f3")} ${dim("working ·")} ${btn("Open", focus === 0, GREEN)} ${btn(follow ? "Following" : "Follow", focus === 1, GREEN)}`];
  await sc.toastIn(["Moved to Conch agent ag-7f3: it keeps working after you quit"], GREEN);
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
// Above the prompt: the banner, folding to one line after ~2s (or at the
// first prompt), and a deny row with [ Use jj command ] [ Dismiss ]. Its
// pane, the rules and its decisions, opens unasked on a deny (docked from
// 144 columns).
SCENES.push(async (sc) => {
  const decisions: string[] = [];
  sc.paneFn = () => !decisions.length ? null : ({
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
      ...decisions,
    ],
  });
  const BANNER: Row[] = [
    { bg: 235, text: ` ${fg(GREEN, "⛭")} ${bold("SessionStart · kit")}` },
    { bg: 235, text: `   ${dim("machines")}  m5max ${dim("(here)")} · nas · studio · box · pi ${fg(RED, "(down)")}` },
    { bg: 235, text: `   ${dim("secrets ")}  ghcr · spaces · anthropic-ci · asc-key · tailscale ${dim("(names only)")}`, short: `   ${dim("secrets ")}  ghcr · spaces · anthropic-ci · asc-key · …` },
    { bg: 235, text: `   ${dim("repo    ")}  jj · trunk main · workspace agent-aa50 · @ kxryzmor`, short: `   ${dim("repo    ")}  jj · main · agent-aa50 · @ kxryzmor` },
  ];
  const LINE: Row = {
    bg: 235,
    text: ` ${fg(GREEN, "⛭")} kit ${dim("·")} m5max ${dim("·")} 5 machines ${fg(RED, "(pi down)")} ${dim("·")} 5 secrets ${dim("·")} jj ${fg(VIOLET, "@")} kxryzmor ${dim("·")} ${fg(GREEN, "guard on")}`,
    short: ` ${fg(GREEN, "⛭")} kit ${dim("·")} 5 machines ${fg(RED, "(pi down)")} ${dim("·")} 5 secrets ${dim("·")} ${fg(VIOLET, "@")} kxryzmor`,
  };
  let suggest = false;
  sc.f.above = BANNER;
  sc.f.statusR = fg(GREEN, "⛭ kit guard on");
  sc.welcome(9);
  await sc.wait(2000);
  for (const n of [3, 2]) {
    sc.f.above = BANNER.slice(0, n);
    sc.draw();
    await sc.wait(150);
  }
  sc.aboveFn = () => [LINE];
  sc.draw();
  await sc.type("commit the minimap fix");
  await sc.send();
  sc.start("Commit the minimap fix");
  await sc.spin("Thinking", 1100);
  sc.tool("Bash", 'git commit -am "fix(minimap): await the first frame"');
  decisions.push(` ${fg(RED, "✗")} git commit -am …`, `   ${dim("→ jj commit -m …")}`);
  sc.deny("Denied by kit guard (in-process): git writes bypass jj in a jj repo", `Use: ${bold('jj commit -m "fix(minimap): await the first frame"')}`);
  sc.notify("kit guard: use jj commit, not git commit, in a jj repo");
  let focus = -1;
  const buttons = () => `${btn("Use jj command", focus === 0, YELLOW)} ${btn("Dismiss", focus === 1, YELLOW)}`;
  sc.aboveFn = () => [
    LINE,
    ...(suggest
      ? [{
          bg: 52,
          text: ` ${fg(224, "✗ git commit denied — use")} ${fg(230, 'jj commit -m "fix(minimap): await the first frame"')}  ${buttons()}`,
          short: ` ${fg(224, "✗ git commit denied — use jj commit")}  ${buttons()}`,
        }]
      : []),
  ];
  suggest = true;
  await sc.focus([0], (i) => (focus = i), 500);
  suggest = false;
  sc.tool("Bash", 'jj commit -m "fix(minimap): await the first frame"');
  await sc.spin("Running", 700);
  decisions.push(` ${fg(GREEN, "✓")} jj commit -m …`);
  sc.out("Working copy  (@) now at: zpqrsnlk 1c9e04a2 (empty) (no description set)", "Parent commit (@-)      : kxryzmor 7d2f61b0 fix(minimap): await the first frame");
  sc.say("Committed as kxryzmor. Land it with kit merge when you're ready.");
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
// running at once, so their sum shows: their placed panes share the
// engine's one dock as tabs ("│ Turn   Touched   Process dock   ✕", the most
// recently opened shown), placed by the same rules as a scene's (seat(): an
// unasked pane only from 144 columns), their AbovePrompt rows stack in mod
// order, their entries share the status line's right side — except what a
// placed pane already shows: while it's there, its mod's informational rows
// and entry go (its buttons and alerts stay), and they come back when it
// isn't placed.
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

/// A mod's pane in the live session; `at` orders them by when they opened.
type Slot = { view: () => PaneView | null; at: number };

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
    this.panes.set(id, { view, at: 0 });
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
    const cols = Math.max(40, this.io.cols());
    const panes: { p: PaneView; at: number; seat: Seat }[] = [];
    const paned = new Set<string>();
    for (const id of ids) {
      const slot = this.panes.get(id);
      const p = slot?.view();
      if (!slot) continue;
      if (!p) {
        slot.at = 0;
        continue;
      }
      if (!slot.at) slot.at = ++this.ticks;
      const where = seat(!!p.asked, cols);
      if (!where) continue;
      panes.push({ p, at: slot.at, seat: where });
      paned.add(id);
    }
    // A placed pane already says what the mod's band and status entry
    // would; those go while it's there, so the prompt isn't crowded. Where
    // it isn't placed, they're back.
    const shown = (id: string) => paned.has(id);
    const above = ids.flatMap((id) => [...(shown(id) ? [] : this.aboves.get(id)?.() ?? []), ...(this.acts.get(id)?.() ?? [])]);
    const right = ids.map((id) => (shown(id) ? "" : this.entries.get(id)?.() ?? "")).filter(Boolean).join(dim(" · "));
    let status = this.look.statusLine ?? "";
    if (status && this.dirty && !plain(status).trimEnd().endsWith("!")) status += fg(YELLOW, "!");
    const legend = MODS.map((m, i) =>
      this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}${SHORT[i]}` : dim(`${i + 1}○${SHORT[i]}`),
    ).join(" ");
    const compact = MODS.map((m, i) => (this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}` : dim(`${i + 1}○`))).join(" ");
    const { text, screen } = renderLive({
      f: this.f, th: this.th, panes, above, status, right,
      mode: MODE_LINE[this.look.mode] ?? "",
      legend: { text: ` ${legend}`, short: ` ${compact}`, right: this.legendNote || dim("1–9 on/off · r replay · q quit") },
    }, this.io.cols(), this.io.rows());
    this.io.write(text);
    this.io.live(this.shown || null, screen);
  }
}

/// The placed panes in opening order, and which is shown: the newest.
function tabsOf(panes: { p: PaneView; at: number }[]): { list: PaneView[]; active: number } {
  const sorted = [...panes].sort((a, b) => a.at - b.at);
  return { list: sorted.map((x) => x.p), active: sorted.length - 1 };
}

type LiveView = {
  f: Frame; th: Theme; panes: { p: PaneView; at: number; seat: Seat }[]; above: Row[];
  status: string; right: string; mode: string; legend: { text: string; short: string; right: string };
};

function renderLive(v: LiveView, cols: number, rows: number): { text: string; screen: string } {
  const { f, th } = v;
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const docked = tabsOf(v.panes.filter((x) => x.seat === "dock"));
  const inline = tabsOf(v.panes.filter((x) => x.seat === "inline"));
  const beside = docked.list.length > 0;
  const paneW = beside ? dockWidth(cols) : 0;
  const W = beside ? cols - paneW - 1 : cols;

  const bottom: string[] = [];
  if (f.spin) bottom.push(fit(f.spin, cols));
  bottom.push(fit("", cols));
  if (f.toast) bottom.push(...toastRows(f.toast, cols));
  if (inline.list.length) bottom.push(...inlineBox(inline.list, inline.active, cols, Math.floor(rows * 0.35)));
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
  const roomy = vlen(v.legend.text) + vlen(v.legend.right) + 3 <= cols;
  bottom.push(rowText({ text: roomy ? v.legend.text : v.legend.short, right: v.legend.right, bg: 234 }, cols));

  const room = Math.max(0, rows - bottom.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const side = beside && room >= 2 ? dockColumn(docked.list, docked.active, paneW, room) : null;
  const upper = top.map((l, r) => (side ? fit(l, W) + " " + side[r] : fit(l, cols)));

  const all = [...upper, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box ? -1 : upper.length + promptAt - cut;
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
  // Opens unasked with the first turn.
  sc.pane("conch-status-bridge", () => (tl.length ? { title: "Turn", rows: tl, tail: true } : null));
  sc.aboves.set("conch-status-bridge", () => st.name === "idle" ? [] : [
    ` ${fg(st.col, st.glyph)} ${st.name} ${dim("·")} ${st.name === "working" ? sc.doing : st.what}${st.name === "working" || st.name.startsWith("blocked") ? dim(" · " + mmss(sc.clock - since)) : ""}`,
  ]);
  sc.entries.set("conch-status-bridge", () => fg(st.col, `${st.glyph} ${st.name.split(" ")[0]}`));

  /* -- 2 @pane mentions -- */
  let tests = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`,
    `${fg(RED, "✗")} scrolls to the caret`,
    `  Expected: ${fg(GREEN, "0")}  Received: ${fg(RED, "-18")}`,
    dim("  at ui/test/minimap.test.js:88:29"),
    ` ${fg(GREEN, "11 pass")} ${fg(RED, "1 fail")}`,
  ];
  // The preview opens unasked when the prompt with the mention is sent.
  let mention: "none" | "attached" | "sent" = "none";
  sc.pane("conch-pane-mentions", () => (mention === "sent" ? { title: "pane:bun·conch", rows: tests } : null));
  let mentionRows: Row[] = [];
  sc.acts.set("conch-pane-mentions", () => mentionRows);

  /* -- 3 process dock -- */
  const dockLog: string[] = [];
  let dock: "none" | "starting" | "ready" = "none";
  let upAt = 0;
  // Opens unasked when it takes the job.
  sc.pane("conch-process-dock", () => dock === "none" ? null : {
    title: "Process dock",
    rows: [`${dock === "ready" ? fg(GREEN, "●") : fg(YELLOW, "◌")} dev ${dim(`${dock} · pid 48121 · up ${mmss(sc.clock - upAt)}`)}`, dim("bun run dev · ~/code/conch"), "", ...dockLog],
  });
  sc.aboves.set("conch-process-dock", () => dock === "none" ? [] : [
    ` ${dock === "ready" ? fg(GREEN, "● dev :5173 ready") : fg(YELLOW, "◌ dev starting")} ${btn("Restart")} ${btn("Stop", false, RED)} ${dim("pid 48121 · up " + mmss(sc.clock - upAt))}`,
  ]);
  sc.entries.set("conch-process-dock", () => dock === "ready" ? fg(GREEN, "● dev") : dock === "starting" ? fg(YELLOW, "◌ dev") : "");

  /* -- 4 collision guard -- */
  let collide: "watch" | "paused" | "allowed" = "watch";
  let collidePane = false;
  let collideSel = -1;
  const THEIRS = [
    fg(th.warn, "ui/src/minimap.js"), dim(`changed 4m ago by "Tidy minimap scroll" · Edit`), "",
    fg(th.err, "- const pad = 2;"), fg(th.ok, "+ const pad = PAD_ROWS;"),
  ];
  // Opens unasked on a pause, where it can be placed (from 144 columns).
  sc.pane("conch-collision-guard", () => collidePane ? {
    title: "Collision · minimap.js",
    rows: [...THEIRS, ...(collide === "paused" ? ["", `${btn("Allow the edit", collideSel === 0, YELLOW)} ${btn("Deny", collideSel === 1, YELLOW)}`] : [])],
  } : null);
  sc.acts.set("conch-collision-guard", () => collide === "paused"
    ? [` ${fg(th.warn, `⚠ minimap.js changed 4m ago by "Tidy minimap scroll"`)} ${btn("Allow")} ${btn("Deny")} ${btn("Show diff")}`]
    : []);

  /* -- 5 cache keeper -- */
  // Its Usage pane opens only on /cache-keeper; the row is all it shows here.
  let ctx = 38;
  const TTL = 3600;
  let coldAt = TTL;
  const request = () => (coldAt = sc.clock + TTL);
  const countdown = (s: number) => (s >= 600 ? `${Math.round(s / 60)}m` : mmss(Math.ceil(s)));
  const bar = (p: number, w: number) => "▰".repeat(Math.round((p / 100) * w)) + "▱".repeat(w - Math.round((p / 100) * w));
  sc.aboves.set("conch-cache-keeper", () => {
    const left = coldAt - sc.clock;
    const p = Math.round((ctx / 200) * 100);
    const cache = left > 0 ? fg(left <= 300 ? th.warn : th.ok, `cache ${countdown(left)} (1h)`) : fg(th.err, "cache cold");
    return [` ${dim(`ctx ${bar(p, 6)} ${p}% · wk 50% ·`)} ${cache}`];
  });

  /* -- 6 touch map -- */
  const files: { kinds: Set<"read" | "edit" | "new">; path: string; at: number }[] = [];
  const count = (k: "read" | "edit" | "new") => files.filter((f) => f.kinds.has(k)).length;
  const touch = (kind: "read" | "edit" | "new", path: string) => {
    if (!ON("conch-touch-map")) return;
    const f = files.find((f) => f.path === path);
    if (f) (f.kinds.add(kind), (f.at = sc.clock));
    else files.push({ kinds: new Set([kind]), path, at: sc.clock });
  };
  const marks = (k: Set<string>) =>
    (k.has("new") ? fg(th.ok, "C") : dim("·")) + (k.has("edit") ? fg(th.warn, "E") : dim("·")) + (k.has("read") ? fg(BLUE, "R") : dim("·"));
  // Opens unasked at the first touched file.
  sc.pane("conch-touch-map", () => files.length ? {
    title: "Touched",
    rows: [dim(`${files.length} files · R ${count("read")} · E ${count("edit")} · C ${count("new")}`), ...[...files].sort((a, b) => b.at - a.at).map((f) => `${marks(f.kinds)} ${f.path}`)],
  } : null);
  sc.aboves.set("conch-touch-map", () => files.length ? [` ${dim(`R ${count("read")} · E ${count("edit")} · C ${count("new")} · /touched`)}`] : []);

  /* -- 7 secret shield: a toast for a mask; its log pane only on /secret-shield -- */
  let redacted = 0;

  /* -- 8 detach -- */
  let agent = false;
  let follow = false;
  let detachSel = -1;
  const steps: string[] = [];
  // Opens unasked after /detach; [ Follow ] is the person opening it.
  sc.pane("conch-detach", () => agent ? {
    title: "ag-7f3 · following", asked: follow, rows: [`${fg(YELLOW, "●")} working`, dim("Push the dev image"), ...steps], tail: true,
  } : null);
  sc.acts.set("conch-detach", () => agent
    ? [` ${fg(GREEN, "⇱ ag-7f3")} ${dim("working ·")} ${btn("Open", detachSel === 0, GREEN)} ${btn(follow ? "Following" : "Follow", detachSel === 1, GREEN)}`]
    : []);

  /* -- 9 kit guard -- */
  const decisions: string[] = [];
  let banner = 4;
  let suggest = false;
  let kitSel = -1;
  const BANNER: Row[] = [
    { bg: 235, text: ` ${fg(GREEN, "⛭")} ${bold("SessionStart · kit")}` },
    { bg: 235, text: `   ${dim("machines")}  m5max ${dim("(here)")} · m1pro · nas · mini · dev` },
    { bg: 235, text: `   ${dim("secrets ")}  apple-signing · ghcr · spaces · site · … ${dim("(names only)")}` },
    { bg: 235, text: `   ${dim("repo    ")}  jj · trunk main · @ kxryzmor` },
  ];
  sc.aboves.set("conch-kit-guard", () => [
    ...(banner > 1 ? BANNER.slice(0, banner) : [{ bg: 235 as Color, text: ` ${fg(GREEN, "⛭")} kit ${dim("·")} m5max ${dim("·")} 5 machines ${dim("·")} 15 secrets ${dim("·")} jj ${fg(VIOLET, "@")} kxryzmor ${dim("·")} ${fg(GREEN, "guard on")}` }]),
  ]);
  const kitButtons = () => `${btn("Use jj command", kitSel === 0, YELLOW)} ${btn("Dismiss", kitSel === 1, YELLOW)}`;
  sc.acts.set("conch-kit-guard", () => (suggest ? [{
    bg: 52,
    text: ` ${fg(224, "✗ git commit denied — use")} ${fg(230, 'jj commit -m "fix(minimap): clamp firstRow at 0"')}  ${kitButtons()}`,
    short: ` ${fg(224, "✗ git commit denied — use jj commit")}  ${kitButtons()}`,
  }] : []));
  // Opens unasked on a deny.
  sc.pane("conch-kit-guard", () => decisions.length ? { title: "kit guard", rows: decisions } : null);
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
    // Claude Code's suggestion list under the prompt, the mod's rows in it.
    const names = [["bun·conch", "bun test --watch · ~/code/conch"], ["claude·conch", "claude · ~/code/conch"], ["zsh·2", "ssh nas · ~/stacks"]];
    let sel = 0;
    const list = () => (sc.f.below = names.map(([n, d], i) =>
      i === sel ? fg(BLUE, `  ❯ ${("@pane:" + n).padEnd(20)}`) + fg(BLUE, d) : `    ${("@pane:" + n).padEnd(20)}` + dim(d)));
    await sc.focus([1, 0], (i) => { sel = i; list(); }, 450);
    sc.f.below = [];
    sc.f.input = "fix the failing test in @pane:bun·conch ";
    mention = "attached";
    mentionRows = [` ${chip("⧉ pane:bun·conch", 24)} ${dim("5 lines · attached on send")}`];
    sc.draw();
    await sc.wait(1200);
  } else await sc.type("fix the failing minimap test");
  await sc.send();
  mentionRows = [];
  if (usedMention) {
    sc.f.log.pop();
    sc.out(`${fg(BLUE, "⧉ pane:bun·conch")} — 5 lines from conch read`, "✗ scrolls to the caret", "  Expected: 0  Received: -18");
    mention = "sent";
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
    collide = "paused";
    sc.state("blocked", { kind: "question", msg: "minimap.js was edited by 'Tidy minimap scroll' 4m ago" });
    if (ON("conch-status-bridge")) {
      sc.progress(4);
      sc.notify("Collision: ui/src/minimap.js was edited by 'Tidy minimap scroll' 4m ago");
    }
    turn(ORANGE, "◆", "blocked · question", "7501 blocked · 9;4;4 · OSC 9", "Update: ui/src/minimap.js");
    if (Math.max(40, sc.io.cols()) >= DOCK_UNASKED) {
      // Its pane can be placed: it opens with the focus, and the person allows.
      collidePane = true;
      await sc.focus([0], (i) => (collideSel = i), 450);
    } else {
      // It can't: Claude Code's own question.
      const head = [bold("Collision"), "", "minimap.js was changed by another session 4m ago. Edit it anyway?"];
      await sc.choose(head, ["Allow", "Deny", "Show diff"], [2], th.warn);
      sc.notice("Tidy minimap scroll changed ui/src/minimap.js 4m ago: pad = 2 → PAD_ROWS (line 31)");
      await sc.choose(head, ["Allow", "Deny", "Show diff"], [0], th.warn);
    }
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
    sc.tool("conch_read", 'pane: "bun·conch", tail: 2');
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
    sc.notice("process-dock: took the background job as dev (dock start)");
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
  turn(GREEN, "✓", "done", "7501 done · 9;4;0 · OSC 9", "Fixed (firstRow clamped at 0); 12/12 pass and the page loads.");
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
    suggest = true;
    await sc.focus([0], (i) => (kitSel = i), 450);
  } else if (L.kitHooks) {
    sc.deny("PreToolUse:Bash hook error: [kit hook guard]: git writes bypass jj in a jj repo — use jj commit");
    sc.note("kit guard off — settings.json's own kit hook still denied it (a kit process per tool call); no banner, rules pane or deny row");
  } else {
    sc.out("[main 7d2f61b] fix(minimap): clamp firstRow at 0", " 1 file changed, 1 insertion(+), 1 deletion(-)");
    sc.note("kit guard off — git wrote behind jj's back in a jj repo");
  }
  if (ON("conch-kit-guard") || L.kitHooks) {
    sc.tool("Bash", 'jj commit -m "fix(minimap): clamp firstRow at 0"');
    await sc.spin("Running", 600);
    if (ON("conch-kit-guard")) decisions.push(` ${fg(GREEN, "✓")} jj commit`);
    suggest = false;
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
    sc.out("{", `  "auths": { "ghcr.io": { "auth": "${fg(th.warn, "••••masked")}" } }`, "}");
    await sc.toast([`secret shield: masked ${redacted} secret in Bash output`], YELLOW, 1600);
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
    await sc.toastIn(["Moved to Conch agent ag-7f3: it keeps working after you quit"], GREEN);
    // The person follows it: placed at any width from now on.
    await sc.focus([1], (i) => (detachSel = i), 450);
    follow = true;
    detachSel = -1;
    sc.draw();
    for (const s of ["docker push ghcr.io/hutsonlabs/conch:dev", "  digest sha256:4f1c9a…", fg(GREEN, "✓ pushed")]) {
      await sc.wait(700);
      steps.push(s);
      sc.draw();
      if (steps.length === 1) await sc.toastOut();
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
    request();
    sc.log(dim("  (idle — fast-forward)"), "");
    sc.warp = 400;
    while (coldAt - sc.clock > 600 && ON("conch-cache-keeper")) await sc.wait(250);
    sc.warp = 40;
    while (coldAt - sc.clock > 300 && ON("conch-cache-keeper")) await sc.wait(250);
    sc.warp = 1;
    if (ON("conch-cache-keeper")) await sc.toast([`Prompt cache goes cold in ${countdown(coldAt - sc.clock)} · ~${ctx}k tokens to re-cache after`], YELLOW, 1600);
  } else sc.note(`cache keeper off — no meter and no warning; idle past the hour and the next prompt re-reads all ${ctx}k of context uncached`);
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
