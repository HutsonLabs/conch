// Claude Code mods in the clickable app's demo shell (app/demo.ts): the
// plugins of TypeScript hooks for Claude Code that ship with Conch, all of
// them at work in one made-up session. `claude mods` lists them (an off one
// dimmed: Settings › Claude mods turns them on and off, the demo backend's
// claude_mods_list / claude_mods_set) and `claude mods live` plays the
// session.
//
// The session is drawn the way Claude Code's TUI draws it (⏺ tool rows, ⎿
// results, the prompt box) on the alternate screen, and the mods draw
// nothing in it: no rows above the prompt, no panes, no toasts, no status
// line entry. What they have to say is on their cards in Conch's sidebar
// (ui/src/claudeModsBar.js), from what each reports (ModIO.mods). What a
// terminal does show of them is Claude Code's own: @pane's rows in its
// suggestion list, a deny ("Not run · permission denied" and the mod's
// reason), /detach's answer, and its ask dialog when an edit waits and no
// card is there to ask.
//
// The mods tell Conch things with the `conch` CLI (`conch status working`,
// `conch read`, `conch agent run`); the scene makes the same marks for real,
// through ModIO, as the tty sequences Conch reads: OSC 0 titles, OSC 9;4 tab
// progress, OSC 9 messages and BEL marking the tab, OSC 7501 program status
// (pty://status); a detached agent joins the agents list (/detach), and the
// scene's screen and title feed the app's agent read as a card of its own. The
// outputs, files and hosts are made up; the secret values are fake.
//
// Deterministic: no randomness, and every wait goes through ModIO.delay, so
// a test can run it at speed 0 (ui/test/designMods.test.js).

import { join, normalize } from "node:path";
import CATALOG from "../../claude-mods/catalog.json";

/// The checkout the made-up session works in: its files open for real.
export const REPO = normalize(join(import.meta.dir, "../.."));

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
  /// The scene's title and screen as text, for the app's agent read; nulls when it ends.
  live(title: string | null, screen: string | null): void;
  /// What each mod that's on reports to Conch's chrome now (the Claude
  /// button and the card sidebar, ui/src/claudeModsBar.js): the whole set,
  /// one per mod, each the snapshot a mod sends through
  /// `conch mod link` (claude-mods/shared/sidebar.ts); `now` is the session's clock as epoch ms
  /// (its
  /// fast-forward runs it ahead of the wall's).
  mods(reports: ModReport[], now: number): void;
};

/// One mod's report to Conch's chrome: `id` its plugin name, the rest its
/// own snapshot (ui/src/claudeModsModel.js reads each shape). Times are
/// epoch ms.
export type ModReport = { id: string } & Record<string, unknown>;

/// The mods, as they ship with Conch (claude-mods/, the `conch` plugin
/// marketplace), in catalog order. `id` is the plugin's name and `line` the
/// short line `claude mods` prints; the rest comes from
/// claude-mods/catalog.json at load, so the demo can't drift from what ships:
/// `name` is its title in Settings › Claude mods, `description` its
/// description there, `defaultEnabled` whether a first install turns it on.
const LINES: [id: string, line: string][] = [
  ["conch-status-bridge", "Claude's turn drives the tab: working, blocked on a permission, done (OSC 7501, 9;4)"],
  ["conch-pane-mentions", "@pane:<name> attaches another Conch pane's screen to your prompt"],
  ["conch-process-dock", "`cmd &` becomes a managed process: ready detection, its log, Restart / Stop on its card"],
  ["conch-collision-guard", "pauses an edit to a file another agent changed minutes ago"],
  ["conch-cache-keeper", "context, the account's own limit windows and the prompt cache's countdown"],
  ["conch-touch-map", "the files this session edited or created (Bash redirects too), a click from their diff"],
  ["conch-secret-shield", "denies a command that would print a secret, redacts one in tool output"],
  ["conch-detach", "moves the session to a detached Conch agent that keeps working"],
  ["conch-kit-guard", "kit's guard on each command: no git writes in a jj repo, with the jj command for Claude"],
  ["conch-handoff", "carries a long chat on in a fresh one, with a saved handoff and its subagents; /handoff on does it by itself"],
  ["conch-kit-desk", "Merge, Push and Release when there is something to land or send, failed runs and new pins"],
  ["conch-chat", "the session as a chat in Conch's own window, the terminal one click away"],
  ["conch-subagents", "what each subagent is doing: its step, files and transcript, with Message and Stop"],
  ["conch-quiet", "the lines around the prompt go to the Session card while Conch's cards show"],
];

type CatalogEntry = { name: string; title: string; description: string; defaultEnabled: boolean };

export const MODS = (CATALOG as CatalogEntry[]).map((c, i) => {
  const [id, line] = LINES[i] ?? [];
  if (id !== c.name) throw new Error(`design/app/mods.ts: line ${i + 1} is ${id ?? "missing"}, catalog.json has ${c.name}`);
  return { id, name: c.title, line, description: c.description, defaultEnabled: c.defaultEnabled === true };
});
if (MODS.length !== LINES.length) throw new Error(`design/app/mods.ts: ${LINES.length} lines, ${MODS.length} in catalog.json`);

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
  // A deny's reason keeps its rule on every row ("     │ Reason: …").
  const lead = /^ {5}│ /.test(p) ? `     ${dim("│")} ` : null;
  const indent = lead ? 7 : /^[⏺>!] /.test(p) ? 2 : /^ {2}⎿ {2}| {5}/.test(p) ? 5 : 0;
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
      const from = rows.length ? (lead ? lead.length : indent) : 0;
      const head = lastSpace > from ? cur.slice(0, lastSpace) : cur;
      const tail = lastSpace > from ? cur.slice(lastSpace + 1) : "";
      rows.push(head + R);
      cur = (lead ?? " ".repeat(indent)) + sgr + tail;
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
/// The mods' clip (look.ts): cut to `max` with an ellipsis.
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);
/// The mods' oneLine (shared/conch.ts).
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, " ").trim(), max);
const base = (path: string) => path.split("/").pop() ?? path;

/* ---- a frame ---- */

/// A row: text, with a right-aligned part (dropped when there's no room) and
/// a background across the whole width.
type Row = { text: string; right?: string; bg?: Color };

type Frame = {
  log: string[];
  spin: string | null;
  input: string;
  placeholder: string | null;
  /// Claude Code's own dialog with a rounded frame (the permission prompt).
  box: { lines: string[]; border: Color } | null;
  /// Claude Code's ask dialog ($.ui.ask): under the prompt's top rule, in
  /// place of the input.
  ask: string[] | null;
  /// Claude Code's suggestion list for an @-mention, just above the prompt.
  suggest: string[];
  /// A slash command's list, under the prompt.
  below: string[];
};

