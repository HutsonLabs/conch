// Stable shell identity — the prerequisite for surviving a restart.
//
// Historically a shell's `termId` was a per-run counter (`t1`, `t2`, …): ids
// "never reused within a run", restarting at t1 with every page load, and
// splitTree.serialize deliberately threw them away ("a leaf serializes to 0")
// because a PTY had nothing to restore into anyway. Once a shell outlives the
// app — a zmx session on the host, a scrollback snapshot on disk — that
// counter becomes actively harmful: nothing on the second launch can say
// which surviving shell belongs to which pane, so every launch would strand a
// fresh daemon per pane and never collect the last one's.
//
// So a pane gets a durable key, minted once, persisted in the split tree next
// to the ratios, and reused for the pane's whole life across launches. The
// shape copies mintAgentId (agents.js) for the same reason it does: a handle
// we need before anything downstream has reported an identity.
//
// Randomness, not position, is what makes the key safe. A key derived from a
// pane's place in the tree would collide the moment two clients restored the
// same layout — and a served browser page keeps its own uistate, so it does
// restore the same layout as the webview. Minting per pane means two clients
// can never mint the same key, which is exactly the property `bootId` used to
// buy for the old counter ids.

/// A pane's durable key. `sh_` marks it as a shell, distinct from `ag_`
/// agents, in logs and in the host's session list.
export function mintPaneKey() {
  return "sh_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/// Keys we are willing to read back out of persisted state. Deliberately
/// narrower than the session-name guard below: this is the shape WE mint, and
/// anything else in uistate is either an older format or hand-edited.
const PANE_KEY_RE = /^sh_[a-z0-9]{6,32}$/;

export const isPaneKey = (k) => typeof k === "string" && PANE_KEY_RE.test(k);

/// The host-side session name for a pane. One namespace (`hut_`) so boot
/// reconciliation can tell our sessions apart from a user's own `zmx attach
/// dev` — we must never adopt, resize, or reap one of those.
export const sessionName = (paneKey) => `hut_${paneKey}`;

/// The pane key a `hut_` session belongs to, or null when the name isn't
/// ours. The inverse of sessionName, used to intersect the host's session
/// list with the panes we persisted.
export function paneKeyOf(session) {
  if (typeof session !== "string" || !session.startsWith("hut_")) return null;
  const key = session.slice(4);
  return isPaneKey(key) ? key : null;
}

/// The guard that runs before a name reaches a shell — the same discipline
/// agents.rs applies to `ag_` ids, and re-applied in Rust because a frontend
/// check is a convenience, not a boundary. Wider than isPaneKey on purpose:
/// this asks "is this argv-safe and in our namespace", not "did we mint it",
/// so it stays true for names an older (or newer) version of the app minted.
const SESSION_RE = /^hut_[A-Za-z0-9_]+$/;

export const isOurSession = (name) =>
  typeof name === "string" && name.length <= 64 && SESSION_RE.test(name);
