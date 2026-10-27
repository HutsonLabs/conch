// What the notch (notch.js) shows, as plain functions of the state the main
// window pushes (notchSync.js): the collapsed bar's glyph and count, whether
// the overlay is up at all, and how an ask reads.

/// Statuses that put the overlay up: an agent at work, one that needs you,
/// one that just finished or failed.
const LIVE = new Set(["working", "waiting", "error", "done"]);

/// The bar's glyph: the most urgent status any card has.
export function glyphOf(cards, asks) {
  if (asks?.length || cards.some((c) => c.status === "waiting")) return "waiting";
  if (cards.some((c) => c.status === "error")) return "error";
  if (cards.some((c) => c.status === "working")) return "working";
  if (cards.some((c) => c.status === "done")) return "done";
  return "idle";
}

/// The bar's count: what's working or waiting, the asks among them.
export function countOf(cards, asks) {
  const busy = cards.filter((c) => c.status === "working" || c.status === "waiting").length;
  return Math.max(busy, asks?.length ?? 0);
}

/// Whether the overlay shows at all: something to look at, or a hand on it.
export const shouldShow = (cards, asks, expanded) =>
  expanded || !!asks?.length || cards.some((c) => LIVE.has(c.status));

/// The verb for an ask's tool, as the Sessions cards word it.
const VERBS = { Bash: "run", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write", WebFetch: "fetch", Read: "read" };

/// "Bash wants to run", "Edit wants to edit", "mcp__x wants to use".
export const askVerb = (tool) => `wants to ${VERBS[tool] ?? "use"}`;

/// The last path segment of a cwd: the project an ask comes from.
export const baseName = (path) => String(path ?? "").replace(/\/+$/, "").split("/").pop() || String(path ?? "");

/// Where an ask comes from: the session's card when one matches, else its
/// directory, with the host.
export function askWhere(ask, cards) {
  const card = cards.find((c) => c.claudeId && c.claudeId === ask.sessionId && c.hostKey === ask.hostKey);
  const name = card?.name ?? baseName(ask.cwd);
  const host = card?.host ?? ask.hostLabel ?? "";
  return host ? `${name} · ${host}` : name;
}

/// A card's second line: what it's doing, or its status in words.
export function cardLine(c) {
  if (c.status === "waiting") return c.ask?.target ? `Waiting · ${c.ask.target}` : "Waiting on you";
  if (c.status === "error") return "Stopped on an error";
  if (c.status === "done") return "Finished";
  if (c.status === "working") return c.detail || c.doing || "Working";
  return "Idle";
}

/// The collapsed bar's width: the notch with room either side for the glyph
/// and the count, or a small pill where there is no notch.
export const collapsedWidth = (geometry) => (geometry?.hasNotch ? geometry.notchWidth + 2 * 40 : 96);

/// The expanded panel's width.
export const expandedWidth = (geometry) => Math.max(collapsedWidth(geometry), 420);
