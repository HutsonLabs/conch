// Friendly rewrites for error result frames whose raw text is accurate but
// cryptic. Pure: claude.js renders whatever comes back; unmatched errors pass
// through untouched. Sources: docs/claude-2.1.226-protocol-notes.md §3 (the
// gateway's billing_error wording) and §5 (the headless auto-mode abort
// literal).

const AUTO_ABORT = "auto mode classifier request refused by the safety safeguard";

/// The human-readable text of an error `result` frame, whichever field the CLI
/// put it in. Most errors arrive as `result`; the fatal ones don't have that
/// field at all and carry the sentence in `errors[]` instead — the stream-write
/// failure and the internal-error exit that 2.1.228 added (notes §1), plus the
/// older sandbox-unavailable path. Falling through to `subtype` there would
/// print a bare "error_during_execution" and drop the only explanation there is
/// (a full disk, a broken FIFO on a detached agent). Null = the frame said
/// nothing beyond its subtype, which is the caller's fallback.
export function resultErrorText(m) {
  const raw = typeof m?.result === "string" ? m.result.trim() : "";
  if (raw) return raw;
  const errs = Array.isArray(m?.errors)
    ? m.errors.map((e) => (typeof e === "string" ? e : String(e ?? ""))).filter(Boolean)
    : [];
  return errs.length ? errs.join("\n") : null;
}

/// Returns { text, hint } — `text` replaces the err-line body, `hint` (when
/// present) renders as a muted follow-up line. Null = no rewrite.
export function explainResultError(raw) {
  const s = String(raw ?? "");
  if (s.includes(AUTO_ABORT)) {
    return {
      text: "Auto mode stopped itself: its permission classifier was refused by a safety filter.",
      hint: "Switch this conversation to default permissions (or accept edits) and retry — the prompt itself is fine.",
    };
  }
  // Gateway spend cap: "spend limit reached (<period>; resets <ts> UTC)"
  // optionally followed by " — <operator message>".
  const m = s.match(/spend limit reached \(([^;)]+); resets ([^)]+)\)(?:\s*[—-]\s*(.+))?/i);
  if (m) {
    return {
      text: `Spend limit reached (${m[1].trim()}) · resets ${m[2].trim()}`,
      // The 429 body is JSON, so a greedy capture drags the closing `"}}` of
      // the enclosing object into the operator's message — strip that remnant.
      hint:
        m[3]?.replace(/"?\s*[}\]]*\s*$/, "").trim() ||
        "Set by your gateway operator; sessions resume when the period resets.",
    };
  }
  return null;
}
