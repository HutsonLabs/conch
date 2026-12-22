// Claude Code mods in the clickable app's demo shell (app/demo.ts): the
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
//   - the mod's pane ($.ui.open, titled as the mod titles it: the engine
//     shows that as the pane's tab), in the engine's chrome, not the mod's:
//     a single rule on its left and a top row with ✕ that lists the open
//     panes as tabs ("│ Turn timeline   Touched   kit guard   ✕"; a lone
//     pane's row has no title), no foot row, no key hint. Docked, it runs
//     from the top down to the prompt, the transcript's column (and the
//     bands above the prompt) beside it, and the prompt full width under
//     both. Where it goes is the engine's call, by the terminal's width
//     (seat()): docked from 110 columns (DOCK_ASKED) for a pane the person
//     opened, from 144 (DOCK_UNASKED) for one the mod opened unasked (110
//     once the person has opened it). Below that, a pane the person opened
//     is a box above the prompt; one opened unasked isn't placed at all, and
//     the mod's band carries the news. Unasked, on the mod's own events:
//     status bridge's Turn timeline when a turn starts, process dock's when
//     it takes a job over, touch map's at the first touched file, kit
//     guard's on a deny, collision guard's on a pause (under 144 columns,
//     where it can't be placed, collision guard asks with Claude Code's own
//     ask dialog instead, whose Show diff opens the pane as the person's
//     ask). Asked: @pane mentions' preview (the person sent a prompt with an
//     @pane), detach's follow pane (their /detach), and each mod's command
//     (/cache-keeper, /touched, /secret-shield, …);
//   - the mod's band above the prompt (a `ui.render` hook on `AbovePrompt`:
//     rows, a Box backgroundColor tinting one, Buttons drawn "[ Label ]";
//     the engine's [-] at the end of the first row): a status band, a
//     mention chip, a process chip row with buttons, an amber row and a row
//     of buttons, a meter row, a slim summary, two red rows, an agent row
//     with buttons, a banner that folds and a deny row; with several mods
//     on, their rows stack in plugin-name order. @pane's autocomplete is
//     Claude Code's own suggestion list, drawn just above the prompt's top
//     rule, which the mod adds rows to;
//   - toasts ($.ui.toast), the engine's ask dialog ($.ui.ask) in place of
//     the prompt, and a deny as Claude Code shows it ("Not run · permission
//     denied" and the mod's reason, an Edit's as "Error: …");
//   - each mod's status line entry ($.ui.status) as a row of its own under
//     the prompt, "  ⚠ conch-process-dock: ● http.server :8765";
//   - no ⌘ keys anywhere: a terminal never receives them.
//
// The mods tell Conch things with the `conch` CLI (`conch status working`,
// `conch read`, `conch agent run`); the scene makes the same marks for real,
// through ModIO, as the tty sequences Conch reads: OSC 0 titles, OSC 9;4 tab
// progress, OSC 9 messages and BEL marking the tab, OSC 7501 program status
// (pty://status); a detached agent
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
  /// What each mod that's on reports to Conch's chrome now (the Claude
  /// button and the card sidebar, ui/src/claudeModsBar.js): the whole set,
  /// one per mod, each the snapshot a mod sends through
  /// `conch mod link` (claude-mods/shared/sidebar.ts); `now` is the session's clock as epoch ms
  /// (a scene's fast-forward runs it ahead of the wall's). Optional: only
  /// the live session and the demo backend's own idle reports use it.
  mods?(reports: ModReport[], now: number): void;
};

/// One mod's report to Conch's chrome: `id` its plugin name, the rest its
/// own snapshot (ui/src/claudeModsModel.js reads each shape). Times are
/// epoch ms.
export type ModReport = { id: string } & Record<string, unknown>;

/// The mods, as they ship with Conch (claude-mods/, the `conch` plugin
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
  ["conch-kit-guard", "what kit's guard says (no git writes in a jj repo), with the jj command, and a SessionStart banner"],
  ["conch-handoff", "a long conversation carries on in a fresh chat by itself, with a saved handoff and its subagents"],
  ["conch-kit-desk", "kit trace pins with Work on this, landings and runs as they go, long replies folded in place"],
  ["conch-chat", "the session as a chat in Conch's own window, the terminal one click away"],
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
const mmss = (s: number) => `${Math.floor(Math.max(0, s) / 60)}:${String(Math.floor(Math.max(0, s) % 60)).padStart(2, "0")}`;
/// The mods' clip (look.ts): cut to `max` with an ellipsis.
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text);
/// The mods' oneLine (shared/conch.ts).
const oneLine = (text: string, max: number) => clip(text.replace(/\s+/g, " ").trim(), max);
const base = (path: string) => path.split("/").pop() ?? path;

/// A button as a mod draws one in its AbovePrompt row; the focused one filled.
const btn = (label: string, on = false, color = BLUE) =>
  on ? `${bgc(color)}${ESC}38;5;16m${ESC}1m[ ${label} ]${R}` : `${fg(GRAY, "[")} ${label} ${fg(GRAY, "]")}`;
/// A chip: a filled tag.
const chip = (label: string, bg = 237, col = WHITE) => `${bgc(bg)}${ESC}38;5;${col}m ${label} ${R}`;

/* ---- a frame ---- */

/// A row above the prompt: text, or text with a right-aligned part (dropped
/// when there's no room), a shorter text for narrow panes, and a background
/// across the whole width; or a row the mod lays out itself for the width
/// it's given (its bodyColumns).
type Row = string | { text: string; right?: string; short?: string; bg?: Color } | ((w: number) => string);

/// The mod's pane ($.ui.open): its title (the engine's tab), the rows the
/// mod draws (the latest when `tail`; `foot` kept at the bottom, a flexGrow
/// above it), and `asked`: the person opened it (a command, a prompt, a
/// press) rather than the mod on its own, which is what decides where Claude
/// Code seats it (seat()).
type PaneView = { title: string; rows: string[]; foot?: string[]; tail?: boolean; asked?: boolean };

type Toast = { lines: string[]; color: Color; shift: number; fade: boolean };

type Frame = {
  log: string[];
  spin: string | null;
  /// The AbovePrompt treatment.
  above: Row[];
  toast: Toast | null;
  input: string;
  placeholder: string | null;
  /// Claude Code's own dialog with a rounded frame (the permission prompt).
  box: { lines: string[]; border: Color } | null;
  /// Claude Code's ask dialog ($.ui.ask): under the prompt's top rule, in
  /// place of the bands and the input.
  ask: string[] | null;
  /// Claude Code's suggestion list for an @-mention, just above the prompt.
  suggest: string[];
  /// A slash command's list, under the prompt.
  below: string[];
  /// The status line entries ($.ui.status), by plugin, a row each.
  entries: Map<string, string>;
  hint: string | null;
  pane: PaneView | null;
  accent: number;
};

/// The engine's own mark at the end of the bands' first row.
const COLLAPSE = "[-]";

/// The bands above the prompt in `w` columns, the engine's [-] on the first.
function bandRows(rows: Row[], w: number): string[] {
  return rows.map((r, i) => (i === 0 && w >= 30 ? rowText(r, w - 4) + " " + dim(COLLAPSE) : rowText(r, w)));
}

/// A status line entry as Claude Code draws it, a row of its own.
const entryRow = (plugin: string, text: string) => `  ${fg(YELLOW, "⚠")} ${dim(plugin + ":")} ${text}`;

function rowText(r: Row, w: number): string {
  if (typeof r === "function") return fit(r(w), w);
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
  const foot = (p.foot ?? []).slice(0, h);
  const room = h - foot.length;
  const rows = p.tail && p.rows.length > room ? p.rows.slice(-room) : p.rows.slice(0, room);
  while (rows.length < room) rows.push("");
  return [...rows, ...foot];
}
/// A pane's height when it's as tall as it is (inline).
const paneHeight = (p: PaneView) => p.rows.length + (p.foot?.length ?? 0);

/// Docked beside the transcript (`w` columns with the rule, `h` rows): the
/// engine's left rule, its top row, and the shown pane's body.
function dockColumn(panes: PaneView[], active: number, w: number, h: number): string[] {
  const rule = fg(GRAY, "│");
  const p = panes[active];
  return [" " + tabRow(panes, active, w - 2), ...bodyRows(p, Math.max(0, h - 1))].slice(0, h).map((r) => rule + fit(r, w - 1));
}

/// Inline above the prompt (a pane the person opened, too narrow to dock):
/// the engine's rounded border with ✕ in its top edge, the tab row while
/// there's more than one, the body as tall as it is (up to `maxH` rows).
function inlineBox(panes: PaneView[], active: number, cols: number, maxH: number): string[] {
  const p = panes[active];
  const tabs = panes.length > 1;
  const room = Math.max(1, maxH - 2 - (tabs ? 1 : 0));
  const body = bodyRows(p, Math.min(room, Math.max(1, paneHeight(p))));
  const side = (s: string) => fg(GRAY, "│") + " " + fit(s, cols - 4) + " " + fg(GRAY, "│");
  return [
    fg(GRAY, "╭" + "─".repeat(cols - 6)) + dim(" ✕ ") + fg(GRAY, "─╮"),
    ...(tabs ? [side(tabsText(panes, active, cols - 4))] : []),
    ...body.map(side),
    fg(GRAY, "╰" + "─".repeat(cols - 2) + "╯"),
  ];
}

/// The dock's width at `cols` columns, its rule included: what the
/// transcript's 55% leaves (Claude Code 2.1.353 at 180 columns: 99 and 81).
const dockWidth = (cols: number) => cols - Math.round(cols * 0.55);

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