function rowText(r: Row, w: number): string {
  const right = r.right ?? "";
  const gap = w - vlen(r.text) - vlen(right) - 1;
  return fit(right && gap >= 1 ? r.text + " ".repeat(gap) + right + " " : r.text, w, r.bg);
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

/// The rows between the transcript and the prompt: the spinner, and the
/// @-mention suggestions (else a blank row) above the prompt's rule.
function middleRows(f: Frame, w: number): string[] {
  const mid = f.spin ? [fit(f.spin, w)] : [];
  if (f.suggest.length && !f.ask) mid.push(...f.suggest.map((l) => fit(l, w)));
  else mid.push(fit("", w));
  return mid;
}

/// The prompt (or the dialog in its place), full width.
function promptPart(f: Frame, border: Color, text: Color, cols: number): string[] {
  if (f.ask) return [fg(border, "─".repeat(cols)), ...f.ask.map((l) => fit(l, cols))];
  const inner = f.box ? f.box.lines : [`${fg(text, ">")} ${f.input || (f.placeholder ? dim(f.placeholder) : "")}`];
  return promptRows(inner, border, !!f.box, cols);
}

/// Under the prompt: a slash command's list, else the status line.
function underRows(f: Frame, cols: number, status: string): string[] {
  if (f.ask) return [];
  if (f.below.length) return f.below.map((l) => fit(l, cols));
  return status ? [fit("  " + status, cols)] : [];
}

/* ---- a scene ---- */

const STOP = Symbol("stop");
const SKIP = Symbol("skip");

type Ctl = { stop: boolean; skip: boolean; records: StatusRecord[] };

/// The transcript's colours, a theme's (this Mac's: themeOf).
export type Theme = {
  claude: Color; text: Color; subtle: Color; ok: Color; err: Color; warn: Color;
  border: Color; userBg: Color | null; addBg: Color; delBg: Color; mode: Color; tool: Color;
};

abstract class Scene {
  f: Frame = {
    log: [], spin: null, input: "", placeholder: null, box: null, ask: null, suggest: [], below: [],
  };
  task = "Claude Code";
  shown = "";
  /// The tool call the turn is on, as status bridge's toolLabel says it
  /// ("Read: minimap.test.js", "Bash: bun test …").
  doing = "";
  /// Each tool call, as it's made (the live scene's mods hear them).
  onTool: ((label: string) => void) | null = null;
  /// Seconds of scene time (every wait adds to it, `warp` times over).
  clock = 0;
  warp = 1;
  /// Redraw every 250ms of a wait (a countdown on screen).
  ticking = false;
  constructor(public io: ModIO, protected ctl: Ctl, public th: Theme) {}

  check() {
    if (this.ctl.stop) throw STOP;
    if (this.ctl.skip) throw SKIP;
  }

  abstract draw(): void;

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
  /// A tool call as Claude Code shows it (`Update` is the Edit tool, `Search`
  /// Grep); `label` is what status bridge's toolLabel makes of its input.
  tool(name: string, arg: string, label?: string) {
    const api: Record<string, string> = { Update: "Edit", Search: "Grep", Fetch: "WebFetch" };
    const file = ["Read", "Update", "Write"].includes(name);
    this.doing = label ?? `${api[name] ?? name}: ${file ? base(arg) : oneLine(arg, 48)}`;
    this.onTool?.(this.doing);
    this.log(`${fg(this.th.tool, "⏺")} ${bold(name)}(${arg})`);
  }
  out(...lines: string[]) {
    const style = (l: string) => (l.includes("\x1b") ? l : dim(l));
    this.log(...lines.map((l, i) => (i === 0 ? `  ${dim("⎿")}  ` : "     ") + style(l)), "");
  }
  /// A Bash call a mod's tool.call hook denied, as Claude Code 2.1.353 shows
  /// it: not run, and the mod's reason, cut after three rows or so.
  denied(command: string, reason: string) {
    this.doing = `Bash: ${oneLine(command, 48)}`;
    this.onTool?.(this.doing);
    this.log(
      `  ${dim("Did not run 1 call")}`,
      `  ${dim("⎿")}  ${dim("$ " + command)}`,
      `  ${dim("⎿")}  ${fg(this.th.err, "Not run · permission denied")}`,
      `     ${dim("│")} ${dim("Reason: " + clip(reason, 260))}`,
      "",
    );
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
    for (let t = 0, k = 0; t < ms; t += 150, k++) {
      this.f.spin = `${fg(this.th.claude, frames[k % frames.length])} ${fg(this.th.claude, label + "…")} ${dim(`(${Math.floor(t / 1000)}s · esc to interrupt)`)}`;
      this.title(`${Math.floor(t / 960) % 2 ? "◑" : "◐"} ${this.task}`);
      this.draw();
      await this.wait(150);
    }
    this.f.spin = null;
    this.draw();
  }
  /// Claude Code's ask dialog ($.ui.ask), as 2.1.353 draws it under the
  /// prompt's top rule: "Ask · <header>", the question, the options and its
  /// own "Type something else"; the selection walks `moves`, the last taken.
  async ask(header: string, question: string, options: string[], moves: number[]) {
    let sel = 0;
    const all = [...options, "Type something else"];
    const draw = () => {
      this.f.ask = [
        `  ${bold("Ask")} ${dim("·")} ${header}`,
        `  ${dim("│")} ${question}`,
        ...all.map((o, i) => (i === sel ? fg(BLUE, `  ❯ ${i + 1}. ${o}`) : `    ${i + 1}. ${o}`)),
        dim("  ↑/↓ to navigate · enter to select · esc to cancel"),
      ];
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
    this.f.ask = null;
    this.draw();
    return options[sel];
  }
  /// Walks the person's choice down a list: `on(i)` at each step.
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

/* ---- what each mod keeps, after its hooks/register.tsx ---- */

/* -- 1 status bridge -- */

type BridgeState = StatusRecord["state"];
type Bridge = { state: BridgeState; kind?: "permission" | "question"; detail?: string; since: number };

/// The bridge's state, as its hooks keep it: turn.start →
/// working, each tool call → working · <tool>, collision guard's pause →
/// blocked · question, turn.complete → done · <the answer's first line>.
class StatusBridge {
  s: Bridge = { state: "idle", since: 0 };
  turnAt = 0;
  inTurn = false;
  /// Turns this session (the live session's report counts them).
  turns = 0;
  constructor(private sc: Scene, private live = () => true) {}
  set(next: Partial<Bridge>) {
    if (!this.live()) return;
    this.s = { ...this.s, ...next };
    this.sc.draw();
  }
  /// turn.start: working.
  turn() {
    if (!this.live()) return;
    this.inTurn = true;
    this.turns++;
    this.turnAt = this.sc.clock;
    this.set({ state: "working", kind: undefined, detail: undefined, since: this.sc.clock });
  }
  tool(label: string) {
    if (this.inTurn) this.set({ state: "working", kind: undefined, detail: label });
  }
  done(answer: string) {
    this.inTurn = false;
    this.set({ state: "done", kind: undefined, detail: oneLine(answer, 120) });
  }
}

/* -- 2 @pane mentions -- */

/// Another pane of the workspace as the mod lists it: its unique name
/// (paneNames: the title as a word, then -<folder>, then -<id's tail>) and
/// describe(): `<command> · <cwd>`.
type MentionPane = { name: string; desc: string; id: string };
const PANES: MentionPane[] = [
  { name: "bun", desc: "bun · ~/code/conch", id: "hut_sh_tests" },
  // A Claude pane status bridge titled with its prompt.
  { name: "draft-the-release-notes", desc: "claude · ~/code/conch", id: "hut_sh_notes" },
  { name: "zsh-conch", desc: "zsh · ~/code/conch", id: "hut_sh_z1" },
  { name: "zsh-stacks", desc: "zsh · ~/stacks", id: "hut_sh_z2" },
];
/// Claude Code's suggestion list, the mod's rows in it: the name column as
/// wide as the longest and three more, gray, the chosen one (if any) lit.
function suggestRows(list: MentionPane[], sel: number): string[] {
  const w = Math.max(...list.map((p) => p.name.length + 6)) + 3;
  return list.slice(0, 5).map((p, i) => fg(i === sel ? BLUE : 248, `    ${("@pane:" + p.name).padEnd(w)}${p.desc}`));
}
/* -- 3 process dock -- */

type Proc = { name: string; command: string; status: "starting" | "ready" | "stopped"; port?: number; pid: number; startedAt: number };
/// What the Bash call returns once the dock took it over (it waits for the
/// ready line first, up to 8s).
const takeoverText = (p: Proc, url: string, first: string[]) => [
  `conch-process-dock: started as the managed process "${p.name}" (${p.name} is ${p.status} at ${url}), not a shell job; ` +
    `its log is kept by the dock. Use dock_log / dock_wait / dock_stop with name "${p.name}".`,
  "--- first output ---",
  ...first,
];

/// What the dev server prints once it is up.
const VITE = ["  VITE v6.0.7  ready in 2318 ms", "  ➜  Local:   http://localhost:5173/"];

/* -- 4 collision guard -- */

type Other = { title: string; session: string; tool: string; mins: number; path: string; summary: string[] };
const diffstat = (o: Other) => `+${o.summary.filter((r) => r.startsWith("+ ")).length} −${o.summary.filter((r) => r.startsWith("- ")).length}`;
/* -- 6 touch map -- */

type TouchKind = "edited" | "created";
type Touch = { path: string; kinds: Set<TouchKind>; at: number; count: number; note: string; bash: boolean };
/// Records a touch (a file's kinds, its last note, how many times).
function touchFile(files: Touch[], path: string, kind: TouchKind, note: string, at: number, bash = false) {
  const was = files.find((f) => f.path === path);
  if (was) {
    was.kinds.add(kind);
    Object.assign(was, { at, note, count: was.count + 1, bash: was.bash || bash });
  } else files.push({ path, kinds: new Set([kind]), at, count: 1, note, bash });
}
/* -- 7 secret shield -- */

const shieldDeny = (reason: string) =>
  `conch-secret-shield blocked this command, which would print a secret into the transcript: ${reason}. ` +
  "Pass the value inline without echoing it instead, e.g. `some-cmd --token \"$(kit secret get NAME)\"`, or " +
  "`kit secret run NAME=ENVVAR -- cmd`; to list variables use names only (`env | cut -d= -f1`).";

/* -- 8 detach -- */

type Agent = { id: string; label: string; status: "working" | "done"; lines: { kind: "say" | "tool" | "done"; text: string }[] };
const AGENT_LINES: Agent["lines"] = [
  { kind: "say", text: "Pushing the dev image, as the conversation left off." },
  { kind: "tool", text: "Bash: docker push ghcr.io/hutsonlabs/conch:dev" },
  { kind: "say", text: "Pushed ghcr.io/hutsonlabs/conch:dev (digest sha256:4f1c9a…e902)." },
  { kind: "done", text: "Pushed conch:dev." },
];
const detachText = (id: string, label: string) => [
  `Detached to Conch agent ${id} ("${label}"). It resumed this conversation and carries on from here.`,
  `Quit this session so the two don't both work on it. Its output: ~/.conch/agents/${id}/out.ndjson.`,
  "Conch lists it under Sessions.",
];

/* -- 13 subagents -- */

/// A subagent as the mod keeps it, its times in scene seconds.
type Sub = {
  id: string; description: string; type: string; status: "running" | "completed" | "killed"; startedAt: number; endedAt?: number;
  model: string; tokens: number; window: number; task: string; answer?: string; steps: { at: number; label: string }[]; calls: number; files: string[]; lastAt: number;
};

/* -- 9 kit guard -- */

const KIT_DENY =
  `conch is a jj repo: git only reads here (status, diff, log, show, blame, fetch). Instead of \`git commit\`: describe your change with \`jj describe -m MSG\` (or \`jj commit -m MSG\` to describe it and start the next). See the jj skill.`;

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
    `  See them at work, together in one session: ${bold("claude mods live")} ${dim("(1–9 and 0 turn mods on and off as it plays)")}`,
    `  Manage: ${bold("Settings → Claude mods")}`,
    "",
  ].join("\r\n");
}

/// The mod a key names: 1–9, and 0 for the tenth; 0 for no mod.
const digit = (k: string) => {
  const n = k === "0" ? 10 : /^[1-9]$/.test(k) ? Number(k) : 0;
  return n <= MODS.length ? n : 0;
};

export type Player = {
  key(ch: string): void;
  redraw(): void;
  done: Promise<void>;
  /// A card's button in Conch's chrome, back to the mod
  /// (claude_mod_action). True when the session took it.
  act?(mod: string, action: string, target?: string | null): boolean;
};

/* ---- live: every mod that's on, together, in one session ---- */

// `claude mods live` plays one Claude Code session with every mod that's on
// running at once; what they have to say is on their cards.
// Keys 1–9 (and 0, the tenth) turn a mod on or off mid-session (the same
// switch as Settings › Claude mods) and the cards follow at once; what a mod
// would have done, it does from its next hook. Where a mod that's off would
// have acted, a dim ※ line says what didn't happen.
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
const SHORT = ["bridge", "@pane", "dock", "collide", "cache", "touch", "shield", "detach", "kit", "handoff", "desk", "chat", "agents", "quiet"];

class LiveScene extends Scene {
  dirty = false;
  legendNote = "";
  /// Each mod's report to Conch's chrome (ModIO.mods), by mod id.
  reports = new Map<string, () => Record<string, unknown>>();
  /// What a card's button does to a mod, by mod id (Player.act).
  acts = new Map<string, (action: string, target: string | null) => boolean>();
  /// The wall's epoch ms at scene time 0.
  private epoch = Date.now();

  /// `inSidebar`: the page shows a card for the mod (conch mod link's
  /// `shown`), so an edit that waits is asked about there.
  constructor(io: ModIO, ctl: Ctl, public look: Look, public isOn: (id: string) => boolean, public inSidebar: (id: string) => boolean) {
    super(io, ctl, themeOf(look));
  }

  on(id: string) {
    return this.isOn(id);
  }
  /// What didn't happen because a mod is off.
  note(text: string) {
    this.log(dim(`※ ${text}`), "");
  }
  /// The status bridge's OSC 7501: only while it's on.
  state(state: StatusRecord["state"], opt: { kind?: StatusRecord["kind"]; msg?: string } = {}) {
    if (this.on("conch-status-bridge")) super.state(state, opt);
  }

  /// Scene seconds `t` as epoch ms, for a report.
  wallAt(t: number) {
    return Math.round(this.epoch + t * 1000);
  }

  /// The status line command's output now.
  statusLine() {
    const status = this.look.statusLine ?? "";
    return status && this.dirty && !plain(status).trimEnd().endsWith("!") ? status + fg(YELLOW, "!") : status;
  }

  draw() {
    const ids = MODS.map((m) => m.id).filter((id) => this.on(id));
    // The chrome hears every mod that's on, each its own snapshot.
    this.io.mods?.(ids.flatMap((id) => {
      const r = this.reports.get(id)?.();
      return r ? [{ id, ...r }] : [];
    }), this.wallAt(this.clock));
    // Quiet prompt: on the Session card while that shows, not here.
    const quiet = this.on("conch-quiet") && this.inSidebar("conch-quiet");
    const legend = MODS.map((m, i) =>
      this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}${SHORT[i]}` : dim(`${i + 1}○${SHORT[i]}`),
    ).join(" ");
    const compact = MODS.map((m, i) => (this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}` : dim(`${i + 1}○`))).join(" ");
    const { text, screen } = renderLive({
      f: this.f, th: this.th, status: quiet ? "" : this.statusLine(),
      mode: MODE_LINE[this.look.mode] ?? "", hint: quiet ? "" : "(shift+tab to cycle)",
      legend: { text: ` ${legend}`, short: ` ${compact}`, right: this.legendNote || dim("1–9, 0 on/off · r replay · q quit") },
    }, this.io.cols(), this.io.rows());
    this.io.write(text);
    this.io.live(this.shown || null, screen);
  }
}

