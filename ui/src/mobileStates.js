// The iPhone's one state vocabulary, pure (ui/test/mobileStates.test.js):
// what an agent or a server is doing, as shape + word + colour, never colour
// alone (design/plans/iphone-redesign.md §3, "States across screens"; F3).
//
//   waiting   a filled peach dot       "Waiting on you"
//   working   a turning ring           "Working" / "Connecting"  (still under Reduce Motion)
//   done      a check                  "Done" (a server: a dot, "Connected")
//   ended     Done's check             "Ended · 21:27"  (Q20: grouped under Done recently)
//   error     a triangle               "Disconnected"  (an error agent isn't on Now)
//   unknown   an empty ring            no word; VoiceOver: "status unknown"
//                                      (offline: not down, just not known)
//
// A server's connection is conch-server's: SSH only starts it (the first
// connect stage, connectStages.js), so no word here says SSH, and a
// connected server reads "Connected", its label "connected to conch-server".
// A server that was never connected (Add server) is NOT_CONNECTED.
//
// `glyph` names the shape states.css draws (`.m-glyph.<glyph>`), `tone` the
// colour role, `word` what the screen prints and `label` what VoiceOver says
// (accessibility.html H: "claude in term.hut, waiting on you").
//
// Inputs: an agent card (agentModel.js / agentSessions.js: `status` is
// waiting | working | error | done | idle), or a server's remote status entry
// (remoteStatus.js: `state` is connecting | connected | reconnecting |
// disconnected). Nothing here answers, stops or removes an agent.

const S = (kind, word, glyph, tone, label = word.toLowerCase()) => ({ kind, word, glyph, tone, label });

const UNKNOWN = S("unknown", "", "pending", "muted", "status unknown");

/// A server that has never been connected (Add server): an empty ring,
/// "Not connected".
export const NOT_CONNECTED = S("unknown", "Not connected", "pending", "muted");
const CONNECTING = S("working", "Connecting", "working", "working");
const DISCONNECTED = S("error", "Disconnected", "error", "error");

const AGENT = {
  waiting: S("waiting", "Waiting on you", "waiting", "waiting"),
  working: S("working", "Working", "working", "working"),
  done: S("done", "Done", "done", "done"),
  // Quiet past "recent": still finished; the brief has no fifth agent state.
  idle: S("done", "Done", "done", "done"),
  // A screen read that failed: the brief's error state. A dead pane (its
  // process exited) is marked `ended` on the card and reads Ended instead.
  error: DISCONNECTED,
};

const SERVER = {
  connected: S("done", "Connected", "ok", "done", "connected to conch-server"),
  connecting: CONNECTING,
  // states C: the title says Disconnected; the banner says it's reconnecting.
  reconnecting: DISCONNECTED,
  disconnected: DISCONNECTED,
};

/// A time as the mockups print it: always 24-hour, local, no leading zero on
/// the hour ("9:27", "21:27"), whatever the locale. Null without a time.
export function endedTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/// Has this agent card's process ended? An explicit `ended` (status, or the
/// flag agentSessions.js sets on a dead pane's card), or a detached agent
/// whose row says it is no longer live.
const isEnded = (c) => c.status === "ended" || c.ended === true || (c.detached === true && c.row?.live === false);

/// When it ended, in ms: `endedAt` if the card has one, else its last
/// activity (seconds, as the cards carry it).
const endedAtOf = (c) => (typeof c.endedAt === "number" ? c.endedAt : typeof c.activity === "number" ? c.activity * 1000 : null);

function ended(c) {
  const t = endedTime(endedAtOf(c));
  return t ? S("ended", `Ended · ${t}`, "done", "done", `ended at ${t}`) : S("ended", "Ended", "done", "done");
}

function serverState(entry, offline) {
  if (offline) return UNKNOWN;
  return SERVER[entry?.state] ?? UNKNOWN;
}

/// The state of an agent card or a server entry:
/// `{ kind, word, glyph, tone, label }`.
///
/// Options: `server` — the card's server entry; until it is connected the
/// session's title reads the server's state (states B: Connecting; C:
/// Disconnected). `offline` — no network: every server is unknown (states E).
export function stateOf(x, { server = null, offline = false } = {}) {
  if (!x || typeof x !== "object") return UNKNOWN;
  if ("status" in x && !("state" in x)) {
    if (offline) return UNKNOWN;
    if (server && server.state !== "connected") return serverState(server, false);
    if (isEnded(x)) return ended(x);
    return AGENT[x.status] ?? UNKNOWN;
  }
  if ("state" in x) return serverState(x, offline);
  return UNKNOWN;
}

/// Now's groups, in order, with the section heads the mockups print.
export const GROUPS = [
  { id: "waiting", title: "Waiting on you" },
  { id: "working", title: "Working" },
  { id: "done", title: "Done recently" },
];

/// The Now group a state's kind goes under: ended joins Done recently (Q20);
/// error agents are hidden from Now, and unknown is in none (a dead server's
/// rows aren't listed, Q14).
export function groupOf(kind) {
  switch (kind) {
    case "waiting":
    case "working":
    case "done":
      return kind;
    case "ended":
      return "done";
    default:
      return null;
  }
}
