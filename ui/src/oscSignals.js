// The OSC sequences a program uses to say something about itself to the tab
// it runs in — pure parsing only; terminals.js registers the handlers and
// paints the result on the tab strip. Nothing here reaches outside the app:
// no OS banner, no dock badge (noFleetNotify.test.js).
//
//   OSC 9;4;<st>[;<pct>]   ConEmu progress (curl, winget, cargo, Claude Code)

/// The progress report in an OSC 9 payload, or null when the payload isn't
/// one. ConEmu's states: 0 clear, 1 percent, 2 error (percent optional),
/// 3 indeterminate, 4 paused — shown as clear, a paused bar reads as stuck.
/// A payload that starts like a report but isn't a valid one comes back as
/// `{ state: "invalid" }`: ignored by the caller, but never taken for text.
export function parseProgress(data) {
  if (typeof data !== "string" || !/^4(;|$)/.test(data)) return null;
  const invalid = { state: "invalid" };
  const parts = data.split(";").slice(1);
  if (parts.length > 2) return invalid;
  const [st, raw = ""] = parts;
  if (!/^[0-4]$/.test(st ?? "")) return invalid;
  if (st === "0" || st === "4") return { state: "clear" };
  if (st === "3") return { state: "indeterminate" };
  if (raw !== "" && !/^\d+$/.test(raw)) return invalid;
  const pct = raw === "" ? null : Math.min(100, Number(raw));
  if (st === "1") return { state: "value", pct: pct ?? 0 };
  return { state: "error", pct };
}

const RANK = { error: 3, indeterminate: 2, value: 1 };

/// What a tab shows given its shells' progress (null where a shell has none):
/// an error outranks a spinner, a spinner a percent, and of two percents the
/// one furthest behind is what the tab is still waiting on.
export function tabProgress(list) {
  let best = null;
  for (const p of list) {
    if (!p || !RANK[p.state]) continue;
    if (!best || RANK[p.state] > RANK[best.state]) best = p;
    else if (p.state === "value" && best.state === "value" && p.pct < best.pct) best = p;
  }
  return best;
}