type LiveView = {
  f: Frame; th: Theme;
  status: string; mode: string; hint: string; legend: { text: string; short: string; right: string };
};

function renderLive(v: LiveView, cols: number, rows: number): { text: string; screen: string } {
  const { f, th } = v;
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const mid = middleRows(f, cols);
  const border = f.box ? f.box.border : th.border;
  // Under the prompt: this Mac's status line, the mode.
  const under = underRows(f, cols, v.status);
  if (!f.below.length && !f.ask && v.mode) under.push(fit(`  ${fg(th.mode, v.mode)} ${dim(v.hint)}`, cols));
  const bottom = [...promptPart(f, border, th.text, cols), ...under];
  // The demo's own row, not Claude Code's: which mods are on.
  const roomy = vlen(v.legend.text) + vlen(v.legend.right) + 3 <= cols;
  bottom.push(rowText({ text: roomy ? v.legend.text : v.legend.short, right: v.legend.right, bg: 234 }, cols));

  const room = Math.max(0, rows - bottom.length - mid.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, cols)).slice(-room);
  while (top.length < room) top.push("");
  const upper = [...top.map((l) => fit(l, cols)), ...mid];

  const all = [...upper, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box || f.ask ? -1 : upper.length + 1 - cut;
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

  /* -- 1 status bridge -- */
  const bridge = new StatusBridge(sc, () => ON("conch-status-bridge"));
  sc.onTool = (label) => bridge.tool(label);
  // Its report: the state, the turn's marks, the session.
  sc.reports.set("conch-status-bridge", () => ({
    state: bridge.s.state, kind: bridge.s.kind ?? null, detail: bridge.s.detail ?? null,
    title: sc.task, tool: sc.doing || null, since: sc.wallAt(bridge.s.since),
    session: LIVE_SESSION_ID, turns: bridge.turns, inTurn: bridge.inTurn, turnAt: sc.wallAt(bridge.turnAt),
    model: L.model, version: L.version,
  }));

  /* -- 2 @pane mentions -- */
  let tests = [
    `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`,
    `${fg(RED, "✗")} scrolls to the caret`,
    `  Expected: ${fg(GREEN, "0")}  Received: ${fg(RED, "-18")}`,
    dim("  at ui/test/minimap.test.js:88:29"),
    ` ${fg(GREEN, "11 pass")} ${fg(RED, "1 fail")}`,
  ];
  const bun = PANES[0];
  let mention: "none" | "typed" | "sent" = "none";
  let attached = 0;
  sc.reports.set("conch-pane-mentions", () => ({
    draft: mention === "typed" ? bun.name : null,
    attached: attached ? [{ pane: bun.name, desc: bun.desc, lines: attached }] : [],
    problem: null,
  }));

  /* -- 3 process dock -- */
  let proc: Proc | null = null;
  let isLogOpen = false;
  const procLog = ["$ bun run dev"];
  sc.reports.set("conch-process-dock", () => ({
    procs: proc ? [{
      id: proc.name, cmd: proc.command, port: proc.port ?? null, url: proc.port ? `http://localhost:${proc.port}/` : null, pid: proc.pid,
      status: proc.status, since: sc.wallAt(proc.startedAt), exitCode: null, signal: null, endedAt: null, isHandled: true,
    }] : [],
    log: proc && isLogOpen ? { id: proc.name, lines: [...procLog] } : null,
  }));
  sc.acts.set("conch-process-dock", (action) => {
    if (!proc) return false;
    const p = proc;
    if (action === "stop") p.status = "stopped";
    else if (action === "log") isLogOpen = !isLogOpen;
    else if (action === "forget" && p.status === "stopped") {
      proc = null;
      isLogOpen = false;
    } else if (action === "restart" || action === "start") {
      p.status = "starting";
      procLog.push("$ bun run dev");
      void sc.io.delay(900).then(() => {
        p.status = "ready";
        p.pid += 7;
        p.startedAt = sc.clock;
        procLog.push(...VITE);
        sc.draw();
      });
    } else return false;
    sc.draw();
    return true;
  });

  /* -- 4 collision guard -- */
  const other: Other = {
    title: "Tidy minimap scroll",
    session: "9d03a7e1",
    tool: "Edit",
    mins: 4,
    path: "~/code/conch/ui/src/minimap.js",
    summary: ["- const pad = 2;", "+ const pad = PAD_ROWS;"],
  };
  let collide: "watch" | "paused" | "allowed" = "watch";
  // Claude Code's ask dialog is up for it: the card says to answer there.
  let inTerminal = false;
  let allowedAt = -Infinity;
  // The person's answer from the card (Allow / Deny), else the scene's.
  let verdict: "allow" | "deny" | null = null;
  sc.reports.set("conch-collision-guard", () => ({
    pending: collide === "paused" ? { path: other.path, by: other.title, session: other.session, tool: other.tool, mins: other.mins, stat: diffstat(other), diff: [...other.summary], inTerminal } : null,
    last: collide === "allowed" ? { verdict: verdict ?? "allow", path: other.path, by: other.title, at: sc.wallAt(allowedAt) } : null,
  }));
  sc.acts.set("conch-collision-guard", (action) => {
    if (collide !== "paused" || inTerminal || (action !== "allow" && action !== "deny")) return false;
    verdict = action;
    collide = "allowed";
    allowedAt = sc.clock;
    sc.draw();
    return true;
  });

  /* -- 5 cache keeper -- */
  let ctx = 38;
  const TTL = 3600;
  let coldAt = TTL;
  let measured = false;
  const request = () => ((coldAt = sc.clock + TTL), (measured = true));
  sc.reports.set("conch-cache-keeper", () => ({
    ctx: { usedK: ctx, windowK: 200 },
    limits: [{ label: "Weekly", pct: 50, resets: "Fri" }],
    cache: measured ? { coldAt: sc.wallAt(coldAt), ttl: TTL } : null,
  }));

  /* -- 6 touch map -- */
  const files: Touch[] = [];
  const touch = (kind: TouchKind, path: string, note: string) => {
    if (ON("conch-touch-map")) touchFile(files, path, kind, note, sc.clock);
  };
  sc.reports.set("conch-touch-map", () => ({
    base: REPO, total: files.length,
    files: files.map((f) => ({ path: f.path, kinds: [...f.kinds], at: sc.wallAt(f.at), note: f.note, bash: f.bash, count: f.count })),
  }));

  /* -- 7 secret shield -- */
  let shieldBlocked = 0;
  const shieldEvents: { kind: "blocked" | "masked"; text: string; tool: string; at: number }[] = [];
  sc.reports.set("conch-secret-shield", () => ({
    blocked: shieldBlocked, masked: 0,
    events: shieldEvents.map((e) => ({ ...e, at: sc.wallAt(e.at) })),
  }));

  /* -- 8 detach -- */
  let agent: Agent | null = null;
  let isDetaching = false;
  sc.reports.set("conch-detach", () => ({
    agent: agent ? { id: agent.id, label: agent.label, status: agent.status, last: agent.lines.at(-1)?.text ?? null } : null,
    isStarting: isDetaching, problem: null,
  }));
  /// A Conch agent takes the conversation, and does the last of it.
  const detach = (label: string) => {
    sc.io.detach({ id: "ag-7f3", live: true, midTurn: true, turns: 4, mtime: Math.floor(Date.now() / 1000), meta: { cwd: "~/code/conch", label, runtime: "claude" } });
    return (agent = { id: "ag-7f3", label, status: "working", lines: [] } as Agent);
  };
  const finishAgent = async (a: Agent, wait: (ms: number) => Promise<void>) => {
    for (const l of AGENT_LINES) {
      await wait(700);
      a.lines.push(l);
      sc.draw();
    }
    a.status = "done";
    sc.draw();
  };
  sc.acts.set("conch-detach", (action) => {
    // `end` is /exit: playLive ends the scene once this says there is an agent.
    if (action === "end") return !!agent;
    if (action !== "detach" || agent || isDetaching) return false;
    isDetaching = true;
    sc.draw();
    void sc.io.delay(1200).then(() => {
      isDetaching = false;
      return finishAgent(detach(sc.task), (ms) => sc.io.delay(ms));
    });
    return true;
  });

  /* -- 10 auto handoff: off by itself until its switch or /handoff on -- */
  let handoffOff = HANDOFF_REST.isOff;
  let handoff: Record<string, unknown> = {};
  sc.reports.set("conch-handoff", () => ({ ...HANDOFF_REST, usedK: ctx, isOff: handoffOff, ...handoff }));
  sc.acts.set("conch-handoff", (action) => {
    if (action === "now") {
      if (handoff.phase) return false;
      const to = (next: Record<string, unknown>) => {
        handoff = next;
        sc.draw();
      };
      to({ phase: "writing" });
      void sc.io.delay(2500).then(() => to({ phase: "swapping" })).then(() => sc.io.delay(1500)).then(() => {
        ctx = 12;
        to({ count: 1, file: "20261222-120000-7d2f0c1e.md" });
      });
      return true;
    }
    if (action !== "on" && action !== "off") return false;
    handoffOff = action === "off";
    sc.draw();
    return true;
  });
  /* -- 12 chat view -- */
  sc.reports.set("conch-chat", () => ({ ...CHAT_REST }));

  /* -- 11 kit desk: one pin left on the design site; something to land once the fix is committed -- */
  type Job = Record<string, unknown>;
  let pins = DESK_REST.pins;
  let jobs: Job[] = [];
  let isUnlanded = false, unpushed = 0;
  const DESK_JOBS: Record<string, { name: string; note: string; done: () => void }> = {
    merge: { name: "minimap-fix", note: "rebasing onto main", done: () => ((isUnlanded = false), unpushed++) },
    push: { name: "conch", note: "", done: () => (unpushed = 0) },
    release: { name: "conch", note: "waiting for the workflow", done: () => {} },
  };
  sc.reports.set("conch-kit-desk", () => ({
    ...DESK_REST, jobs, isUnlanded, unpushed,
    actions: [isUnlanded ? "merge" : null, unpushed ? "push" : null, "release"].filter(Boolean),
    pins: pins.map((p) => ({ ...p, at: sc.wallAt(0) - 240_000 })),
  }));
  sc.acts.set("conch-kit-desk", (action, target) => {
    const kind = DESK_JOBS[action];
    if (kind) {
      const job: Job = { kind: action, name: kind.name, state: "running", note: kind.note, startedAt: sc.wallAt(sc.clock), finishedAt: null };
      jobs = [job, ...jobs];
      sc.draw();
      void sc.io.delay(3000).then(() => {
        kind.done();
        Object.assign(job, { state: "ok", note: "", finishedAt: sc.wallAt(sc.clock) + 3000 });
        sc.draw();
      });
      return true;
    }
    if (action !== "work" && action !== "dismiss") return false;
    pins = pins.map((p) => (p.id === target ? { ...p, isNew: false } : p));
    sc.draw();
    return true;
  });

  /* -- 13 subagents: one that looks for the same mistake elsewhere -- */
  let subs: Sub[] = [];
  let openTranscript: string | null = null;
  const said = new Map<string, { who: "you" | "agent"; text: string; tools: string[] }[]>();
  const saidOf = (id: string) => said.get(id) ?? (said.set(id, []), said.get(id)!);
  sc.reports.set("conch-subagents", () => ({
    agents: subs.map((a) => ({ ...a, startedAt: sc.wallAt(a.startedAt), endedAt: a.endedAt == null ? undefined : sc.wallAt(a.endedAt), lastAt: sc.wallAt(a.lastAt),
      steps: a.steps.map((x) => ({ ...x, at: sc.wallAt(x.at) })) })),
    transcript: openTranscript ? { id: openTranscript, rows: saidOf(openTranscript) } : null,
    problem: null,
  }));
  const subStart = (id: string, description: string, type: string, task: string) => {
    subs.push({ id, description, type, status: "running", startedAt: sc.clock, model: "claude-haiku-5-5", tokens: 9000, window: 200_000, task, steps: [], calls: 0, files: [], lastAt: sc.clock });
    saidOf(id).push({ who: "you", text: task, tools: [] });
    sc.draw();
  };
  const subRunning = (id: string) => subs.find((a) => a.id === id && a.status === "running");
  const subStep = (id: string, label: string) => {
    const a = subRunning(id);
    if (!a) return;
    a.steps.push({ at: sc.clock, label });
    a.calls++;
    a.tokens += 4200;
    a.lastAt = sc.clock;
    saidOf(id).push({ who: "agent", text: "", tools: [label] });
    sc.draw();
  };
  const subDone = (id: string, answer: string) => {
    const a = subRunning(id);
    if (!a) return;
    Object.assign(a, { status: "completed", answer, endedAt: sc.clock, lastAt: sc.clock });
    saidOf(id).push({ who: "agent", text: answer, tools: [] });
    sc.draw();
  };
  sc.acts.set("conch-subagents", (action, target) => {
    const [, id, text] = /^(\S+)(?: ([\s\S]+))?$/.exec(target ?? "") ?? [];
    const a = subs.find((x) => x.id === id);
    if (action === "clear") {
      subs = subs.filter((x) => x.status === "running");
      if (!subs.some((x) => x.id === openTranscript)) openTranscript = null;
    } else if (!a) return false;
    else if (action === "transcript") openTranscript = openTranscript === id ? null : id;
    else if (action === "stop" && a.status === "running") Object.assign(a, { status: "killed", endedAt: sc.clock });
    else if (action === "say" && text) {
      saidOf(id).push({ who: "you", text, tools: [] });
      if (a.status !== "running") {
        Object.assign(a, { status: "running", endedAt: undefined, answer: undefined, lastAt: sc.clock });
        void sc.io.delay(2500).then(() => subDone(id, "Checked that too: nothing else to change."));
      }
    } else return false;
    sc.draw();
    return true;
  });

  /* -- 14 quiet prompt: the status line it keeps out of the terminal -- */
  sc.reports.set("conch-quiet", () => ({ line: plain(sc.statusLine()) }));

  /// A prompt: what the mods clear on prompt.submit.
  const submitted = () => {
    allowedAt = -Infinity;
  };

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
  bridge.set({ state: "idle" });
  sc.draw();
  /* -- the prompt: @pane, or a plain description -- */
  const usedMention = ON("conch-pane-mentions");
  let first: string;
  if (usedMention) {
    await sc.type("fix the failing test in @pane:");
    // Claude Code's suggestion list just above the prompt, the mod's rows in it.
    sc.f.suggest = suggestRows(PANES, -1);
    sc.draw();
    await sc.wait(900);
    await sc.focus([1, 0], (i) => (sc.f.suggest = suggestRows(PANES, i)), 450);
    sc.f.suggest = [];
    first = sc.f.input = `fix the failing test in @pane:${bun.name} `;
    mention = "typed";
    sc.draw();
    await sc.wait(1200);
  } else {
    first = "fix the failing minimap test";
    await sc.type(first);
  }
  await sc.send();
  submitted();
  if (usedMention && ON("conch-pane-mentions")) {
    // The screen goes along as context; the card names it.
    mention = "sent";
    attached = tests.length;
  } else mention = "none";
  sc.start("Fix the failing minimap test");
  request();
  bridge.turn();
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
  ctx += 6;
  sc.out("Read 318 lines");
  sc.tool("Agent", "Look for other unclamped rows");
  const SUB = "a1f09c2e";
  subStart(SUB, "Look for other unclamped rows", "Explore", "Search ui/src for row math that can go negative above the first row, as minimap.js did. Report the files; change nothing.");
  sc.out("Running in the background");
  subStep(SUB, "Grep: Math.floor(");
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
    // Status bridge reads collision guard's pending edit: blocked on the person.
    bridge.set({ state: "blocked", kind: "question", detail: "collision · minimap.js waits for your Allow / Deny" });
    if (sc.inSidebar("conch-collision-guard")) {
      // Its card asks; the person allows.
      sc.draw();
      await sc.wait(2600);
    } else {
      // No card: Claude Code's ask dialog; Show diff puts it in the transcript.
      const Q = `minimap.js was changed by '${other.title}' 4m ago. Edit it anyway?`;
      inTerminal = true;
      await sc.ask("Collision", Q, ["Allow", "Deny", "Show diff"], [2]);
      sc.f.log.push(dim(`'${other.title}' changed ${other.path} ${other.mins}m ago (${diffstat(other)}):`), ...other.summary.map((l) => dim(`  ${l}`)), "");
      await sc.ask("Collision", Q, ["Allow", "Deny", "Show diff"], [0]);
      inTerminal = false;
    }
    collide = "allowed";
    allowedAt = sc.clock;
    sc.state("working");
    if (ON("conch-status-bridge")) sc.progress(3);
    bridge.set({ state: "working", kind: undefined, detail: "answered" });
  } else sc.note("collision guard off — nothing paused this edit; 'Tidy minimap scroll' changed this file 4m ago and isn't told");
  sc.diff("ui/src/minimap.js", [["-", 142, "this.firstRow = Math.floor(y / LINE) - pad;"], ["+", 142, "this.firstRow = Math.max(0, Math.floor(y / LINE) - pad);"]]);
  touch("edited", "ui/src/minimap.js", "+1 −1");
  sc.dirty = true;
  ctx += 2;
  subStep(SUB, "Read: scrollbar.js");

  /* -- check: the tests pane, or a rerun -- */
  if (usedMention && ON("conch-pane-mentions")) {
    await sc.wait(600);
    tests = [
      `${fg(VIOLET, "~/c/conch")} ${fg(BLUE, "main")} ❯ bun test --watch`, dim("[rerun] ui/src/minimap.js changed"),
      `${fg(GREEN, "✓")} scrolls to the caret`, ` ${fg(GREEN, "12 pass")} 0 fail`,
    ];
    sc.tool("Bash", `conch read --pane ${bun.id} | tail -2`);
    sc.out(fg(GREEN, "12 pass"), "0 fail");
  } else {
    sc.tool("Bash", "bun test ui/test/minimap.test.js");
    await sc.spin("Running", 900);
    ctx += 2;
    sc.out(fg(GREEN, "12 pass"), "0 fail");
  }

  /* -- the page: process dock -- */
  subStep(SUB, "Read: gutter.js");
  sc.tool("Bash", "bun run dev &");
  if (ON("conch-process-dock")) {
    // Taken over: a process the dock manages.
    const dev: Proc = (proc = { name: "dev", command: "bun run dev", status: "starting", pid: 48121, startedAt: sc.clock });
    await sc.spin("Running", 900);
    dev.status = "ready";
    await sc.spin("Running", 300);
    dev.port = 5173;
    await sc.spin("Running", 300);
    procLog.push(...VITE);
    sc.out(...takeoverText(dev, "http://localhost:5173/", VITE));
  } else {
    sc.out("Running in the background (shell 1)");
    sc.tool("Bash", "sleep 5 && curl -sI localhost:5173 | head -1");
    await sc.spin("Running", 1500);
    sc.out("HTTP/1.1 200 OK");
    sc.note("process dock off — the server is this turn's background job: it dies with the session, no ready match (Claude slept 5s)");
  }
  sc.tool("Fetch", "http://localhost:5173/");
  await sc.spin("Fetching", 600);
  ctx += 2;
  sc.out("200 OK · <title>Conch</title>");
  subDone(SUB, "No other file does: scrollbar.js and gutter.js clamp at 0 already.");
  sc.say("Fixed (firstRow clamped at 0); 12/12 pass and the page loads.");
  sc.finish("Fixed the minimap test");
  bridge.done("Fixed (firstRow clamped at 0); 12/12 pass and the page loads.");
  if (ON("conch-status-bridge")) {
    sc.progress(0);
    sc.notify("Claude is done: fixed the minimap test — 12/12 pass");
  } else sc.note("status bridge off — the tab and Sessions guess from the screen; no done ring, no progress");
  await sc.wait(1400);

  /* -- commit: kit guard -- */
  await sc.type("commit it and push the dev image");
  await sc.send();
  submitted();
  attached = 0;
  sc.start("Commit and push the dev image");
  bridge.turn();
  await sc.spin("Thinking", 900);
  const MSG = "fix(minimap): clamp firstRow at 0";
  const JJ = `jj commit -m "${MSG}"`;
  const git = `git commit -am "${MSG}"`;
  if (ON("conch-kit-guard")) {
    sc.denied(git, KIT_DENY);
  } else if (L.kitHooks) {
    sc.denied(git, "PreToolUse:Bash hook error: [kit hook guard]: git writes bypass jj in a jj repo — use jj commit");
    sc.note("kit guard off — settings.json's own kit hook still denied it (a kit process per tool call)");
  } else {
    sc.tool("Bash", git);
    sc.out("[main 7d2f61b] fix(minimap): clamp firstRow at 0", " 1 file changed, 1 insertion(+), 1 deletion(-)");
    sc.note("kit guard off — git wrote behind jj's back in a jj repo");
  }
  if (ON("conch-kit-guard") || L.kitHooks) {
    // Claude reads the deny and runs the jj command itself.
    sc.tool("Bash", JJ);
    await sc.spin("Running", 600);
    sc.out("Parent commit (@-): kxryzmor 7d2f61b0 fix(minimap): clamp firstRow at 0");
  }
  sc.dirty = false;
  isUnlanded = true;

  /* -- push: secret shield -- */
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 700);
  sc.out("Login Succeeded");
  if (ON("conch-secret-shield")) {
    // A file of credentials, printed: denied before it runs.
    const reason = "`cat ~/.docker/config.json` prints a file of credentials";
    sc.denied("cat ~/.docker/config.json", shieldDeny(reason));
    shieldBlocked++;
    shieldEvents.push({ kind: "blocked", text: "Blocked `cat ~/.docker/config.json`: it prints a file of credentials", tool: "Bash", at: sc.clock });
    sc.draw();
    await sc.wait(1600);
  } else {
    sc.tool("Bash", "cat ~/.docker/config.json");
    // A made-up value: base64 of "hutson:ghp_demo_not_a_real_token_000".
    sc.out("{", '  "auths": { "ghcr.io": { "auth": "aHV0c29uOmdocF9kZW1vX25vdF9hX3JlYWxfdG9rZW5fMDAw" } }', "}");
    sc.note("secret shield off — the ghcr credential (a fake one here) is now in the transcript and Claude's context");
  }
  ctx += 1;
  sc.say("Committed as kxryzmor and logged in to ghcr. The push of conch:dev takes a few minutes.");
  sc.finish("Committed; pushing conch:dev next");
  bridge.done("Committed as kxryzmor and logged in to ghcr. The push of conch:dev takes a few minutes.");

  /* -- the rest of it in a detached agent -- */
  await sc.wait(400);
  if (agent || isDetaching) {
    // Detach was pressed on the card already.
  } else if (ON("conch-detach")) {
    await sc.type("/detach", 80);
    sc.f.below = [fg(BLUE, `  ❯ /detach   Hand this conversation to a detached Conch agent that keeps working after you quit`)];
    sc.draw();
    await sc.wait(900);
    sc.f.below = [];
    await sc.send();
    submitted();
    sc.f.log.pop();
    await sc.spin("Detaching", 800);
    const label = oneLine(first, 60);
    const ag = detach(label);
    sc.out(...detachText("ag-7f3", label));
    sc.state("done", { msg: "Detached to Conch agent ag-7f3" });
    await finishAgent(ag, (ms) => sc.wait(ms));
  } else {
    await sc.type("/detach", 80);
    await sc.send();
    submitted();
    sc.f.log.pop();
    sc.out(fg(RED, "Unknown slash command: detach"));
    sc.note("detach off — quitting now stops the push; it runs here or not at all");
    sc.start("Push the dev image");
    bridge.turn();
    sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
    await sc.spin("Pushing", 1500);
    sc.out("dev: digest: sha256:4f1c9a…e902");
    sc.say("Committed and pushed conch:dev.");
    sc.finish("Pushed conch:dev");
    bridge.done("Committed and pushed conch:dev.");
  }

  /* -- idle: the cache's countdown -- */
  if (ON("conch-cache-keeper")) {
    request();
    sc.log(dim("  (idle — fast-forward)"), "");
    sc.warp = 400;
    while (coldAt - sc.clock > 600 && ON("conch-cache-keeper")) await sc.wait(250);
    sc.warp = 40;
    while (coldAt - sc.clock > 300 && ON("conch-cache-keeper")) await sc.wait(250);
    sc.warp = 1;
  } else sc.note(`cache keeper off — no meter; idle past the hour and the next prompt re-reads all ${ctx}k of context uncached`);
}

