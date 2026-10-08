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
// it where the OSC title lands.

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
/// never does. broadcast.js reads it as "an agent is running in this pane".
export const hasFrame = (raw) => FRAME.test(String(raw ?? "").trim());
