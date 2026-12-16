// Tier 1: scrollback that survives a restart even when nothing else does.
//
// A PTY has no resumable state, so the app has always opened a restored
// workspace on empty shells — the geometry came back and the history didn't.
// restart() (terminals.js) already solved the in-process version of this: it
// reads the buffer with captureBuffer, respawns, and writes the old text back
// above a dim "── restarted ──" rule. This module is the same trick across a
// launch: the tail is written to disk while the app is alive and replayed
// into the fresh shell on the way back in.
//
// Deliberately plain text. captureBuffer already drops colours and attributes
// (the vendored xterm has no serialize addon), and the fidelity that survives
// — what you ran, what it printed — is the part worth keeping.
//
// This is the FALLBACK rung of the ladder, and it earns its keep by being the
// rung with no dependencies: no holder, no server, no host support. When Tier 3
// works, the snapshot is a belt-and-braces second copy; when Tier 3 is
// unavailable or a session died, it is the only thing standing between a
// restart and an empty screen.

/// How much history to carry. The cap is on lines and on bytes because either
/// one alone has a bad case: 2 000 lines of minified JSON is megabytes, and a
/// 2 MB cap on 2 000 000 one-character lines is a slow xterm write. Trimming
/// takes from the TOP — the tail is the part you were just looking at.
export const MAX_LINES = 2000;
export const MAX_BYTES = 256 * 1024;

/// Trim `lines` to the caps, keeping the end. Returns { lines, truncated }.
export function trimTail(lines, { maxLines = MAX_LINES, maxBytes = MAX_BYTES } = {}) {
  const src = Array.isArray(lines) ? lines.filter((l) => typeof l === "string") : [];
  let out = src.length > maxLines ? src.slice(src.length - maxLines) : src;
  let truncated = out.length < src.length;
  // Walk back from the end until the byte budget is spent. `length` is close
  // enough to a byte count for a budget (UTF-16 units under-count astral
  // pairs and over-count nothing) and avoids encoding the whole buffer.
  let bytes = 0;
  let start = out.length;
  while (start > 0) {
    const next = bytes + out[start - 1].length + 1; // +1 for the newline
    if (next > maxBytes) break;
    bytes = next;
    start--;
  }
  if (start > 0) {
    out = out.slice(start);
    truncated = true;
  }
  return { lines: out, truncated };
}

/// The logical lines a snapshot keeps, read from the BOTTOM of an xterm
/// buffer (`buf`: xterm's `term.buffer.normal`, or anything with `length` and
/// `getLine(y)` → `{ isWrapped, translateToString(trimRight) }`).
///
/// captureBuffer (terminals.js) walks the whole buffer top to bottom —
/// 10 000 rows of scrollback per pane by default — and trimTail then throws
/// all but the last 2 000 lines away. This walks up from the end and stops
/// once the caps are reached, so a snapshot costs the tail, not the buffer.
/// Soft-wrapped rows (isWrapped) are rejoined into the logical line they
/// continue, and trailing blank lines are dropped, exactly as captureBuffer
/// does.
///
/// It keeps ONE line beyond whichever cap is hit, so trimTail at restore
/// still sees that something was cut and draws its "earlier output trimmed"
/// rule: trimTail(readTail(buf)) equals trimTail(captureBuffer(term)).
export function readTail(buf, { maxLines = MAX_LINES, maxBytes = MAX_BYTES } = {}) {
  const out = []; // newest first
  let bytes = 0;
  let tail = ""; // wrapped continuation rows seen so far, below the current row
  for (let y = (buf?.length ?? 0) - 1; y >= 0; y--) {
    const row = buf.getLine(y);
    if (!row) continue;
    const text = row.translateToString(true) + tail;
    // A wrapped row continues the one above it; the top row of the buffer
    // starts a line whatever it says (its head scrolled off).
    if (row.isWrapped && y > 0) {
      tail = text;
      continue;
    }
    tail = "";
    if (!out.length && text === "") continue; // trailing blank lines
    out.push(text);
    bytes += text.length + 1;
    if (out.length > maxLines || bytes > maxBytes) break;
  }
  return out.reverse();
}

const dim = (s) => `\x1b[2m${s}\x1b[0m`;

/// A dim full-width-ish rule with a centred label, matching the "── restarted
/// ──" divider restart() already writes so restored history reads the same
/// way whichever path produced it.
const rule = (label) => dim(`── ${label} ──`);

