// What the notch (notch.js) shows, as plain functions of the state the main
// window pushes (notchSync.js): the collapsed bar's glyph and count, whether
// the overlay is up at all, and how an ask reads.
//
// Beside the agents' cards it shows programs that report their status with
// OSC 7501 (programStatus.js, #61): each record becomes a card of its own,
// marked `program`, whose status the bar counts like an agent's (`blocked`
// reads as waiting), named by its `app` so it can't pass for an agent.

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

/// OSC 7501 states as the cards' statuses.
const PROGRAM_STATUS = { idle: "idle", working: "working", blocked: "waiting", done: "done", error: "error" };

/// What a blocked program waits for, in words.
const KINDS = { permission: "Needs your approval", question: "Has a question", auth: "Needs a login" };

/// Text a program sent, for showing outside the terminal: no direction
/// overrides or invisible formatting (the protocol's Security section).
const plain = (s) => (s == null ? null : String(s).replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ""));

/// The panes' program status records (programStatus.js programStatuses)
/// as notch cards: one per record, its `app` from the nearest record above
/// it that has one, named by its title or the pane's.
export function programCards(programs) {
  const out = [];
  for (const p of programs ?? []) {
    const byId = new Map(p.records.map((r) => [r.id ?? "", r]));
    const appOf = (r) => {
      for (let id = r.id ?? ""; ; id = id.includes("/") ? id.slice(0, id.lastIndexOf("/")) : "") {
        const a = byId.get(id)?.app;
        if (a) return a;
        if (!id) return null;
      }
    };
    for (const r of p.records) {
      const status = PROGRAM_STATUS[r.state];
      if (!status) continue;
      out.push({
        id: `${p.termId}|${r.id ?? ""}`,
        program: true,
        termId: p.termId,
        name: plain(r.title) || p.name || "Shell",
        host: p.host ?? "",
        app: plain(appOf(r)),
        status,
        kind: r.kind ?? null,
        progress: r.progress ?? null,
        msg: plain(r.msg),
      });
    }
  }
  return out;
}

/// A card's second line: what it's doing, or its status in words.
export function cardLine(c) {
  if (c.program) return programLine(c);
  if (c.status === "waiting") return c.ask?.target ? `Waiting · ${c.ask.target}` : "Waiting on you";
  if (c.status === "error") return "Stopped on an error";
  if (c.status === "done") return "Finished";
  if (c.status === "working") return c.detail || c.doing || "Working";
  return "Idle";
}

/// A program's line: its message, else its state in words, with its
/// progress while it has one.
function programLine(c) {
  const words =
    c.status === "waiting" ? (KINDS[c.kind] ?? "Waiting on you")
    : c.status === "error" ? "Failed"
    : c.status === "done" ? "Finished"
    : c.status === "working" ? "Working"
    : "Idle";
  const line = c.msg || words;
  return c.progress != null && (c.status === "working" || c.status === "waiting") ? `${line} · ${c.progress}%` : line;
}

/// How a card's row reads (notch.js rowEl): its classes, glyph, name, host,
/// the program's tag (none for an agent) and its line.
export function rowParts(c) {
  return {
    cls: `row ${c.program ? "program " : ""}${c.status}`,
    glyph: `glyph ${c.status}`,
    name: c.name,
    host: c.host,
    tag: c.program ? c.app || "program" : null,
    what: cardLine(c),
  };
}

/// The collapsed bar's width: the notch with room either side for the glyph
/// and the count, or a small pill where there is no notch.
export const collapsedWidth = (geometry) => (geometry?.hasNotch ? geometry.notchWidth + 2 * 40 : 96);

/// The expanded panel's width.
export const expandedWidth = (geometry) => Math.max(collapsedWidth(geometry), 420);
