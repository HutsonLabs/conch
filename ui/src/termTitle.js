// Terminal tab labels, minus the animation.
//
// A TUI that wants to look busy animates the *title*: Claude Code sets
// `${frame} ${title}` and swaps the frame every 960 ms, with `✳` as the idle
// prefix. Every swap arrives as an OSC 0/2 title change, so a pane running an
// agent hands us a "new" title twice a second for a name that hasn't changed —
// and each one re-renders the tab strip. That's the tab-bar jitter Claude Code
// 2.1.228 tried to reduce from its side by picking calmer glyphs; stripping the
// frame fixes it from ours, for every TUI that does this.
//
// Pure so it can be pinned in ui/test/termTitle.test.js — terminals.js applies
// it where the OSC title lands. The same title, with the command OSC 133 saw
// start, is how the app tells a pane running an agent from a shell
// (isAgentPane): the Sessions view, the run gutter and the Ports watch ask.

/// Leading spinner/idle frames, all the generations we might meet:
///   ◐ ◑  Claude Code 2.1.228+
///   ⠂ ⠐  Claude Code through 2.1.227 (braille)
///   ✳ ✳  the idle prefix (U+2733, and the U+2732 variant)
/// The trailing whitespace is required — a title that merely *starts* with one
/// of these as a real character (no space after) is left alone.
const FRAME = /^[◐◑⠂⠐✳✲][ \t ]+/;

/// A title with no name in it at all — just the animation. Whether a lone
/// glyph is a frame or a name doesn't matter here: either way there is nothing
/// to label a tab with.
const FRAME_ONLY = /^[◐◑⠂⠐✳✲\s]*$/;

/// The stable name inside an animated title. Returns "" when nothing is left,
/// which the caller turns into its own placeholder.
export function cleanTitle(raw) {
  const s = String(raw ?? "").trim();
  if (FRAME_ONLY.test(s)) return "";
  // One frame, not a loop: the format is a single prefix, and repeating the
  // strip would eat a title that legitimately begins with one of these glyphs.
  return s.replace(FRAME, "").trim();
}

/// Whether a raw title carries the animated frame at all — the convention an
/// agent TUI uses to look busy (and idle), which an ordinary shell's title
/// never does. isAgentPane (below) reads it as "an agent is running in this
/// pane".
export const hasFrame = (raw) => FRAME.test(String(raw ?? "").trim());

/// Agent CLIs by the name they're run as. Matched against the first word of
/// the pane's title and of the command it is running (OSC 133), so a shell
/// title like "claude ~/repo" counts and "claudette.txt — vim" doesn't.
export const AGENT_NAMES = new Set([
  "claude", "claude-code", "codex", "gemini", "aider", "opencode", "amp",
  "goose", "crush", "qwen", "cursor-agent", "copilot",
]);

// Words that run the next one rather than being the program: `npx claude`,
// `env FOO=1 claude`, `exec claude --resume`.
const LAUNCHERS = new Set([
  "npx", "bunx", "pnpx", "pnpm", "yarn", "dlx", "exec", "command", "env",
  "nohup", "time", "sudo", "caffeinate",
]);

/// The program a command line runs: launchers, VAR=value assignments and
/// flags skipped, path and npm scope and @version stripped — so
/// `npx -y @anthropic-ai/claude-code@latest` is "claude-code".
export function programOf(command) {
  for (const tok of String(command ?? "").trim().split(/\s+/)) {
    if (!tok || tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    // The path strip also takes an npm scope ("@anthropic-ai/"); a token that
    // is nothing but "@something" is left whole rather than emptied.
    const name = (tok.replace(/^.*\//, "").replace(/@[^@]*$/, "") || tok).toLowerCase();
    if (LAUNCHERS.has(name)) continue;
    return name;
  }
  return "";
}

/// Whether a pane looks like it is running an agent TUI. Two signals, either
/// enough:
///   title    the raw OSC title. An animated frame (termTitle.js) is the
///            agent convention outright; otherwise its first word is checked
///            against AGENT_NAMES.
///   command  what the shell is running right now (OSC 133 C, cmdSpans
///            running()) — the earlier and surer signal when integration is on.
export function isAgentPane({ title = "", command = "" } = {}) {
  if (hasFrame(title)) return true;
  const word = cleanTitle(title).split(/\s+/)[0]?.toLowerCase().replace(/[:,]$/, "") ?? "";
  if (AGENT_NAMES.has(word)) return true;
  if (/^claude code\b/i.test(cleanTitle(title))) return true;
  return AGENT_NAMES.has(programOf(command));
}
