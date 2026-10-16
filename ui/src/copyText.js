// Pure helpers behind terminal copying: OSC 52 decoding and the "what did I
// just copy" summary. No DOM, so ui/test can pin them.

/// Cap on an OSC 52 payload's base64, ~3 MB of text. A program that sends
/// more is either broken or not copying for a person; refusing beats freezing
/// the webview on a decode.
export const OSC52_MAX_B64 = 4 * 1024 * 1024;

/// Decode an OSC 52 body — `Pc;Pd`, selection letters then base64 — into the
/// text a program asked to copy, or null when there is nothing to put on the
/// clipboard. `?` (a read request) is always refused: answering it would hand
/// the clipboard to anything that can print to the terminal, an ssh'd host
/// or a `cat` of a hostile file included. An empty or undecodable body is
/// null too; xterm-style "clear the clipboard" is not worth honouring.
export function parseOsc52(data, max = OSC52_MAX_B64) {
  const s = String(data ?? "");
  const semi = s.indexOf(";");
  if (semi < 0) return null;
  const b64 = s.slice(semi + 1).replace(/\s+/g, "");
  if (!b64 || b64 === "?" || b64.length > max) return null;
  let bin;
  try {
    bin = atob(b64);
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const text = new TextDecoder("utf-8").decode(bytes);
  return text || null;
}

/// The toast for a copy: how much went, and how it starts and ends, so a
/// wrong grab (half a line, the gutter, one row short) shows at a glance
/// instead of at the paste. `from` names who copied when it wasn't the user's
/// own selection ("the program" for OSC 52).
export function copySummary(text, { from = "", width = 48 } = {}) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = s.split("\n");
  // A trailing newline (a line selection, a yank of whole lines) adds no row
  // the user would count.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const n = lines.length;
  const clip = (t) => {
    const one = t.replace(/\t/g, " ").trim();
    return one.length > width ? `${one.slice(0, width - 1)}…` : one;
  };
  const who = from ? `${from} copied` : "Copied";
  if (n === 1) {
    const one = clip(lines[0]);
    return one ? `${who} “${one}”` : `${who} ${s.length} blank character${s.length === 1 ? "" : "s"}`;
  }
  const first = clip(lines.find((l) => l.trim()) ?? "");
  const last = clip([...lines].reverse().find((l) => l.trim()) ?? "");
  const range = first === last ? `“${first}”` : `“${first}” … “${last}”`;
  return `${who} ${n} lines: ${range}`;
}