/// The rows between the transcript and the prompt, in the transcript's `w`
/// columns: the spinner, a toast, an inline pane, the mods' bands, and the
/// @-mention suggestions (else a blank row) above the prompt's rule. An ask
/// dialog takes the bands' place (the mods draw none under one).
function middleRows(f: Frame, above: Row[], inline: string[], w: number): string[] {
  const mid: string[] = [];
  if (f.spin) mid.push(fit(f.spin, w));
  if (f.toast) mid.push(...toastRows(f.toast, w));
  mid.push(...inline);
  if (!f.ask) mid.push(...bandRows(above, w));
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

/// Under the prompt: a slash command's list, else the status line entries
/// (a row each), else "? for shortcuts".
function underRows(f: Frame, cols: number, lead: string[] = [], always = false): string[] {
  if (f.ask) return [];
  if (f.below.length) return f.below.map((l) => fit(l, cols));
  const entries = [...f.entries].map(([id, t]) => fit(entryRow(id, t), cols));
  const rows = [...lead.map((l) => fit(l, cols)), ...entries];
  return rows.length || always ? rows : [fit(dim("  ? for shortcuts"), cols)];
}

function render(f: Frame, cols: number, rows: number): { text: string; screen: string } {
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const where = f.pane ? seat(!!f.pane.asked, cols) : null;
  const beside = where === "dock";
  const paneW = beside ? dockWidth(cols) : 0;
  const W = cols - paneW;

  const inline = where === "inline" ? inlineBox([f.pane!], 0, cols, Math.floor(rows * 0.4)) : [];
  const mid = middleRows(f, f.above, inline, W);
  const border = f.box ? f.box.border : f.accent === ORANGE ? GRAY : f.accent;
  const bottom = [...promptPart(f, border, WHITE, cols), ...underRows(f, cols)];
  if (f.hint) bottom.push(fit(f.hint, cols));

  const room = Math.max(0, rows - bottom.length - mid.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const left = [...top, ...mid];
  const side = beside && left.length >= 2 ? dockColumn([f.pane!], 0, paneW, left.length) : null;
  const upper = left.map((l, r) => (side ? fit(l, W) + side[r] : fit(l, cols)));

  const all = [...upper, ...bottom];
  const cut = Math.max(0, all.length - rows);
  const out = all.slice(cut);
  const cursorRow = f.box || f.ask || f.hint ? -1 : upper.length + 1 - cut;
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
    log: [], spin: null, above: [], toast: null, input: "", placeholder: null, box: null, ask: null, suggest: [], below: [],
    entries: new Map(), hint: null, pane: null, accent: ORANGE,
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
  /// An edit a mod's hook denied: the tool's row, and its reason as an error.
  errored(reason: string) {
    this.out(fg(this.th.err, "Error: " + reason));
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
  /// A mod's status line entry ($.ui.status); undefined clears it.
  entry(plugin: string, text: string | undefined) {
    if (text === undefined) this.f.entries.delete(plugin);
    else this.f.entries.set(plugin, text);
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

/* ---- what each mod draws, after its hooks/register.tsx ---- */

// The band tints of the mods' look.ts (BAND), as xterm-256 indices.
const BAND = { quiet: 235, amber: 94, amberRow: 58, red: 52, green: 22, blue: 24 } as const;
/// ▰▱ cells for a percentage (cache keeper's bar()).
const cells = (pct: number, n: number) => {
  const on = Math.max(0, Math.min(n, Math.round((pct / 100) * n)));
  return "▰".repeat(on) + "▱".repeat(n - on);
};
/// A row a mod lays out on its band's background: `left`, and `right` at the
/// far end where there's room.
const spread = (left: string, right: string, w: number, bg: Color) => {
  const gap = w - vlen(left) - vlen(right);
  return fit(gap >= 1 ? left + " ".repeat(gap) + right : left, w, bg);
};

/* -- 1 status bridge -- */

type BridgeState = StatusRecord["state"];
type Bridge = { state: BridgeState; kind?: "permission" | "question"; detail?: string; since: number };
const BRIDGE: Record<BridgeState, { glyph: string; ink: Color; band: Color; tab: string }> = {
  idle: { glyph: "○", ink: GRAY, band: BAND.quiet, tab: "tab ✳" },
  working: { glyph: "●", ink: YELLOW, band: "#2e2a14", tab: "tab ◐" },
  blocked: { glyph: "◆", ink: ORANGE, band: "#3a2510", tab: "tab marked" },
  done: { glyph: "✓", ink: GREEN, band: "#16301a", tab: "tab ✳ · notified" },
  error: { glyph: "✗", ink: RED, band: "#3a1616", tab: "tab ✗" },
};
const stateWord = (s: Bridge) => (s.state === "blocked" && s.kind ? `blocked · ${s.kind}` : s.state);

/// The bridge's state, its Turn timeline and its band, as its hooks keep
/// them: turn.start → working, each tool call → working · <tool>, a
/// permission prompt → blocked · permission, collision guard's pause →
/// blocked · question, turn.complete → done · <the answer's first line>. It
/// marks the timeline on each new state, and pins `conch ● working` on the
/// status line.
class StatusBridge {
  s: Bridge = { state: "idle", since: 0 };
  marks: { at: number; state: BridgeState; label: string; word: string }[] = [];
  turnAt = 0;
  inTurn = false;
  open = false;
  /// Turns this session (the live session's report counts them).
  turns = 0;
  private key = "idle/";
  constructor(private sc: Scene, private live = () => true) {}
  set(next: Partial<Bridge>) {
    if (!this.live()) return;
    this.s = { ...this.s, ...next };
    const key = `${this.s.state}/${this.s.kind ?? ""}`;
    if (key !== this.key) {
      this.key = key;
      const word = stateWord(this.s);
      if (this.inTurn || this.s.state !== "idle")
        this.marks.push({ at: this.sc.clock, state: this.s.state, word, label: this.s.detail ? `${word} · ${oneLine(this.s.detail, 60)}` : word });
    }
    this.sc.entry("conch-status-bridge", `conch ${BRIDGE[this.s.state].glyph} ${stateWord(this.s)}`);
    this.sc.draw();
  }
  /// turn.start: working, a fresh timeline, the pane opened unasked.
  turn() {
    if (!this.live()) return;
    this.inTurn = true;
    this.turns++;
    this.turnAt = this.sc.clock;
    this.marks = [];
    this.set({ state: "working", kind: undefined, detail: undefined, since: this.sc.clock });
    this.open = true;
  }
  tool(label: string) {
    if (this.inTurn) this.set({ state: "working", kind: undefined, detail: label });
  }
  /// The engine waits on a permission prompt; then it's busy again (the
  /// detail stays what the wait made it).
  permission() {
    this.set({ state: "blocked", kind: "permission", detail: `${this.s.detail ?? "a tool"} needs permission` });
  }
  busy() {
    if (this.s.state === "blocked") this.set({ state: "working", kind: undefined });
  }
  done(answer: string) {
    this.inTurn = false;
    this.set({ state: "done", kind: undefined, detail: oneLine(answer, 120) });
  }
  band(): Row[] {
    const s = this.s;
    if (s.state === "idle" || !this.live()) return [];
    const now = this.sc.clock;
    return [
      (w) => {
        const L = BRIDGE[s.state];
        const room = Math.max(20, w - 2);
        const clock = s.state === "working" || s.state === "blocked" ? ` · ${mmss(now - s.since)}` : "";
        const right = `Conch: ${L.tab} · notch · Sessions`;
        const word = stateWord(s);
        const detail = s.detail === undefined ? "" : ` · ${s.detail}`;
        const showRight = room - right.length - 4 >= word.length + clock.length + 24;
        const cut = room - 3 - word.length - clock.length - (showRight ? right.length + 2 : 0);
        const left = fg(L.ink, `▌${L.glyph} `) + `${ESC}1m` + fg(L.ink, word) + clip(detail, Math.max(0, cut)) + dim(clock);
        return spread(left, showRight ? dim(right + " ") : "", w, L.band);
      },
    ];
  }
  pane(): PaneView | null {
    if (!this.open || !this.live()) return null;
    const L = BRIDGE[this.s.state];
    return {
      title: "Turn timeline",
      rows: [
        dim("mirrored to Conch as it happens"),
        ...this.marks.flatMap((m) => [
          `${dim(mmss(m.at - this.turnAt))} ${fg(BRIDGE[m.state].ink, BRIDGE[m.state].glyph)} ${clip(m.label, 66)}`,
          dim(`     ⇢ 7501 ${m.word}`),
        ]),
      ],
      foot: [`${fg(L.ink, L.glyph)} ${stateWord(this.s)}${dim("  ·  /timeline · conch-status-bridge")}`],
      tail: true,
    };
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
/// The chip while the mention is typed, and after the prompt is sent.
const draftChip = (name: string) => `${chip("⧉ pane:" + name, BAND.blue)} ${dim("attached on send · ⌫ removes")}`;
const sentChip = (name: string, lines: number) =>
  `${chip("⧉ pane:" + name, BAND.green)}${dim(` ${lines} lines`)} ${dim(`attached · @pane:${name} attaches it again`)}`;
/// The preview: the person sent the prompt, so it's asked (placed at any width).
const previewPane = (p: MentionPane, screen: string[]): PaneView => ({
  title: `pane:${p.name} · attached`,
  asked: true,
  rows: [`${dim(p.desc)} ${btn("Refresh")}`, ...screen, dim(`conch read · live · ${screen.length} lines`)],
});

/* -- 3 process dock -- */

type Proc = { name: string; command: string; status: "starting" | "ready" | "stopped"; port?: number; pid: number; startedAt: number };
// DEFAULT_READY (dock.ts) as the pane's foot clips it to 24.
const READY_CLIPPED = "(ready|listening|starte…";
const procLabel = (p: Proc) => (p.port === undefined ? p.name : `${p.name} :${p.port}`);
const dockEntry = (p: Proc) => (p.status === "ready" ? `● ${procLabel(p)}` : p.status === "stopped" ? `○ ${p.name} stopped` : `◌ ${p.name} starting`);
const dockChipRow = (p: Proc, now: number, focus = -1): Row =>
  `${p.status === "ready" ? chip(`● ${procLabel(p)} ready`, BAND.green, 120) : p.status === "stopped" ? chip(`○ ${procLabel(p)} stopped`) : chip(`◌ ${procLabel(p)} starting…`, BAND.amberRow, 229)} ` +
  `${btn("Restart", focus === 0)} ${btn("Stop", focus === 1, RED)} ${dim(`pid ${p.pid} · up ${mmss(now - p.startedAt)}`)}`;
const dockPane = (p: Proc, log: string[]): PaneView => ({
  title: clip(`${p.name} · ${p.command}`, 60),
  rows: [
    dim(`$ ${p.command}`),
    ...log,
    (p.status === "ready"
      ? `${fg(GREEN, `✓ ready${p.port === undefined ? "" : ` · :${p.port}`}`)}${dim(` · matched /${READY_CLIPPED}/`)}`
      : `${fg(YELLOW, "◌ starting")}${dim(` · waiting for /${READY_CLIPPED}/`)}`) + ` ${btn("Restart")} ${btn("Stop")}`,
  ],
});
/// What the Bash call returns once the dock took it over (it waits for the
/// ready line first, up to 8s).
const takeoverText = (p: Proc, url: string, first: string[]) => [
  `conch-process-dock: started as the managed process "${p.name}" (${p.name} is ${p.status} at ${url}), not a shell job; ` +
    `its log is kept by the dock. Use dock_log / dock_wait / dock_stop with name "${p.name}".`,
  "--- first output ---",
  ...first,
];

/* -- 4 collision guard -- */

type Other = { title: string; session: string; tool: string; mins: number; path: string; summary: string[] };
const diffstat = (o: Other) => `+${o.summary.filter((r) => r.startsWith("+ ")).length} −${o.summary.filter((r) => r.startsWith("- ")).length}`;
/// The amber row and its buttons while an edit waits on the person.
const collisionBand = (o: Other, focus = -1): Row[] => [
  (w) => {
    const room = Math.max(20, w - 2);
    const stat = diffstat(o);
    const wide = room > 100;
    const file = wide ? o.path : base(o.path);
    const words = `${wide ? "was edited by" : "edited by"} '${o.title}' ${o.mins}m ago`;
    const left =
      `${ESC}1m${fg(229, ` ⚠ ${clip(file, Math.max(12, room - words.length - stat.length - 8))}`)}` +
      fg(230, ` ${clip(words, room - file.length - stat.length - 8)}`);
    return spread(left, fg(223, `${stat} `), w, BAND.amber);
  },
  (w) =>
    fit(
      `  ${btn("Allow", focus === 0, YELLOW)} ${btn("Deny", focus === 1, YELLOW)} ${btn("Show diff", focus === 2, YELLOW)}` +
        (w - 2 > 80 ? " " + fg(223, "edit anyway · leave it to them · their change →") : ""),
      w,
      BAND.amberRow,
    ),
];
/// What became of it, for 20s or until the next prompt.
const decisionBand = (verdict: "allow" | "deny", o: Other): Row => (w) => {
  const room = Math.max(20, w - 2);
  const file = room > 90 ? o.path : base(o.path);
  const text = verdict === "deny" ? `Denied — left ${file} to '${o.title}'` : `Allowed — edited ${file} over '${o.title}''s change`;
  return fit(`${fg(verdict === "deny" ? RED : GREEN, verdict === "deny" ? " ✗ " : " ✓ ")}${fg(verdict === "deny" ? 224 : 230, clip(text, room - 4))}`, w, verdict === "deny" ? BAND.red : BAND.green);
};
const collisionPane = (o: Other, focus: number, asked: boolean, th: Theme): PaneView => ({
  title: `Their diff · ${base(o.path)}`,
  asked,
  rows: [
    bold(o.title),
    dim(`session ${o.session} · ${o.tool} · ${o.mins}m ago`),
    dim(`${o.path} · ${diffstat(o)}`),
    "",
    ...o.summary.map((l) => (l.startsWith("+ ") ? `${bgc(th.addBg)}${l}${R}` : l.startsWith("- ") ? `${bgc(th.delBg)}${l}${R}` : l)),
    "",
    `${btn("Allow the edit", focus === 0, YELLOW)} ${btn("Deny", focus === 1, YELLOW)}`,
  ],
});
const collisionDeny = (o: Other) =>
  `conch-collision-guard: the person declined this edit. ${o.path} was changed ${o.mins}m ago by another session ` +
  `('${o.title}', ${o.tool}). Re-read the file before changing it, and check with the person whether the two sessions should both be editing it.`;

/* -- 5 cache keeper -- */

/// The time left: m:ss under ten minutes, whole minutes under the hour, then h:mm.
const cacheCountdown = (secs: number) => {
  const s = Math.max(0, Math.ceil(secs));
  return s < 600 ? mmss(s) : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}h`;
};
/// Its meter row: ctx, each limit window the engine reports (this account:
/// the weekly one only), the 1h cache's countdown; narrower than 90, no
/// tokens and a shorter meter.
const cacheRow = (ctxK: number, windowK: number, wk: number, left: number): Row => (w) => {
  const wide = w >= 90;
  const pct = Math.round((ctxK / windowK) * 100);
  const hot = pct >= 80;
  const cooling = left > 0 && left <= 300;
  const cache = left > 0 ? `cache ${cooling ? "cooling" : "warm"}` : "cache cold (1h)";
  const parts = [
    `${fg(hot ? YELLOW : BLUE, "ctx")}${fg(hot ? YELLOW : BLUE, " " + cells(pct, wide ? 12 : 6))} ${wide ? `${ctxK}k/${windowK}k` : `${pct}%`}`,
    `wk${wide ? fg(BLUE, " " + cells(wk, 6)) : ""} ${wk}%`,
    `${fg(left <= 0 ? RED : cooling ? YELLOW : GREEN, `♨ ${cache}`)}${left > 0 ? " " + bold(cacheCountdown(left)) : ""}`,
  ];
  return fit(dim(" ") + parts.join(dim(" │ ")), w, BAND.quiet);
};

/* -- 6 touch map -- */

type TouchKind = "read" | "edited" | "created";
type Touch = { path: string; kinds: Set<TouchKind>; at: number; count: number; note: string; bash: boolean };
const TOUCH_ICON: Record<TouchKind, [string, number]> = { created: ["✚", GREEN], edited: ["✎", YELLOW], read: ["◎", BLUE] };
const touchCounts = (files: Touch[]) => {
  const c = { read: 0, edited: 0, created: 0 };
  for (const f of files) for (const k of f.kinds) c[k]++;
  return c;
};
/// Records a touch (a file's kinds, its last note, how many times).
function touchFile(files: Touch[], path: string, kind: TouchKind, note: string, at: number, bash = false) {
  const was = files.find((f) => f.path === path);
  if (was) {
    was.kinds.add(kind);
    Object.assign(was, { at, note, count: was.count + 1, bash: was.bash || bash });
  } else files.push({ path, kinds: new Set([kind]), at, count: 1, note, bash });
}
const touchBand = (files: Touch[]): Row[] => {
  if (!files.length) return [];
  const c = touchCounts(files);
  const changed = c.edited + c.created;
  const bash = files.filter((f) => f.bash).length;
  return [
    `${fg(BLUE, "  R")} ${c.read} ${dim("·")}${fg(YELLOW, " E")} ${c.edited} ${dim("·")}${fg(GREEN, " C")} ${c.created}` +
      (bash ? dim(` · ${bash} by Bash`) : "") +
      (changed ? `${dim(" · ")}${fg(ORANGE, "/touched")} Review ${changed}` : dim(" · /touched")),
  ];
};
const touchPane = (files: Touch[], asked: boolean): PaneView | null => {
  if (!files.length) return null;
  const c = touchCounts(files);
  const changed = c.edited + c.created;
  const strongest = (f: Touch): TouchKind => (f.kinds.has("created") ? "created" : f.kinds.has("edited") ? "edited" : "read");
  return {
    title: "Touched",
    asked,
    rows: [
      dim(`${files.length} files · R ${c.read} · E ${c.edited} · C ${c.created}`),
      ...[...files].sort((a, b) => b.at - a.at).flatMap((f) => {
        const [glyph, ink] = TOUCH_ICON[strongest(f)];
        return [`${fg(ink, glyph)} ${f.path}`, dim(`  ${f.note}${f.count > 1 ? ` · ${f.count}×` : ""}`)];
      }),
      dim(`${fg(BLUE, "◎")}${ESC}2m read  ${fg(YELLOW, "✎")}${ESC}2m edited  ${fg(GREEN, "✚")}${ESC}2m new`),
      dim(changed ? `${changed} to review · Conch: Review` : "nothing changed yet"),
    ],
  };
};

/* -- 7 secret shield -- */

const SHIELD_HINT = 'cmd --token "$(kit secret get NAME)" · kit secret run NAME=VAR -- cmd';
/// The two red rows while a deny stands (until the next prompt).
const shieldBand = (detail: string): Row[] => [
  (w) => fit(`${ESC}1m${fg(RED, " ✗ secret-shield blocked ")}${fg(224, clip(detail, Math.max(20, w - 2) - 26))}`, w, BAND.red),
  (w) => fit(`${fg(217, "   ↳ pass it inline: ")}${fg(224, clip(SHIELD_HINT, Math.max(20, w - 2) - 18))}`, w, BAND.red),
];
const shieldEntry = (blocked: number, masked: number) => `◈ shield · ${blocked} blocked · ${masked} masked`;
const shieldDeny = (reason: string) =>
  `conch-secret-shield blocked this command, which would print a secret into the transcript: ${reason}. ` +
  "Pass the value inline without echoing it instead, e.g. `some-cmd --token \"$(kit secret get NAME)\"`, or " +
  "`kit secret run NAME=ENVVAR -- cmd`; to list variables use names only (`env | cut -d= -f1`).";

/* -- 8 detach -- */

type Agent = { id: string; label: string; following: boolean; status: "working" | "done"; lines: { kind: "say" | "tool" | "done"; text: string }[] };
const detachBand = (a: Agent, focus = -1): Row => (w) => {
  const mark = a.status === "done" ? "✓" : "⇱";
  const words = a.status !== "working" ? a.status : a.following ? `following ${a.id} in the pane` : "open it in Conch · follow it here";
  return fit(
    `${fg(GREEN, ` ${mark} ${a.id}`)} ${btn("Open", focus === 0, GREEN)} ${btn(a.following ? "Following" : "Follow", focus === 1, GREEN)}` +
      `${w > 60 ? " " + dim(words) : ""} ${btn("✕")}`,
    w,
  );
};
/// The follow pane: only ever the person's (their /detach, their Follow).
const detachPane = (a: Agent): PaneView => ({
  title: `${a.id} · following`,
  asked: true,
  rows: [
    `${fg(a.status === "done" ? GREEN : YELLOW, "● ")}${a.status}${dim(` · ${a.lines.filter((l) => l.kind === "tool").length} tool calls`)}`,
    dim(a.label),
    ...(a.lines.length ? [] : [dim("Waiting for its first words…")]),
    ...a.lines.map((l) => (l.kind === "tool" ? dim(`→ ${l.text}`) : l.kind === "done" ? fg(GREEN, l.text) : l.text)),
    dim(`~/.conch/agents/${a.id}/out.ndjson`),
  ],
});
const detachText = (id: string, label: string) => [
  `Detached to Conch agent ${id} ("${label}"). It resumed this conversation and carries on from here.`,
  `Quit this session so the two don't both work on it. Its output: ~/.conch/agents/${id}/out.ndjson.`,
  "Open shows it in a Conch pane, Follow here; Conch lists it under Sessions.",
];

/* -- 9 kit guard -- */

/// `kit hook guard --rules`, as kit prints them.
const KIT_RULES: [string, string][] = [
  ["commit", "describe your change with `jj describe -m MSG` (or `jj commit -m MSG` to describe it and start the next)"],
  ["add", "there's nothing to stage: jj records every file in the working copy"],
  ["rm", "there's nothing to stage: delete with plain `rm`; jj records it"],
  ["mv", "there's nothing to stage: rename with plain `mv`; jj records it"],
  ["restore", "`jj restore PATHS` (from the parent; `--from REV` for another change)"],
  ["reset", "`jj restore` drops edits, `jj abandon REV` drops a change, `jj undo` undoes the last jj operation"],
  ["rebase", "`jj rebase -s|-b|-r REV -o DEST`"],
  ["merge", "`jj new A B` makes a merge change; landing in the integration branch is `kit merge`"],
  ["cherry-pick", "`jj duplicate REV -B @`"],
  ["revert", "`jj revert -r REV -B @`"],
  ["stash", "`jj new` (your edits are already a change, @; come back with `jj edit REV`)"],
  ["switch", "`jj new REV` starts a change on top of REV; `jj edit REV` edits REV itself"],
  ["am", "`jj new`, then `git apply PATCH` (plain apply only writes files) and `jj describe -m MSG`"],
  ["pull", "`jj git fetch`, then `jj rebase -b @ -o 'trunk()'`"],
  ["push", "`kit push` (after `kit merge` lands the work)"],
  ["clean", "delete files with plain `rm` (jj tracks new files: git clean can delete your work)"],
  ["update-ref", "`jj bookmark ...`; the integration bookmark moves only by `kit merge`"],
  ["filter-branch", "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable"],
  ["filter-repo", "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable"],
  ["mergetool", "edit the conflict markers in the files, then `jj squash -u` into the conflicted change"],
  ["checkout", "`jj new REV` starts a change on top of REV, `jj edit REV` edits REV itself; for files, `jj restore PATHS`"],
  ["branch", "`jj bookmark create|set|delete|rename NAME` (you rarely need one: changes have ids, and `kit merge` lands them)"],
  ["worktree", "agent workspaces are jj workspaces kit makes: a subagent with worktree isolation (Agent tool, isolation: \"worktree\"); `kit merge` lands and removes it, `kit tidy` cleans up"],
];
type Kit = { machines: string[]; secrets: string[]; change: string };
/// "a · b · c +4" within `room` columns.
function listLine(items: string[], room: number): string {
  let line = "";
  for (const [i, item] of items.entries()) {
    const more = items.length - i;
    const next = line === "" ? item : `${line} · ${item}`;
    if (next.length + (more > 1 ? ` +${more - 1}`.length : 0) > room && line !== "") return `${line} +${more}`;
    line = next;
  }
  return line;
}
/// Its banner: four rows at session start, folded to one after 2.5s (or at
/// the first prompt).
function kitBanner(k: Kit, folded: boolean): Row[] {
  const at = k.change.split(" · ")[0];
  if (folded)
    return [(w) => fit(`${fg(GREEN, " ⛭ ")}kit${dim(clip(` · ${k.machines.length} machines · ${k.secrets.length} secrets · jj ${at} · guard on`, Math.max(20, w - 2) - 6))}`, w, BAND.quiet)];
  return [
    (w) => spread(`${fg(GREEN, " ⛭ ")}${bold("kit")}${dim(" · guard on")}`, w - 2 > 70 ? dim("folds to a line in a moment ") : "", w, BAND.quiet),
    (w) => fit(`${dim("   machines  ")}${listLine(k.machines, Math.max(20, w - 2) - 14)}`, w, BAND.quiet),
    (w) => fit(`${dim("   secrets   ")}${listLine(k.secrets, Math.max(20, w - 2) - 30)}${dim(" (names only)")}`, w, BAND.quiet),
    (w) => fit(`${dim("   repo      ")}${clip(`jj · ${k.change}`, Math.max(20, w - 2) - 14)}`, w, BAND.quiet),
  ];
}
/// The deny row, until Use, Dismiss or the next prompt. The mod clips the
/// command to the row's room less 48; the label and the three buttons take
/// 62, so here it's clipped to what leaves them whole.
const kitDenyRow = (jj: string, focus = -1): Row => (w) =>
  fit(
    `${fg(YELLOW, "  ↳ in a jj repo:")}${bold(" " + clip(jj, Math.max(16, Math.max(20, w - 2) - 62)))} ` +
      `${btn("⇥ Use", focus === 0, YELLOW)} ${btn("Copy jj command", focus === 1, YELLOW)} ${btn("Dismiss", focus === 2, YELLOW)}`,
    w,
  );
type KitDecision = { at: number; command: string; jj: string };
const kitPane = (k: Kit, decisions: KitDecision[], now: number): PaneView => ({
  title: "kit guard",
  rows: [
    bold("Rules"),
    dim(`jj · ${k.change}`),
    ...KIT_RULES.map(([sub, instead]) => `${fg(RED, " ✗ ")}${dim(clip(`git ${sub} → ${instead}`, 74))}`),
    `${fg(GREEN, " ✓ ")}${dim("read-only git (status, diff, log, show, blame, fetch)")}`,
    bold("Recent decisions"),
    ...(decisions.length ? [] : [dim(" none yet")]),
    ...[...decisions].reverse().flatMap((d) => [fg(RED, ` ✗ ${Math.round((now - d.at) / 60)}m  ${d.command}`), dim(`   → ${d.jj}`)]),
    dim("the rules and decisions are kit's: kit hook guard"),
  ],
});
const KIT_DENY =
  `conch is a jj repo: git only reads here (status, diff, log, show, blame, fetch). Instead of \`git commit\`: ${KIT_RULES[0][1]}. See the jj skill.`;

/* -- 11 kit desk -- */

type DeskJob = { label: string; step: string; since: number; state: "running" | "ok" };
const deskJobRow = (j: DeskJob, now: number): Row => (w) =>
  fit(`${fg(j.state === "ok" ? GREEN : YELLOW, " ⚙ ")}${clip(`${j.label} · ${j.state === "ok" ? "ok: " : ""}${j.step} · ${Math.max(0, Math.floor(now - j.since))}s`, Math.max(20, w - 4))}`, w, BAND.quiet);
const deskPinRow = (page: string, text: string, focus = -1): Row => (w) =>
  fit(`${fg(YELLOW, " ◉ ")}${clip(`pin on ${page}: ${text}`, Math.max(16, w - 40))} ${btn("Work on this", focus === 0, YELLOW)} ${btn("Dismiss", focus === 1, YELLOW)}`, w);

/* ---- the scenes ---- */

/* -- 10 auto handoff -- */

const handoffBand = (doing: string, ctxK: number, held: number): Row => (w) =>
  fit(`${fg(VIOLET, " ⇄ handoff")} ${doing}${dim(` · ${ctxK}k of 1000k${held ? ` · ${held} new subagent${held === 1 ? "" : "s"} held` : ""} · /handoff off`)}`, w);

const SCENES: ((sc: Scene) => Promise<void>)[] = [];

// 1. Status bridge: its turn, tool and session-state hooks tell Conch where
// the turn is (`conch status working|blocked|done`, played here as OSC 7501
// with the title and 9;4 progress), so the tab, the notch and the Sessions
// view know without reading the screen.
// Pane "Turn timeline": the turn's states as Conch was told them, opened
// unasked when a turn starts (docked from 144 columns; under that only the
// band shows it). Above the prompt: the tinted status band, "▌● working ·
// Read: minimap.test.js · 0:03" → "▌✓ done · <the reply's first line>", and
// what Conch shows on the right; its status line entry, "conch ● working".
SCENES.push(async (sc) => {
  const bridge = new StatusBridge(sc);
  sc.onTool = (label) => bridge.tool(label);
  sc.paneFn = () => bridge.pane();
  sc.aboveFn = () => bridge.band();
  bridge.set({ state: "idle" });
  sc.welcome(1);
  await sc.type("fix the flaky minimap test");
  await sc.send();
  sc.start("Fix the flaky minimap test");
  sc.progress(3);
  bridge.turn();
  await sc.spin("Reading", 1500);
  sc.tool("Read", "ui/test/minimap.test.js");
  sc.out("Read 212 lines");
  sc.tool("Search", 'pattern: "requestAnimationFrame", path: "ui/src"', "Grep: requestAnimationFrame");
  sc.out("Found 3 files");
  await sc.spin("Thinking", 1600);
  sc.say("The test reads the canvas before the first frame is painted. I'll await a frame first, then run the suite.");
  sc.tool("Update", "ui/test/minimap.test.js");
  sc.diff("ui/test/minimap.test.js", [[" ", 86, "  mm.scrollTo(caret);"], ["+", 87, "  await nextFrame();"], [" ", 88, "  expect(mm.firstRow).toBe(0);"]]);
  await sc.spin("Running", 700);
  sc.tool("Bash", "bun test ui/test/minimap.test.js");
  // Blocked on a permission: the tab is marked and Conch hears blocked.
  sc.state("blocked", { kind: "permission", msg: "Bash: bun test ui/test/minimap.test.js" });
  sc.progress(4);
  sc.notify("Claude needs your permission: bun test ui/test/minimap.test.js");
  sc.title(`✳ ${sc.task}`);
  bridge.permission();
  await sc.choose(
    [bold("Bash command"), "", "  bun test ui/test/minimap.test.js", dim("  Run the minimap suite"), "", "Do you want to proceed?"],
    ["Yes", "Yes, and don't ask again for bun test commands", `No, and tell Claude what to do differently ${dim("(esc)")}`],
    [0],
  );
  sc.state("working");
  bridge.busy();
  for (const p of [25, 50, 75, 100]) {
    sc.progress(1, p);
    await sc.spin("Running", 400);
  }
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Ran 12 tests across 1 file. [184ms]");
  sc.say("Fixed: the test now awaits the first frame. 12/12 pass.");
  sc.progress(0);
  sc.finish("Fixed the minimap flake — 12/12 pass");
  sc.notify("Claude is done: fixed the minimap flake — 12/12 pass");
  bridge.done("Fixed: the test now awaits the first frame. 12/12 pass.");
});

// 2. @pane mentions: a prompt.submit hook attaches the screen of the pane
// @pane:<name> names (`conch read`) as context, and a prompt.autocomplete
// hook adds the workspace's other panes to Claude Code's own suggestion list
// (just above the prompt), each by a unique name: its title as a word (a
// program's name, or the title a Claude pane's status bridge gave it), then
// -<folder> where two share one: bun, draft-the-release-notes, zsh-conch,
// zsh-stacks. Typed, a chip ("attached on send"); sent, a green chip and the
// preview pane, the mentioned pane's screen re-read every 3s. The person
// sent it, so the preview is asked: placed at any width. It never opens a
// Conch pane.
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
  const bun = PANES[0];
  let open = false;
  sc.paneFn = () => (open ? previewPane(bun, tests) : null);
  sc.welcome(2);
  await sc.type("fix this @pane:");
  // Claude Code's suggestion list, the mod's rows in it: none chosen, then
  // the person walks to bun and takes it.
  sc.f.suggest = suggestRows(PANES, -1);
  sc.draw();
  await sc.wait(1200);
  await sc.focus([2, 0], (i) => (sc.f.suggest = suggestRows(PANES, i)), 600);
  sc.f.suggest = [];
  sc.f.input = "fix this @pane:bun ";
  sc.aboveFn = () => [draftChip(bun.name)];
  sc.draw();
  await sc.wait(1600);
  await sc.send();
  // Sent: the screen goes along as context, the chip turns green, and the
  // preview opens (the person's send: asked).
  const lines = FAIL.length;
  sc.aboveFn = () => [sentChip(bun.name, lines)];
  open = true;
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
  sc.tool("Bash", `conch read --pane ${bun.id} | tail -3`);
  sc.out(fg(GREEN, "12 pass"), "0 fail", "Watching for changes…");
  sc.say("Fixed: firstRow is clamped at 0, and the bun pane is green (12 pass).");
  sc.finish("Fixed — the bun pane is green");
  sc.draw();
});

// 3. Process dock: a tool.run hook on Bash takes a backgrounded server (`cmd
// &`, run_in_background: a job that would die with the turn) and runs it as
// a process the mod manages, named for what it runs (http.server, the port
// beside it); its pane, opened unasked as it takes the job over, shows the
// log and a foot with the ready match, Restart and Stop; the Bash call
// returns once the ready line shows (up to 8s), with the dock_* tools to use
// next. Above the prompt: the process as a chip row, "● http.server :8765
// ready [ Restart ] [ Stop ] pid 4242 · up 0:12"; its status line entry.
SCENES.push(async (sc) => {
  const log: string[] = [];
  const COMMAND = "python3 -m http.server 8765 --directory design";
  let proc: Proc | null = null;
  let focus = -1;
  sc.paneFn = () => (proc ? dockPane(proc, log) : null);
  sc.aboveFn = () => (proc ? [dockChipRow(proc, sc.clock, focus)] : []);
  const entry = () => sc.entry("conch-process-dock", proc ? dockEntry(proc) : undefined);
  sc.welcome(3);
  await sc.type("serve the design site and check the index loads");
  await sc.send();
  sc.start("Serve the design site");
  await sc.spin("Thinking", 1300);
  sc.tool("Bash", `${COMMAND} &`);
  proc = { name: "http.server", command: COMMAND, status: "starting", port: 8765, pid: 4242, startedAt: sc.clock };
  entry();
  await sc.spin("Running", 900);
  log.push("Serving HTTP on :: port 8765 (http://[::]:8765/) ...");
  proc.status = "ready";
  entry();
  await sc.spin("Running", 400);
  sc.out(...takeoverText(proc, "http://[::]:8765/", [log[0]]));
  sc.tool("Bash", "curl -sI http://localhost:8765/ | head -1");
  await sc.spin("Running", 700);
  log.push(`::1 - - [20/Dec/2026 13:42:07] "HEAD / HTTP/1.1" 200 -`);
  sc.out("HTTP/1.0 200 OK");
  sc.say("The design site is served on :8765 as the dock's http.server, and the index loads. It keeps running after this turn.");
  sc.finish("Design site up on :8765");
  focus = 0;
  sc.draw();
  await sc.wait(900);
  focus = -1;
  sc.draw();
});

// 4. Collision guard: a tool.call hook on Edit/Write reads the edit journal
// (~/.conch/mods/edits.jsonl) for another session's change to the file in
// the last 30 minutes, and holds the edit for the person: an amber row and
// [ Allow ] [ Deny ] [ Show diff ] above the prompt, and its pane, "Their
// diff · terminals.js" (their change, [ Allow the edit ] [ Deny ]), opened
// unasked from the tool call: placed from 144 columns. Under 144 it can't
// be, so it asks with Claude Code's own ask dialog instead (Allow / Deny /
// Show diff); Show diff opens the pane as the person's ask, placed at any
// width. The answer closes the pane; a "✗ Denied — …" row says what became
// of it.
SCENES.push(async (sc) => {
  const other: Other = {
    title: "Fix ssh reconnect backoff",
    session: "4b1e9c02",
    tool: "Edit",
    mins: 6,
    path: "~/code/conch/ui/src/terminals.js",
    summary: ["- const FIRST_RETRY_MS = 2000;", "+ const FIRST_RETRY_MS = 250;", "+ const MAX_RETRY_MS = 30_000;"],
  };
  let open: "no" | "unasked" | "asked" = "no";
  let sel = -1;
  sc.paneFn = () => (open === "no" ? null : collisionPane(other, sel, open === "asked", sc.th));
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
  sc.aboveFn = () => collisionBand(other);
  if (sc.io.cols() >= DOCK_UNASKED) {
    // The pane can be placed: it opens with the focus, and the person denies.
    open = "unasked";
    await sc.focus([1], (i) => (sel = i), 450);
  } else {
    // It can't: Claude Code's own ask dialog; Show diff opens the pane, asked.
    sc.draw();
    await sc.ask("Collision", `terminals.js was changed by '${other.title}' 6m ago. Edit it anyway?`, ["Allow", "Deny", "Show diff"], [2]);
    open = "asked";
    await sc.focus([1], (i) => (sel = i), 450);
  }
  // The answer closes the pane; the band says what became of it.
  open = "no";
  sc.aboveFn = () => [decisionBand("deny", other)];
  sc.state("working");
  sc.errored(collisionDeny(other));
  await sc.spin("Thinking", 1100);
  sc.say("Another session ('Fix ssh reconnect backoff') changed terminals.js 6m ago and already shortened the first retry. I've left the file alone; should I add the wake case on top of its change, or leave it to that session?");
  sc.finish("Left terminals.js to the other session");
  sc.draw();
});

// 5. Cache keeper: a session.measure hook keeps the engine's own readings
// (the context's fill, the account's limit windows as it reports them, the
// prompt cache's TTL and expiry) and draws them as one row above the prompt:
// "ctx ▰▰▰▰▰▰▰▰▱▱▱▱ 142k/200k │ wk ▰▰▰▱▱▱ 50% │ ♨ cache warm 59m" (under 90
// columns "ctx ▰▰▰▰▱▱ 71% │ wk 50% │ …"). This account has a weekly window
// and no 5h one (left out, never shown as zero), and a 1h cache, whose
// countdown goes by minutes, then by seconds under ten ("cache cooling" in
// the last five). Five minutes before it goes cold, a toast; nothing
// re-warms it. /cache-keeper opens the Usage pane (asked: docked from 110
// columns, a box above the prompt under that).
SCENES.push(async (sc) => {
  let ctx = 142;
  const TTL = 3600;
  let coldAt = TTL;
  let open = false;
  const pct = () => Math.round((ctx / 200) * 100);
  const bar = cells;
  const countdown = cacheCountdown;
  const request = () => (coldAt = sc.clock + TTL);
  sc.aboveFn = () => [cacheRow(ctx, 200, 50, coldAt - sc.clock)];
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
        dim("5h    not reported"),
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
// touched, each with its last action; its pane, "Touched", opens unasked at
// the first one (docked from 144 columns), and /touched opens it on demand.
// Above the prompt: a slim line, "R 3 · E 2 · C 1 · 1 by Bash · /touched
// Review 3".
SCENES.push(async (sc) => {
  const files: Touch[] = [];
  let asked = false;
  const touch = (kind: TouchKind, path: string, note: string, bash = false) => {
    touchFile(files, path, kind, note, sc.clock, bash);
    sc.draw();
  };
  sc.paneFn = () => touchPane(files, asked);
  sc.aboveFn = () => touchBand(files);
  sc.welcome(6);
  await sc.type("rename minimap's firstRow to topRow everywhere");
  await sc.send();
  sc.start("Rename firstRow to topRow");
  await sc.spin("Searching", 1100);
  sc.tool("Search", 'pattern: "firstRow", path: "ui"', "Grep: firstRow");
  sc.out("Found 2 files");
  sc.tool("Read", "ui/src/minimap.js");
  touch("read", "ui/src/minimap.js", "read · 318 lines");
  sc.out("Read 318 lines");
  sc.tool("Read", "ui/test/minimap.test.js");
  touch("read", "ui/test/minimap.test.js", "read · 212 lines");
  sc.out("Read 212 lines");
  sc.tool("Read", "ui/src/minimapCanvas.js");
  touch("read", "ui/src/minimapCanvas.js", "read · 96 lines");
  sc.out("Read 96 lines");
  await sc.spin("Editing", 1200);
  sc.tool("Update", "ui/src/minimap.js");
  touch("edited", "ui/src/minimap.js", "+6 −6");
  sc.out("Updated ui/src/minimap.js with 6 additions and 6 removals");
  sc.tool("Update", "ui/test/minimap.test.js");
  touch("edited", "ui/test/minimap.test.js", "+2 −2");
  sc.out("Updated ui/test/minimap.test.js with 2 additions and 2 removals");
  await sc.spin("Writing", 900);
  // A file made by a shell redirect counts as created too.
  sc.tool("Bash", "cat > ui/test/minimapRows.test.js <<'EOF' … EOF");
  touch("created", "ui/test/minimapRows.test.js", "bash >", true);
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
  sc.out("Touch map opened: 3 read, 2 edited, 1 created.");
});

// 7. Secret shield: a tool hook denies a command that would print a secret's
// value, and masks a credential that turns up in a tool's output before
// it's stored or the model sees it ([redacted:github-token]). Above the
// prompt: two red rows while a deny stands (until the next prompt), what was
// blocked and the way that keeps the value out of the transcript; a toast
// for a mask; its status line entry counts both. /secret-shield opens its
// log pane (asked; it never opens unasked).
SCENES.push(async (sc) => {
  let blocked = 0, redacted = 0;
  const events: string[] = [];
  let open = false;
  const ev = (deny: boolean, text: string) => events.push(deny ? fg(RED, `⛔ 0m Bash ${text}`) : fg(YELLOW, `▒ 0m Bash ${text}`));
  const entry = () => sc.entry("conch-secret-shield", shieldEntry(blocked, redacted));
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
  const reason = "`echo $TOKEN` prints a credential";
  sc.denied("TOKEN=$(kit secret get ghcr) && echo $TOKEN", shieldDeny(reason));
  blocked++;
  ev(true, reason);
  entry();
  sc.notify("Secret shield blocked a command that would print a secret");
  sc.f.above = shieldBand(reason);
  sc.draw();
  await sc.wait(2200);
  sc.tool("Bash", "kit secret get ghcr | docker login ghcr.io -u hutson --password-stdin");
  await sc.spin("Running", 900);
  sc.out("Login Succeeded");
  sc.tool("Bash", "gh auth status --show-token");
  redacted++;
  ev(false, "1 masked (github-token)");
  entry();
  sc.out(
    "github.com",
    "  ✓ Logged in to github.com account hutson (keyring)",
    "  - Active account: true",
    `  - Token: ${fg(YELLOW, "[redacted:github-token]")}`,
    "  - Token scopes: 'gist', 'read:org', 'repo', 'write:packages'",
  );
  await sc.toast(["secret shield: masked 1 secret in Bash output"], YELLOW, 2000);
  sc.tool("Bash", "docker push ghcr.io/hutsonlabs/conch:dev");
  await sc.spin("Pushing", 1500);
  sc.out("dev: digest: sha256:4f1c9a…e902 size: 1784");
  sc.say("Pushed ghcr.io/hutsonlabs/conch:dev. The token went through stdin and never reached the transcript.");
  sc.finish("Pushed conch:dev to ghcr");
  await sc.wait(800);
  // The person opens the log: it never opens unasked. A prompt clears the red rows.
  await sc.type("/secret-shield", 70);
  await sc.send();
  sc.f.above = [];
  sc.f.log.pop();
  open = true;
  sc.out(`Shield log opened: ${blocked} denied, ${redacted} masked.`);
});

// 8. /detach: a slash command that hands the session to a detached Conch
// agent (`conch agent run --resume`), which keeps working after you quit.
// The command's answer says where it went; a toast, "Moved to Conch agent
// ag-7f3: …", the status line entry "⇱ detached · ag-7f3", and a row above
// the prompt, "⇱ ag-7f3 [ Open ] [ Following ] … [ ✕ ]". The follow pane,
// "ag-7f3 · following" (the agent's replies and tool calls from its
// out.ndjson), opens on the person's /detach: asked, placed at any width.
SCENES.push(async (sc) => {
  const LABEL = "bisect the minimap flake over the last 40 nightly runs";
  let agent: Agent | null = null;
  let focus = -1;
  sc.paneFn = () => (agent ? detachPane(agent) : null);
  sc.welcome(8);
  sc.user(LABEL);
  sc.start("Bisect the minimap flake");
  sc.tool("Task", "Bisect the nightly runs 1140–1183");
  sc.out("Running… (9 tool uses)");
  await sc.spin("Bisecting", 1600);
  await sc.type("/det", 90);
  const cmds: [string, string][] = [
    ["/detach", "Hand this conversation to a detached Conch agent that keeps working after you quit"],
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
  sc.out(...detachText("ag-7f3", LABEL));
  sc.state("done", { msg: "Detached to Conch agent ag-7f3" });
  // The person's /detach: the follow pane opens (asked) and follows.
  agent = { id: "ag-7f3", label: LABEL, following: true, status: "working", lines: [] };
  sc.entry("conch-detach", "⇱ detached · ag-7f3");
  sc.aboveFn = () => (agent ? [detachBand(agent, focus)] : []);
  await sc.toastIn(["Moved to Conch agent ag-7f3: it keeps working after you quit"], GREEN);
  const plan: Agent["lines"] = [
    { kind: "say", text: "Picking the bisect up at runs 1140–1183: 1161 next." },
    { kind: "tool", text: "Bash: bun scripts/nightly.js --run 1161 --repeat 20" },
    { kind: "say", text: "1161: 0/20 flaky, good. Next 1172." },
    { kind: "tool", text: "Bash: bun scripts/nightly.js --run 1172 --repeat 20" },
    { kind: "say", text: "1172: 3/20 flaky. Next 1167." },
    { kind: "tool", text: "Bash: bun scripts/nightly.js --run 1167 --repeat 20" },
    { kind: "say", text: "1167: good. Next 1170." },
    { kind: "tool", text: "Bash: bun scripts/nightly.js --run 1170 --repeat 20" },
    { kind: "say", text: "1170: 2/20 flaky. Down to 1168–1170." },
  ];
  for (const line of plan) {
    await sc.wait(450);
    agent.lines.push(line);
    sc.draw();
    if (agent.lines.length === 3) await sc.toastOut();
  }
});

// 9. kit guard: kit's guard and session context as the mod's own hooks,
// in-process: a SessionStart banner of machines and secret names (no
// values), and git writes in a jj repo denied with the jj command to use.
// Above the prompt: the banner (machines, secret names, the repo's jj
// change), folding to one line after 2.5s (or at the first prompt), and on a
// deny a row with the jj command and [ ⇥ Use ] [ Copy jj command ]
// [ Dismiss ]; Use puts it in the prompt as a shell line (`!jj …`) for the
// person to send. Its pane, "kit guard" (the rules and its decisions), opens
// unasked on a deny (docked from 144 columns); its status line entry, "⛭ kit
// guard on".
SCENES.push(async (sc) => {
  const KIT: Kit = {
    machines: ["m5max", "nas", "studio", "box", "pi"],
    secrets: ["ghcr", "spaces", "anthropic-ci", "asc-key", "tailscale"],
    change: "@ kxryzmor · agent-aa50@ · trunk main",
  };
  const MSG = "fix(minimap): await the first frame";
  const JJ = `jj commit -m "${MSG}"`;
  const decisions: KitDecision[] = [];
  let folded = false;
  let deny = false;
  let focus = -1;
  sc.paneFn = () => (decisions.length ? kitPane(KIT, decisions, sc.clock) : null);
  sc.aboveFn = () => [...kitBanner(KIT, folded), ...(deny ? [kitDenyRow(JJ, focus)] : [])];
  sc.entry("conch-kit-guard", "⛭ kit guard on");
  sc.welcome(9);
  await sc.wait(2500);
  folded = true;
  sc.draw();
  await sc.type("commit the minimap fix");
  await sc.send();
  sc.start("Commit the minimap fix");
  await sc.spin("Thinking", 1100);
  const git = `git commit -am "${MSG}"`;
  decisions.push({ at: sc.clock, command: git, jj: JJ });
  deny = true;
  sc.denied(git, KIT_DENY);
  sc.notify("kit guard: use jj commit, not git commit, in a jj repo");
  await sc.spin("Thinking", 900);
  sc.say(`kit guard denied git commit: this is a jj repo. ${JJ} does the same; say if you want me to run it.`);
  sc.finish("git commit denied in a jj repo");
  // The person takes the jj command into the prompt, and sends it.
  await sc.focus([0], (i) => (focus = i), 500);
  deny = false;
  focus = -1;
  sc.f.input = `!${JJ}`;
  sc.draw();
  await sc.wait(1100);
  sc.f.input = "";
  sc.log(`${fg(VIOLET, "!")} ${JJ}`);
  await sc.wait(500);
  sc.out("Working copy  (@) now at: zpqrsnlk 1c9e04a2 (empty) (no description set)", "Parent commit (@-)      : kxryzmor 7d2f61b0 fix(minimap): await the first frame");
  sc.draw();
});

// 10. auto handoff: the conversation reaches 300k tokens mid-turn. The turn
// goes on (a new subagent is refused), and as it ends the mod asks Claude for
// a handoff, saves it with what it counted, clears to a fresh chat in the same
// pane and sends the handoff there. The subagent already at work reports to
// the new chat. No pane and no question: a row above the prompt while it
// works, a toast at the start and in the fresh chat, and the status line
// entry "⇄ handoff 296k of 300k".
SCENES.push(async (sc) => {
  const FILE = "~/.conch/mods/handoff/Users-me-code-conch/20261221-172309-3f9c2a1e.md";
  let ctx = 296;
  let doing: string | null = null;
  let held = 0;
  let count = 0;
  const entry = () => sc.entry("conch-handoff", `⇄ handoff ${doing ? "handing off" : `${ctx}k of 300k${count ? ` · ${count} so far` : ""}`}`);
  const phase = (d: string | null) => {
    doing = d;
    entry();
    sc.draw();
  };
  sc.aboveFn = () => (doing ? [handoffBand(doing, ctx, held)] : []);
  sc.welcome(10);
  entry();
  sc.user("port the remaining minimap tests to the new harness");
  sc.start("Port the minimap tests");
  sc.tool("Task", "Port scroll.test.js in the background");
  sc.out("Running in the background");
  sc.tool("Bash", "bun test ui/test/minimap.test.js");
  await sc.spin("Testing", 1200);
  sc.out(`${fg(GREEN, "31 pass")} · 0 fail`);
  ctx = 304;
  phase("a fresh chat takes over when this turn ends");
  await sc.toast(["Handoff at 304k tokens: a fresh chat takes over when this turn ends"], VIOLET, 1800);
  sc.tool("Task", "Port caret.test.js in the background");
  held = 1;
  sc.errored("conch-handoff: this conversation is about to continue in a fresh chat, so no new subagent starts now.");
  await sc.spin("Porting", 1200);
  ctx = 312;
  sc.say("minimap.test.js is ported and passes. caret.test.js is next.");
  await sc.wait(500);
  phase("writing the handoff");
  sc.log(dim("› Prompt from the conch-handoff plugin"));
  sc.user("Write a handoff for a fresh chat …");
  await sc.spin("Writing", 1600);
  sc.say("## Goal");
  sc.log("  Port every minimap test to the new harness.", "  ## Next steps", "  1. Port caret.test.js", "");
  await sc.wait(900);
  phase("starting the fresh chat");
  await sc.wait(700);
  // The fresh chat, in the same pane.
  sc.f.log = [];
  ctx = 21;
  count = 1;
  held = 0;
  phase(null);
  sc.log(dim("conch-handoff: cleared the conversation"), "", dim("› Prompt from the conch-handoff plugin"));
  sc.user("This chat carries on an earlier one that was running out of context.");
  sc.log(dim(`  Its handoff is below, saved at ${FILE}`), dim("  18 messages · 7 files · 2 skills · 3 links · 1 running subagent"), "");
  sc.start("Port the minimap tests");
  await sc.toast(["Handoff 1: this is a fresh chat"], VIOLET, 1500);
  sc.tool("Update", "ui/test/caret.test.js");
  sc.out("Updated with 44 additions and 61 removals");
  await sc.spin("Porting", 1200);
  sc.log(`${fg(GREEN, "⏺")} Agent "Port scroll.test.js" finished`, "");
  ctx = 34;
  entry();
  sc.say("caret.test.js is ported, and the subagent from before the handoff finished scroll.test.js. All three pass.");
  sc.finish("Ported the minimap tests");
});

// 11. kit desk: someone leaves a pin on the design site while the session is
// idle. A toast and a row above the prompt say so; Work on this puts it in the
// prompt, and the person sends it. The landing at the end shows as a row while
// it goes, from `kit jobs`. Then a reply over kit's cap is folded where it
// stands, and Claude isn't asked for a shorter one. No pane unasked: /kit-desk
// opens one.
SCENES.push(async (sc) => {
  const TEXT = "the caret should be the accent color";
  let pin = false;
  let focus = -1;
  let job: DeskJob | null = null;
  sc.aboveFn = () => [...(job ? [deskJobRow(job, sc.clock)] : []), ...(pin ? [deskPinRow("/app/", TEXT, focus)] : [])];
  sc.welcome(11);
  await sc.wait(900);
  pin = true;
  sc.draw();
  await sc.toast([`New pin on /app/: ${TEXT}`], YELLOW, 1500);
  await sc.focus([0], (i) => (focus = i), 500);
  pin = false;
  focus = -1;
  sc.f.input = 'Work on this kit trace pin (a comment someone left on the page /app/, on "Editor"): …';
  sc.draw();
  await sc.wait(1100);
  await sc.send();
  sc.start("Color the caret");
  sc.tool("Bash", "kit trace claim fa258b");
  await sc.spin("Coloring", 900);
  sc.tool("Update", "ui/index.html");
  sc.out("Updated with 1 addition and 1 removal");
  await sc.spin("Coloring", 700);
  sc.tool("Bash", "kit merge");
  const since = sc.clock;
  job = { label: "landing agent-a51f", step: "rebasing onto main", since, state: "running" };
  sc.draw();
  await sc.spin("Landing", 1100);
  job = { label: "landing agent-a51f", step: "landed on main @ 7d2f61b0", since, state: "ok" };
  sc.draw();
  await sc.spin("Writing", 900);
  sc.say("The caret takes the accent color now, in both themes. What changed, file by file:");
  sc.log("  ui/index.html — .caret reads --accent, which the theme sets", "  ui/src/caret.js — no color of its own any more", "", "  …");
  sc.log(`  ${btn("Show all")} ${dim("58 lines · ~/code/conch/.responses/20261222-101245-3f9c2a1e.md")}`, "");
  sc.finish("The caret takes the accent color");
});

// 12. chat view: it draws nothing in the terminal. The session goes on as it
// would without it; Conch's top bar gets Chat / Terminal (ui/src/claudeChat.js,
// the demo's conversation in chat.ts).
SCENES.push(async (sc) => {
  sc.welcome(12);
  sc.user("the minimap jumps a row when I click near the bottom");
  sc.start("Fix the minimap's click");
  sc.tool("Update", "ui/src/minimap.js");
  sc.out("Updated with 1 addition and 1 removal");
  sc.tool("Bash", "bun test ui/test/minimap.test.js");
  await sc.spin("Testing", 1200);
  sc.out(`${fg(GREEN, "31 pass")} · 0 fail`);
  sc.say("The offset was one row short. Pick Chat in the top bar to read this as a chat.");
  sc.finish("Fixed the minimap's click");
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
    `  All that are on, together in one session: ${bold("claude mods live")} ${dim("(1–9 and 0 turn mods on and off as it plays)")}`,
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

/// Plays from mod `from` on the alternate screen until q (or, with `auto`,
/// through the last one). Keys while a scene runs: n skips it, q / esc /
/// ^C quits; once it's played: n ⏎ next, p back, r replay, 1–9 a mod (0 the tenth), q quit.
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
        else if (digit(k)) n = digit(k);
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
// engine's one dock as tabs ("│ Turn timeline   Touched   kit guard   ✕",
// the most recently opened shown), placed by the same rules as a scene's
// (seat(): an unasked pane only from 144 columns), their AbovePrompt rows
// stack in plugin-name order (as Claude Code stacks them: cache keeper,
// kit guard, pane mentions, process dock, …), and their status line entries
// are a row each under the prompt. A mod draws its band whether or not its
// pane is placed.
// Keys 1–9 (and 0, the tenth) turn a mod on or off mid-session (the same switch as Settings ›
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
const SHORT = ["bridge", "@pane", "dock", "collide", "cache", "touch", "shield", "detach", "kit", "handoff", "desk", "chat"];

/// A mod's pane in the live session; `at` orders them by when they opened.
type Slot = { view: () => PaneView | null; at: number };

class LiveScene extends Scene {
  /// Each mod's parts, by mod id; drawn only while the mod is on.
  panes = new Map<string, Slot>();
  /// A mod's AbovePrompt rows.
  aboves = new Map<string, () => Row[]>();
  /// A mod's status line entry ($.ui.status), or undefined for none.
  entries = new Map<string, () => string | undefined>();
  dirty = false;
  ticks = 0;
  legendNote = "";
  /// Each mod's report to Conch's chrome (ModIO.mods), by mod id.
  reports = new Map<string, () => Record<string, unknown>>();
  /// What a card's button does to a mod, by mod id (Player.act).
  acts = new Map<string, (action: string, target: string | null) => boolean>();
  /// The wall's epoch ms at scene time 0.
  private epoch = Date.now();

  /// `inSidebar`: a card in Conch's sidebar stands in for the mod, so its
  /// rows, panes and status entry are left out (conch mod link's `shown`).
  constructor(io: ModIO, ctl: Ctl, public look: Look, public isOn: (id: string) => boolean, public inSidebar: (id: string) => boolean) {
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

  /// Scene seconds `t` as epoch ms, for a report.
  wallAt(t: number) {
    return Math.round(this.epoch + t * 1000);
  }

  draw() {
    this.onDraw?.();
    const ids = MODS.map((m) => m.id).filter((id) => this.on(id));
    // The chrome hears every mod that's on, each its own snapshot.
    this.io.mods?.(ids.flatMap((id) => {
      const r = this.reports.get(id)?.();
      return r ? [{ id, ...r }] : [];
    }), this.wallAt(this.clock));
    const drawn = ids.filter((id) => !this.inSidebar(id));
    const cols = Math.max(40, this.io.cols());
    const panes: { p: PaneView; at: number; seat: Seat }[] = [];
    for (const id of drawn) {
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
    }
    // The bands in plugin-name order; the entries in mod order, a row each.
    const above = [...drawn].sort().flatMap((id) => this.aboves.get(id)?.() ?? []);
    this.f.entries = new Map(drawn.flatMap((id): [string, string][] => {
      const e = this.entries.get(id)?.();
      return e === undefined ? [] : [[id, e]];
    }));
    let status = this.look.statusLine ?? "";
    if (status && this.dirty && !plain(status).trimEnd().endsWith("!")) status += fg(YELLOW, "!");
    const legend = MODS.map((m, i) =>
      this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}${SHORT[i]}` : dim(`${i + 1}○${SHORT[i]}`),
    ).join(" ");
    const compact = MODS.map((m, i) => (this.on(m.id) ? `${fg(this.th.claude, String(i + 1))}${fg(GREEN, "●")}` : dim(`${i + 1}○`))).join(" ");
    const { text, screen } = renderLive({
      f: this.f, th: this.th, panes, above, status,
      mode: MODE_LINE[this.look.mode] ?? "",
      legend: { text: ` ${legend}`, short: ` ${compact}`, right: this.legendNote || dim("1–9, 0 on/off · r replay · q quit") },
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
  status: string; mode: string; legend: { text: string; short: string; right: string };
};

function renderLive(v: LiveView, cols: number, rows: number): { text: string; screen: string } {
  const { f, th } = v;
  cols = Math.max(40, cols);
  rows = Math.max(12, rows);
  const docked = tabsOf(v.panes.filter((x) => x.seat === "dock"));
  const inlined = tabsOf(v.panes.filter((x) => x.seat === "inline"));
  const beside = docked.list.length > 0;
  const paneW = beside ? dockWidth(cols) : 0;
  const W = cols - paneW;

  const inline = inlined.list.length ? inlineBox(inlined.list, inlined.active, cols, Math.floor(rows * 0.35)) : [];
  const mid = middleRows(f, v.above, inline, W);
  const border = f.box ? f.box.border : th.border;
  // Under the prompt: this Mac's status line, the mods' entries, the mode.
  const under = underRows(f, cols, v.status ? ["  " + v.status] : [], !!v.mode);
  if (!f.below.length && !f.ask && v.mode) under.push(fit(`  ${fg(th.mode, v.mode)} ${dim("(shift+tab to cycle)")}`, cols));
  const bottom = [...promptPart(f, border, th.text, cols), ...under];
  // The demo's own row, not Claude Code's: which mods are on.
  const roomy = vlen(v.legend.text) + vlen(v.legend.right) + 3 <= cols;
  bottom.push(rowText({ text: roomy ? v.legend.text : v.legend.short, right: v.legend.right, bg: 234 }, cols));

  const room = Math.max(0, rows - bottom.length - mid.length);
  const top = f.log.slice(-rows * 2).flatMap((l) => wrap(l, W)).slice(-room);
  while (top.length < room) top.push("");
  const left = [...top, ...mid];
  const side = beside && left.length >= 2 ? dockColumn(docked.list, docked.active, paneW, left.length) : null;
  const upper = left.map((l, r) => (side ? fit(l, W) + side[r] : fit(l, cols)));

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

  /* -- 1 status bridge: the Turn timeline (unasked, on a turn), the band, the entry -- */
  const bridge = new StatusBridge(sc, () => ON("conch-status-bridge"));
  sc.onTool = (label) => bridge.tool(label);
  sc.pane("conch-status-bridge", () => bridge.pane());
  sc.aboves.set("conch-status-bridge", () => bridge.band());
  sc.entries.set("conch-status-bridge", () => `conch ${BRIDGE[bridge.s.state].glyph} ${stateWord(bridge.s)}`);
  // Its report: the state, the turn's marks, the session.
  sc.reports.set("conch-status-bridge", () => ({
    state: bridge.s.state, kind: bridge.s.kind ?? null, detail: bridge.s.detail ?? null,
    title: sc.task, tool: sc.doing || null, since: sc.wallAt(bridge.s.since),
    session: LIVE_SESSION_ID, turns: bridge.turns, inTurn: bridge.inTurn, turnAt: sc.wallAt(bridge.turnAt),
    marks: bridge.marks.map((m) => ({ at: sc.wallAt(m.at), state: m.state, label: m.label })),
    model: L.model, version: L.version,
  }));

  /* -- 2 @pane mentions: a chip; the preview (asked: the person sent it) -- */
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
  sc.pane("conch-pane-mentions", () => (mention === "sent" ? previewPane(bun, tests) : null));
  sc.aboves.set("conch-pane-mentions", () => (mention === "typed" ? [draftChip(bun.name)] : attached ? [sentChip(bun.name, attached)] : []));
  sc.reports.set("conch-pane-mentions", () => ({
    draft: mention === "typed" ? bun.name : null,
    attached: attached ? [{ pane: bun.name, desc: bun.desc, lines: attached }] : [],
  }));

  /* -- 3 process dock: its pane opens unasked as it takes the job over -- */
  const dockLog: string[] = [];
  let proc: Proc | null = null;
  sc.pane("conch-process-dock", () => (proc ? dockPane(proc, dockLog) : null));
  sc.aboves.set("conch-process-dock", () => (proc ? [dockChipRow(proc, sc.clock)] : []));
  sc.entries.set("conch-process-dock", () => (proc ? dockEntry(proc) : undefined));
  sc.reports.set("conch-process-dock", () => ({
    procs: proc ? [{ id: proc.name, cmd: proc.command, port: proc.port ?? null, pid: proc.pid, status: proc.status, since: sc.wallAt(proc.startedAt) }] : [],
  }));
  sc.acts.set("conch-process-dock", (action) => {
    if (!proc) return false;
    const p = proc;
    if (action === "stop") p.status = "stopped";
    else if (action === "restart" || action === "start") {
      p.status = "starting";
      void sc.io.delay(900).then(() => {
        p.status = "ready";
        p.pid += 7;
        p.startedAt = sc.clock;
        sc.draw();
      });
    } else return false;
    sc.draw();
    return true;
  });

  /* -- 4 collision guard: its pane opens unasked on a pause (from 144 columns) -- */
  const other: Other = {
    title: "Tidy minimap scroll",
    session: "9d03a7e1",
    tool: "Edit",
    mins: 4,
    path: "~/code/conch/ui/src/minimap.js",
    summary: ["- const pad = 2;", "+ const pad = PAD_ROWS;"],
  };
  let collide: "watch" | "paused" | "allowed" = "watch";
  let collidePane: "no" | "unasked" | "asked" = "no";
  let collideSel = -1;
  let allowedAt = -Infinity;
  sc.pane("conch-collision-guard", () => (collidePane === "no" ? null : collisionPane(other, collideSel, collidePane === "asked", th)));
  // The person's answer from the card (Allow / Deny), else the scene's.
  let verdict: "allow" | "deny" | null = null;
  sc.aboves.set("conch-collision-guard", () =>
    collide === "paused" ? collisionBand(other) : collide === "allowed" && sc.clock - allowedAt < 20 ? [decisionBand(verdict ?? "allow", other)] : [],
  );
  sc.reports.set("conch-collision-guard", () => ({
    pending: collide === "paused" ? { path: other.path, by: other.title, session: other.session, tool: other.tool, mins: other.mins, stat: diffstat(other), diff: [...other.summary] } : null,
    last: collide === "allowed" ? { verdict: verdict ?? "allow", path: other.path, by: other.title, at: sc.wallAt(allowedAt) } : null,
  }));
  sc.acts.set("conch-collision-guard", (action) => {
    if (collide !== "paused" || (action !== "allow" && action !== "deny")) return false;
    verdict = action;
    collide = "allowed";
    collidePane = "no";
    allowedAt = sc.clock;
    sc.draw();
    return true;
  });

  /* -- 5 cache keeper: the row, from the first measurement; its Usage pane only on /cache-keeper -- */
  let ctx = 38;
  const TTL = 3600;
  let coldAt = TTL;
  let measured = false;
  const request = () => ((coldAt = sc.clock + TTL), (measured = true));
  const countdown = cacheCountdown;
  sc.aboves.set("conch-cache-keeper", () => (measured ? [cacheRow(ctx, 200, 50, coldAt - sc.clock)] : []));
  sc.reports.set("conch-cache-keeper", () => ({
    ctx: { usedK: ctx, windowK: 200 },
    limits: [{ label: "Weekly", pct: 50, resets: "Fri" }],
    cache: measured ? { coldAt: sc.wallAt(coldAt), ttl: TTL } : null,
  }));

  /* -- 6 touch map: its pane opens unasked at the first file -- */
  const files: Touch[] = [];
  const touch = (kind: TouchKind, path: string, note: string) => {
    if (ON("conch-touch-map")) touchFile(files, path, kind, note, sc.clock);
  };
  sc.pane("conch-touch-map", () => touchPane(files, false));
  sc.aboves.set("conch-touch-map", () => touchBand(files));
  sc.reports.set("conch-touch-map", () => ({
    files: files.map((f) => ({ path: f.path, kinds: [...f.kinds], at: sc.wallAt(f.at), note: f.note, bash: f.bash, count: f.count })),
  }));

  /* -- 7 secret shield: two red rows on a deny; its log pane only on /secret-shield -- */
  let shieldBlocked = 0;
  let shieldAlert: string | null = null;
  sc.aboves.set("conch-secret-shield", () => (shieldAlert ? shieldBand(shieldAlert) : []));
  sc.entries.set("conch-secret-shield", () => (shieldBlocked ? shieldEntry(shieldBlocked, 0) : undefined));
  const shieldEvents: { kind: "blocked" | "masked"; text: string; tool: string; at: number }[] = [];
  sc.reports.set("conch-secret-shield", () => ({
    blocked: shieldBlocked, masked: 0, alert: shieldAlert,
    events: shieldEvents.map((e) => ({ ...e, at: sc.wallAt(e.at) })),
  }));

  /* -- 8 detach: the follow pane opens on the person's /detach (asked) -- */
  let agent: Agent | null = null;
  let detachSel = -1;
  sc.pane("conch-detach", () => (agent ? detachPane(agent) : null));
  sc.aboves.set("conch-detach", () => (agent ? [detachBand(agent, detachSel)] : []));
  sc.entries.set("conch-detach", () => (agent ? `⇱ detached · ${agent.id}` : undefined));
  sc.reports.set("conch-detach", () => ({
    agent: agent ? { id: agent.id, label: agent.label, status: agent.status, last: agent.lines.at(-1)?.text ?? null } : null,
  }));

  /* -- 9 kit guard: the banner, a deny row; its pane opens unasked on a deny -- */
  const KIT: Kit = {
    machines: ["m5max", "m1pro", "nas", "mini", "dev"],
    secrets: ["apple-signing", "ghcr", "spaces", "site", "anthropic-ci", "asc-key", "tailscale", "sentry", "npm", "cloudflare", "postmark", "s3-backup", "sparkle", "testflight", "sonar"],
    change: "@ kxryzmor · trunk main",
  };
  const decisions: KitDecision[] = [];
  let folded = false;
  let kitJJ: string | null = null;
  sc.aboves.set("conch-kit-guard", () => [...kitBanner(KIT, folded), ...(kitJJ ? [kitDenyRow(kitJJ)] : [])]);
  sc.pane("conch-kit-guard", () => (decisions.length ? kitPane(KIT, decisions, sc.clock) : null));
  sc.entries.set("conch-kit-guard", () => "⛭ kit guard on");
  sc.reports.set("conch-kit-guard", () => ({
    state: "on", repo: "conch", path: "~/code/conch", change: KIT.change, machines: KIT.machines.length, secrets: KIT.secrets.length,
    deny: kitJJ && decisions.length ? { ...decisions[decisions.length - 1], at: sc.wallAt(decisions[decisions.length - 1].at) } : null,
    decisions: decisions.map((d) => ({ ...d, at: sc.wallAt(d.at) })),
  }));
  sc.acts.set("conch-kit-guard", (action) => {
    if (action !== "use" && action !== "dismiss") return false;
    kitJJ = null;
    sc.draw();
    return true;
  });
  /* -- 10 auto handoff: far from its range here (60% of a 200k window), it only counts -- */
  sc.entries.set("conch-handoff", () => `⇄ handoff ${ctx}k of 120k`);
  let handoffOff = false;
  sc.reports.set("conch-handoff", () => ({ ...HANDOFF_REST, usedK: ctx, isOff: handoffOff }));
  sc.acts.set("conch-handoff", (action) => {
    if (action !== "on" && action !== "off") return false;
    handoffOff = action === "off";
    sc.draw();
    return true;
  });
  /* -- 12 chat view: nothing of its own in the terminal -- */
  sc.reports.set("conch-chat", () => ({ ...CHAT_REST }));

  /* -- 11 kit desk: one pin left on the design site, main verified a while ago -- */
  let pins = DESK_REST.pins;
  sc.reports.set("conch-kit-desk", () => ({ ...DESK_REST, pins: pins.map((p) => ({ ...p, at: sc.wallAt(0) - 240_000 })) }));
  sc.acts.set("conch-kit-desk", (action, target) => {
    if (action !== "work" && action !== "dismiss") return false;
    pins = pins.map((p) => (p.id === target ? { ...p, isNew: false } : p));
    sc.draw();
    return true;
  });

  /// A prompt: what the mods clear on prompt.submit.
  const submitted = () => {
    if (ON("conch-kit-guard")) folded = true;
    kitJJ = null;
    shieldAlert = null;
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
  if (ON("conch-kit-guard")) {
    await sc.wait(2500);
    folded = true;
    sc.draw();
  }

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
    // The screen goes along as context; the chip turns green, the preview opens.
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
  touch("read", "ui/src/minimap.js", "read · 318 lines");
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
    // Status bridge reads collision guard's pending edit: blocked on the person.
    bridge.set({ state: "blocked", kind: "question", detail: "collision · minimap.js waits for your Allow / Deny" });
    if (Math.max(40, sc.io.cols()) >= DOCK_UNASKED) {
      // Its pane can be placed: it opens with the focus, and the person allows.
      collidePane = "unasked";
      await sc.focus([0], (i) => (collideSel = i), 450);
    } else {
      // It can't: Claude Code's ask dialog; Show diff opens the pane, asked.
      sc.draw();
      await sc.ask("Collision", `minimap.js was changed by '${other.title}' 4m ago. Edit it anyway?`, ["Allow", "Deny", "Show diff"], [2]);
      collidePane = "asked";
      await sc.focus([0], (i) => (collideSel = i), 450);
    }
    // The answer closes the pane; the band says what became of it.
    collidePane = "no";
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
  sc.tool("Bash", "bun run dev &");
  if (ON("conch-process-dock")) {
    // Taken over: a process the dock manages (NO_COLOR, so its log is plain).
    proc = { name: "dev", command: "bun run dev", status: "starting", pid: 48121, startedAt: sc.clock };
    await sc.spin("Running", 900);
    dockLog.push("$ vite", "", "  VITE v6.0.7  ready in 2318 ms");
    proc.status = "ready";
    await sc.spin("Running", 300);
    dockLog.push("", "  ➜  Local:   http://localhost:5173/");
    proc.port = 5173;
    await sc.spin("Running", 300);
    sc.out(...takeoverText(proc, "http://localhost:5173/", dockLog.slice(-3).filter(Boolean)));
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
  bridge.done("Fixed (firstRow clamped at 0); 12/12 pass and the page loads.");
  if (ON("conch-status-bridge")) {
    sc.progress(0);
    sc.notify("Claude is done: fixed the minimap test — 12/12 pass");
  } else sc.note("status bridge off — the tab, notch and Sessions guess from the screen; no done ring, no progress");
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
    decisions.push({ at: sc.clock, command: git, jj: JJ });
    kitJJ = JJ;
    sc.denied(git, KIT_DENY);
  } else if (L.kitHooks) {
    sc.denied(git, "PreToolUse:Bash hook error: [kit hook guard]: git writes bypass jj in a jj repo — use jj commit");
    sc.note("kit guard off — settings.json's own kit hook still denied it (a kit process per tool call); no banner, rules pane or deny row");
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
    shieldAlert = reason;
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
  await sc.type("/detach", 80);
  if (ON("conch-detach")) {
    sc.f.below = [fg(BLUE, `  ❯ /detach   Hand this conversation to a detached Conch agent that keeps working after you quit`)];
    sc.draw();
    await sc.wait(900);
    sc.f.below = [];
    await sc.send();
    submitted();
    sc.f.log.pop();
    await sc.spin("Detaching", 800);
    const label = oneLine(first, 60);
    sc.io.detach({ id: "ag-7f3", live: true, midTurn: true, turns: 4, mtime: Math.floor(Date.now() / 1000), meta: { cwd: "~/code/conch", label, runtime: "claude" } });
    sc.out(...detachText("ag-7f3", label));
    sc.state("done", { msg: "Detached to Conch agent ag-7f3" });
    // The person's /detach: the follow pane opens (asked) and follows.
    agent = { id: "ag-7f3", label, following: true, status: "working", lines: [] };
    await sc.toastIn(["Moved to Conch agent ag-7f3: it keeps working after you quit"], GREEN);
    const lines: Agent["lines"] = [
      { kind: "say", text: "Pushing the dev image, as the conversation left off." },
      { kind: "tool", text: "Bash: docker push ghcr.io/hutsonlabs/conch:dev" },
      { kind: "say", text: "Pushed ghcr.io/hutsonlabs/conch:dev (digest sha256:4f1c9a…e902)." },
      { kind: "done", text: "Pushed conch:dev." },
    ];
    for (const l of lines) {
      await sc.wait(700);
      agent.lines.push(l);
      sc.draw();
      if (agent.lines.length === 1) await sc.toastOut();
    }
    agent.status = "done";
    await sc.toast(["Conch agent ag-7f3 finished"], GREEN, 1200);
  } else {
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
    return !!fn && isOn(mod) && fn(action, target);
  };
  return { key, redraw: () => scene?.draw(), done: run(), act };
}

/// Auto handoff's report on a 200k window, far from its range.
const HANDOFF_REST = {
  phase: "watching", isOff: false, blocked: null, usedK: 0, windowK: 200, startK: 120, latestK: 150, count: 0, held: 0, file: null, keepDays: 14,
};

/// kit desk's report with one pin open, and main verified a while ago.
const DESK_REST = {
  repo: "conch", release: "scripts/release.sh", trace: "http://127.0.0.1:4747/", hasJobs: true, replies: [],
  pins: [{ id: "fa258b", page: "/app/", target: "Editor", text: "the caret should be the accent color", at: 0, isNew: true }],
  jobs: [] as Record<string, unknown>[],
};

/// The chat view's report while no chat is open.
const CHAT_REST = { v: 1, session: "7d2f0c1e-demo", cwd: "~/code/conch", state: "idle", waitingFor: null, open: false };

/// What the mods that are on report at rest, before a session gives them
/// anything to say (the demo shell's `claude mods`, a scene's start, a mod
/// just turned on): status bridge idle, kit guard on in this repo, the
/// shield clean, the account's limits with a cold cache, nothing docked,
/// touched, paused, attached or detached. `on` says which mods are on.
export function idleReports(on: (id: string) => boolean, now = Date.now()): ModReport[] {
  const at: Record<string, Record<string, unknown>> = {
    "conch-status-bridge": {
      state: "idle", kind: null, detail: null, title: "Claude Code", tool: null, since: now,
      session: LIVE_SESSION_ID, turns: 0, inTurn: false, turnAt: now, marks: [], model: SNAPSHOT.model, version: SNAPSHOT.version,
    },
    "conch-pane-mentions": { draft: null, attached: [] },
    "conch-process-dock": { procs: [] },
    "conch-collision-guard": { pending: null, last: null },
    "conch-cache-keeper": { ctx: { usedK: 0, windowK: 200 }, limits: [{ label: "Weekly", pct: 50, resets: "Fri" }], cache: null },
    "conch-touch-map": { files: [] },
    "conch-secret-shield": { blocked: 0, masked: 0, alert: null, events: [] },
    "conch-detach": { agent: null },
    "conch-handoff": { ...HANDOFF_REST },
    "conch-kit-desk": {
      ...DESK_REST, pins: DESK_REST.pins.map((p) => ({ ...p, at: now - 240_000 })),
      jobs: [{ kind: "verify", name: "main @ 7d2f61b0", state: "ok", note: "", startedAt: now - 1500_000, finishedAt: now - 1310_000 }],
    },
    "conch-chat": { ...CHAT_REST },
    "conch-kit-guard": {
      state: "on", repo: "conch", path: "~/code/conch", change: "@ kxryzmor · trunk main", machines: 5, secrets: 16, deny: null,
      decisions: [{ at: now - 20 * 3600_000, command: "git rebase main", jj: "jj rebase -b @ -o 'trunk()'" }],
    },
  };
  return MODS.filter((m) => on(m.id)).map((m) => ({ id: m.id, ...at[m.id] }));
}
