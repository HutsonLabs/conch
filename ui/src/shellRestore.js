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
// rung with no dependencies: no tmux, no server, no host support. When Tier 3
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
  const foot =
    mode === "attach"
      ? rule(`snapshot from ${when} · live session below`)
      : rule(`restored from ${when} · new shell below`);
  return head + lines.join("\r\n") + "\r\n" + foot + "\r\n";
}

/// The rules buildPreamble writes, as captureBuffer reads them back: plain
/// text, the dim SGR gone. Matched whole-line so output that merely mentions
/// "live session below" is left alone.
const ATTACH_RULE = /^── snapshot from .+ · live session below ──$/;
const MARKER_RULE =
  /^── (?:restored from .+ · new shell below|snapshot from .+ · live session below|earlier output trimmed) ──$/;

/// Remove earlier launches' restore markers from a tail, so a pane relaunched
/// five times shows one rule — the one this launch writes — not five stacked
/// in its scrollback.
///
/// An "attach" rule says everything above it is a pre-restart copy of what
/// the live session replays below it, so the copy goes with the rule: kept,
/// it would be snapshotted again and duplicate itself on every relaunch. A
/// "restored" rule sits under the only remaining history of a shell that is
/// gone, so just the rule goes and the history stays.
export function stripMarkers(lines) {
  const src = Array.isArray(lines) ? lines.filter((l) => typeof l === "string") : [];
  let from = 0;
  for (let i = src.length - 1; i >= 0; i--) {
    if (ATTACH_RULE.test(src[i].trim())) {
      from = i + 1;
      break;
    }
  }
  return src.slice(from).filter((l) => !MARKER_RULE.test(l.trim()));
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
