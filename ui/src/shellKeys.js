// Stable shell identity — the prerequisite for surviving a restart.
//
// Historically a shell's `termId` was a per-run counter (`t1`, `t2`, …): ids
// "never reused within a run", restarting at t1 with every page load, and
// splitTree.serialize deliberately threw them away ("a leaf serializes to 0")
// because a PTY had nothing to restore into anyway. Once a shell outlives the
// app — a tmux window on the host, a scrollback snapshot on disk — that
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
/// agents, in logs and in the host's window list.
export function mintPaneKey() {
  return "sh_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/// Keys we are willing to read back out of persisted state. Deliberately
/// narrower than the session-name guard below: this is the shape WE mint, and
/// anything else in uistate is either an older format or hand-edited.
const PANE_KEY_RE = /^sh_[a-z0-9]{6,32}$/;

export const isPaneKey = (k) => typeof k === "string" && PANE_KEY_RE.test(k);

/// Install ids: the second half of shell identity, and only on remote hosts.
///
/// A local host has exactly one term.hut on it, so `hut_<paneKey>` is already
/// unambiguous there. A *remote* host does not: two machines can be anchored
/// to the same box over SSH, and both reconcile against their own
/// localStorage. Machine A's split trees contain none of machine B's pane
/// keys, so an unscoped orphan sweep from A reads every one of B's live
/// windows as "ours, wanted by nobody" and kills them — the user watches a
/// working shell die on a host they were not even looking at.
///
/// So a remote window name carries the id of the install that minted it:
/// `hut_<installId>_<paneKey>`. The sweep then only ever considers windows
/// bearing OUR id, and B's are as untouchable as a window the user opened
/// in the project session themselves. Local names deliberately keep the
/// older `hut_<paneKey>` shape — there is no ambiguity to resolve, and
/// changing it would strand every window a previous version created.
const INSTALL_ID_RE = /^[a-z0-9]{4,24}$/;

export const isInstallId = (id) => typeof id === "string" && INSTALL_ID_RE.test(id);

/// The host-side identity for a pane. Its tmux window carries it in the
/// `@hut` option, and the window and its grouped client session are named
/// after the pane's place in the project instead (`term-hut/2`), so a user
/// looking at `tmux -L hut ls` sees projects (hut_core::pty explains the
/// pairing). The window list reports this identity, not the display name.
/// One namespace (`hut_`) so boot reconciliation can tell our windows apart
/// from one the user opened in the project session — we must never adopt,
/// resize, or reap one of those.
///
/// `installId` scopes the name to this install (see above). Passing a bogus
/// one falls back to the unscoped shape rather than minting a name we could
/// not parse back: the caller has already lost, and an unscoped name is at
/// least still ours.
export function sessionName(paneKey, installId = null) {
  return isInstallId(installId) ? `hut_${installId}_${paneKey}` : `hut_${paneKey}`;
}

/// The pane key a `hut_` window belongs to, or null when the name isn't
/// ours. The inverse of sessionName, used to intersect the host's window
/// list with the panes we persisted.
///
/// With `installId` given, ONLY names scoped to that install match; an
/// unscoped name (or one carrying somebody else's id) returns null, which is
/// what keeps another machine's sessions out of the sweep. Without it, only
/// unscoped names match. The two modes cannot be confused for each other: a
/// pane key always starts `sh_` and an install id never does, so an unscoped
/// name can never look like a scoped one or the reverse.
export function paneKeyOf(session, installId = null) {
  if (typeof session !== "string" || !session.startsWith("hut_")) return null;
  const rest = session.slice(4);
  if (!isInstallId(installId)) {
    return isPaneKey(rest) ? rest : null;
  }
  const want = `${installId}_`;
  if (!rest.startsWith(want)) return null;
  const key = rest.slice(want.length);
  return isPaneKey(key) ? key : null;
}

/// Does this name carry SOME install id — anyone's?
///
/// The local sweep needs this and it is not merely theoretical: an anchor to
/// your own machine over SSH ("localhost", or a box that is both) reaches the
/// same tmux server as the local panes do, so scoped names genuinely do
/// turn up in the local window list. They are minted by the remote path and
/// reconciled against a remote host's list, so the local sweep must treat
/// them the way it treats a stranger's window: not mine, don't touch.
const SCOPED_RE = /^hut_[a-z0-9]{4,24}_sh_[a-z0-9]{6,32}$/;

export const isScopedSession = (name) =>
  typeof name === "string" && SCOPED_RE.test(name);

/// The guard that runs before a name reaches a shell — the same discipline
/// agents.rs applies to `ag_` ids, and re-applied in Rust because a frontend
/// check is a convenience, not a boundary. Wider than isPaneKey on purpose:
/// this asks "is this argv-safe and in our namespace", not "did we mint it",
/// so it stays true for names an older (or newer) version of the app minted.
const SESSION_RE = /^hut_[A-Za-z0-9_]+$/;

export const isOurSession = (name) =>
  typeof name === "string" && name.length <= 64 && SESSION_RE.test(name);

/// The tmux session a project's panes live in: the anchor folder's name,
/// made into something tmux accepts as a session name (no `.`, no `:`) and
/// a shell accepts as a bare word. `term.hut` becomes `term-hut`; a folder
/// named entirely of punctuation becomes `workspace`. Deterministic on
/// purpose — it is what makes the session findable again on the next launch,
/// and what a user types after `tmux -L hut attach -t`.
///
/// Two folders with the same basename share a session. Their panes still
/// cannot collide — every window is tagged with its own pane key — so the cost
/// is one window list with both projects' shells in it, which is what the
/// user would see from either name anyway.
///
/// `hut_` is reserved for windows (shells.rs check_project); a folder that
/// happens to be called that gets a `p-` in front.
export function projectSession(path) {
  const base = String(path ?? "").replace(/\/+$/, "").split("/").pop() || "";
  let name = base.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (name.startsWith("hut_")) name = `p-${name}`;
  name = name.slice(0, 48).replace(/-+$/, "");
  return name || "workspace";
}

/// Mirrors Rust's check_project — what a project name must look like to be
/// handed to tmux at all.
const PROJECT_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,47}$/;

export const isProjectName = (name) =>
  typeof name === "string" && PROJECT_RE.test(name) && !name.startsWith("hut_");

/// The quick terminal's window (main.rs quick.rs, ui/src/quick.js): one per
/// project, not per pane, so the hotkey finds the same shell every time —
/// `hut_quick_<project>` locally, `hut_<installId>_quick_<project>` on a remote
/// host (scoped for the reason sessionName is). The project name's dashes
/// become underscores, since a window name allows neither `-` nor `.`; two
/// folders that differ only there share a quick shell, which costs nothing
/// worse than the shared project session already does. Cut to the 64
/// characters isOurSession allows.
export function quickSession(project, installId = null) {
  const head = isInstallId(installId) ? `hut_${installId}_quick_` : "hut_quick_";
  const name = String(project ?? "").replace(/[^A-Za-z0-9_]/g, "_") || "workspace";
  return (head + name).slice(0, 64);
}

/// A quick-terminal window, scoped or not. The boot sweep must leave these
/// alone: no split tree persists them, so to the pane-key reconcile they look
/// like orphans, and collecting one is exactly the loss the quick terminal
/// exists to avoid. They end when their shell does (tmux's pane-died hook).
const QUICK_RE = /^hut_(?:[a-z0-9]{4,24}_)?quick_[A-Za-z0-9_]+$/;

export const isQuickSession = (name) =>
  typeof name === "string" && name.length <= 64 && QUICK_RE.test(name);
