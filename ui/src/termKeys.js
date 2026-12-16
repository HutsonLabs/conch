// Keys the terminal reads before xterm does (terminals.js onTermKey, and the
// quick terminal): which Option key is Meta, and Shift+Enter in an agent.
// Pure, so bun pins them (ui/test/termKeys.test.js).
//
// Option as Meta. It used to be hard-wired on, which is right for a US layout
// (⌥b, ⌥f, ⌥↩ reach readline and the agents as ESC-prefixed keys) and wrong
// for every layout that types characters with Option: on UK, German and
// similar keyboards `#`, `@`, `[` and `{` are Option chords, and with Option
// as Meta they could not be typed at all. Settings ▸ Terminal ▸ Option as Meta
// (termOptionMeta) picks:
//   "both" — either Option is Meta (the old behavior, still the default)
//   "left" — the left Option is Meta, the right one types characters (the
//            iTerm2 / Terminal.app split)
//   "off"  — Option types characters; nothing is Meta
// xterm has one switch (macOptionIsMeta) and reads it on every keydown, and a
// key event doesn't say which Option is held, so "left" follows the modifier
// keys' own keydown/keyup (event.code AltLeft / AltRight) and flips the
// switch before xterm sees the chord.

export const OPTION_META_MODES = ["both", "left", "off"];

/// Fold one key event into `held` ({ left, right }: which Option keys are
/// down). An event with no altKey clears both — a keyup lost to a focus
/// change must not leave Meta stuck on.
export function trackOption(held, ev) {
  if (!ev) return held;
  if (ev.code === "AltLeft") held.left = ev.type !== "keyup";
  else if (ev.code === "AltRight") held.right = ev.type !== "keyup";
  else if (!ev.altKey) held.left = held.right = false;
  return held;
}

/// macOptionIsMeta for `mode` with these Option keys down. "left" with both
/// held types characters: the right one asked for that.
export function optionIsMeta(mode, held = {}) {
  if (mode === "off") return false;
  if (mode === "left") return !!held.left && !held.right;
  return true; // "both", and anything unknown: the long-standing default
}

/// What ⌥↩ sends with Option as Meta: ESC CR. Claude Code (and the other
/// agent TUIs) read it as "newline, don't submit".
export const ALT_ENTER = "\x1b\r";

/// Is this Shift+Enter, and nothing else held? Shift+Enter sends CR in xterm,
/// the same as ↩, so in an agent it submitted half a thought. In a pane
/// running one (terminals.js asks) it sends ALT_ENTER instead; anywhere else it
/// stays ↩ — a shell's readline has no use for ESC CR (bash rings the bell).
export const isShiftEnter = (ev) =>
  !!ev && ev.key === "Enter" && ev.shiftKey && !ev.altKey && !ev.ctrlKey && !ev.metaKey;
