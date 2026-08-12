// XTVERSION (CSI > Ps q) — the standard "what terminal are you?" query, and
// the one identification sequence xterm.js doesn't answer for us (it does
// handle OSC 11 and DECRQM). Pure: terminals.js registers the CSI handler and
// writes whatever this returns back up the PTY; the parsing rules are pinned
// in ui/test/xtversion.test.js.
//
// Answering matters beyond politeness. Claude Code 2.1.228 gates its
// synchronized-output probe (DECRQM 2026) on having got an XTVERSION reply —
// silence there means it never asks, concludes "sync unsupported", and skips
// the xterm.js-family compatibility path it shares with VS Code's terminal.
// See docs/claude-2.1.228-protocol-notes.md §2.

/// The reply to a CSI > Ps q, or null when the sequence isn't a request we
/// should answer (leave those to xterm.js / the next handler).
///
/// `params` is xterm's CSI parameter array. Ps=0 is the only defined request;
/// an omitted parameter arrives as the default 0. Any other Ps belongs to some
/// other extension, so it gets no reply rather than a wrong one.
export function xtversionReply(params, name) {
  const ps = Array.isArray(params) ? params[0] : params;
  // Sub-parameters (number[]) are never valid here.
  if (Array.isArray(ps)) return null;
  if (ps !== 0 && ps !== undefined) return null;
  if (!name) return null;
  // DCS > | <name> ST. ST is written as ESC \ (the 7-bit form) — the 8-bit
  // 0x9C would be a stray byte in a UTF-8 stream.
  return `\x1bP>|${name}\x1b\\`;
}