/// Human-readable age, coarse on purpose: the useful question about restored
/// scrollback is "is this from a moment ago or from last week", and a precise
/// timestamp invites reading it as live output.
export function agoLabel(savedAt, now = Date.now()) {
  const secs = Math.max(0, Math.round((now - savedAt) / 1000));
  if (!isFinite(secs)) return "earlier";
  if (secs < 90) return "just now";
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

/// Build the bytes written into a pane before its shell's own output starts.
///
/// `mode` names WHY we are replaying, because the two cases mean different
/// things to the reader and the marker is the only thing that tells them
/// apart:
///   "replay"  — the shell is gone; everything above the rule is all that is
///               left of it, and the prompt below is a brand-new shell.
///   "attach"  — the shell survived and is about to replay its own scrollback
///               below. The snapshot is then a second copy of (roughly) the
///               same text, so it is labelled as a pre-restart snapshot
///               rather than passed off as continuous history.
///
/// Returns null when there is nothing worth writing — the caller treats that
/// as "spawn normally".
export function buildPreamble(snapshot, { mode = "replay", now = Date.now() } = {}) {
  if (!snapshot) return null;
  const { lines, truncated } = trimTail(snapshot.tail);
  if (!lines.length) return null;
  const when = snapshot.savedAt ? agoLabel(snapshot.savedAt, now) : "earlier";
  const head = truncated ? rule("earlier output trimmed") + "\r\n" : "";
  // A re-attached session gets no rule: the shell is the same one, its own
  // repaint takes over the visible screen, and the reconnect is shown by the
  // veil's progress bar (terminals.js spawnRestoring) rather than narrated in
  // the scrollback. A shell that is gone still says so — old output above a
  // brand-new prompt must not read as that prompt's.
  const foot = mode === "attach" ? "" : rule(`restored from ${when} · new shell below`) + "\r\n";
  return head + lines.join("\r\n") + "\r\n" + foot;
}

/// The rules buildPreamble writes, as captureBuffer reads them back: plain
/// text, the dim SGR gone. Matched whole-line so output that merely mentions
/// "live session below" is left alone.
const ATTACH_RULE = /^── snapshot from .+ · live session below ──$/;
const MARKER_RULE =
  /^── (?:restored from .+ · new shell below|snapshot from .+ · live session below|earlier output trimmed|reconnected(?: · new shell)?|new shell below) ──$/;

/// How far back an attach rule's overlap is looked for. A re-attach repaints
/// the holder's visible screen, so the overlap is one screenful; this is a generous
/// bound on that which keeps the search cheap on a 2 000-line tail.
const MAX_OVERLAP = 500;

/// The longest k such that the last k lines of `above` equal the first k of
/// `below` (trailing pad ignored), up to MAX_OVERLAP.
function overlap(above, below, from) {
  const max = Math.min(above.length, below.length - from, MAX_OVERLAP);
  outer: for (let k = max; k > 0; k--) {
    for (let j = 0; j < k; j++) {
      if (above[above.length - k + j].trimEnd() !== below[from + j].trimEnd()) continue outer;
    }
    return k;
  }
  return 0;
}

/// Remove earlier launches' restore markers from a tail, so a pane relaunched
/// five times shows one rule — the one this launch writes — not five stacked
/// in its scrollback.
///
/// Only the rule lines go; the history above every rule stays. That matters
/// most for an "attach" rule: a holder's snapshot draws on xterm's main screen and a
/// re-attach repaints just its visible screen, never its history, so the
/// text above the rule is the ONLY copy of everything older. What the
/// repaint does duplicate — the screenful at the end of the text above, met
/// again at the start of the text below — is dropped once, so it doesn't
/// double on every relaunch.
export function stripMarkers(lines) {
  const src = Array.isArray(lines) ? lines.filter((l) => typeof l === "string") : [];
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const line = src[i].trim();
    if (ATTACH_RULE.test(line)) {
      out.length -= overlap(out, src, i + 1);
      continue;
    }
    if (MARKER_RULE.test(line)) continue;
    out.push(src[i]);
  }
  return out;
}

/// What gets written to disk for a pane. Kept small and JSON-shaped: the
/// snapshot is a convenience, never load-bearing, so a corrupt or missing one
/// must degrade to "empty shell" and never to "failed boot".
export function makeSnapshot(tail, { cwd = null, title = null, now = Date.now() } = {}) {
  const { lines } = trimTail(stripMarkers(tail));
  return { v: 1, savedAt: now, cwd: cwd ?? null, title: title ?? null, tail: lines };
}

/// Validate a snapshot read back off disk. Anything unrecognised returns null
/// rather than throwing — see above.
export function parseSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.v !== 1 || !Array.isArray(raw.tail)) return null;
  const savedAt = typeof raw.savedAt === "number" && isFinite(raw.savedAt) ? raw.savedAt : 0;
  return {
    savedAt,
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    title: typeof raw.title === "string" ? raw.title : null,
    // Snapshots saved before stripMarkers existed still carry the pile.
    tail: stripMarkers(raw.tail),
  };
}