/// The live session's id, as status bridge reports it.
const LIVE_SESSION_ID = "3f9c2a1e";

/// `claude mods live` (or `claude mod live`).
export const isLiveCommand = (line: string) => /^claude mods? live$/.test(line.trim().replace(/\s+/g, " "));

/// Plays the live session until q; 1–9 and 0 call `toggle` (and the screen
/// follows), r replays it from the start.
export function playLive(
  io: ModIO, look: Look, on: (n: number) => boolean, toggle: (n: number) => void, inSidebar: (id: string) => boolean = () => false,
): Player {
  const ctl: Ctl = { stop: false, skip: false, records: [] };
  let scene: LiveScene | null = null;
  let ended: (() => void) | null = null;
  let replay = false;
  const isOn = (id: string) => on(MODS.findIndex((m) => m.id === id) + 1);

  const key = (ch: string) => {
    const n = digit(ch);
    if (n) {
      toggle(n);
      if (scene) {
        const m = MODS[n - 1];
        scene.legendNote = `${m.name} ${on(n) ? fg(GREEN, "on") : dim("off")}`;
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
        scene = new LiveScene(io, ctl, look, isOn, inSidebar);
        try {
          await liveScene(scene);
        } catch (e) {
          if (e !== SKIP) throw e;
          continue;
        }
        scene.ticking = false;
        scene.legendNote = dim("done · 1–9, 0 on/off · r replay · q quit");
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
  const act = (mod: string, action: string, target: string | null = null) => {
    const fn = scene?.acts.get(mod);
    const took = !!fn && isOn(mod) && fn(action, target);
    if (took && mod === "conch-detach" && action === "end") key("q");
    return took;
  };
  return { key, redraw: () => scene?.draw(), done: run(), act };
}

/// Handoff's report on a 200k window: it does nothing by itself until turned on.
const HANDOFF_REST = {
  phase: "watching", isOff: true, blocked: null, usedK: 0, windowK: 200, startK: 120, latestK: 150, count: 0, held: 0, putOff: null, file: null, keepDays: 14,
};

/// kit desk's report with one pin open and nothing to land or push.
const DESK_REST = {
  repo: "conch", worktree: null, isUnlanded: false, unpushed: 0, actions: ["release"],
  pins: [{ id: "fa258b", page: "/app/", target: "Editor", text: "the caret should be the accent color", at: 0, isNew: true }],
  jobs: [] as Record<string, unknown>[], failed: [], problem: null,
};

/// The chat view's report while no chat is open.
const CHAT_REST = { v: 1, session: "7d2f0c1e-demo", cwd: "~/code/conch", state: "idle", waitingFor: null, open: false };

/// What the mods that are on report at rest, before a session gives them
/// anything to say (the demo shell's `claude mods`, a mod just turned on):
/// status bridge idle, nothing denied, the shield clean, the account's limits with a cold cache, nothing docked,
/// touched, paused, attached or detached. `on` says which mods are on.
export function idleReports(on: (id: string) => boolean, now = Date.now()): ModReport[] {
  const at: Record<string, Record<string, unknown>> = {
    "conch-status-bridge": {
      state: "idle", kind: null, detail: null, title: "Claude Code", tool: null, since: now,
      session: LIVE_SESSION_ID, turns: 0, inTurn: false, turnAt: now, model: SNAPSHOT.model, version: SNAPSHOT.version,
    },
    "conch-pane-mentions": { draft: null, attached: [], problem: null },
    "conch-process-dock": { procs: [], log: null },
    "conch-collision-guard": { pending: null, last: null },
    "conch-cache-keeper": { ctx: { usedK: 0, windowK: 200 }, limits: [{ label: "Weekly", pct: 50, resets: "Fri" }], cache: null },
    "conch-touch-map": { base: REPO, total: 0, files: [] },
    "conch-secret-shield": { blocked: 0, masked: 0, events: [] },
    "conch-detach": { agent: null, isStarting: false, problem: null },
    "conch-handoff": { ...HANDOFF_REST },
    "conch-kit-desk": {
      ...DESK_REST, pins: DESK_REST.pins.map((p) => ({ ...p, at: now - 240_000 })),
      jobs: [{ kind: "verify", name: "main @ 7d2f61b0", state: "ok", note: "", startedAt: now - 1500_000, finishedAt: now - 1310_000 }],
    },
    "conch-chat": { ...CHAT_REST },
    "conch-subagents": { agents: [], transcript: null, problem: null },
    "conch-quiet": { line: SNAPSHOT.statusLine ? plain(SNAPSHOT.statusLine) : "" },
  };
  // kit guard has no card: it reports nothing.
  return MODS.filter((m) => on(m.id) && at[m.id]).map((m) => ({ id: m.id, ...at[m.id] }));
}
