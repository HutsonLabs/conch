// Boot reconciliation for persistent shells — the pure half, modelled on the
// one agents already has.
//
// An agent's source of truth is `$HOME/.term-hut/agents/*/` on the host, and
// agents_list reads it fresh on every boot rather than trusting anything the
// last run wrote down. Persistent shells work the same way: the host's pane
// listing (pane_list: its shell holders, and any legacy tmux windows) is authoritative
// about which shells exist, and the persisted split trees are authoritative
// about which panes WANT one. Reconciling is just intersecting the two, and
// every launch must do it before spawning anything.
//
// Three outcomes, and all three matter:
//   attach  — pane and holder both exist. Re-attach; the holder owns the shell and
//             its scrollback, so this is the good path.
//   replay  — pane persisted, window gone (host rebooted, server killed,
//             someone closed it from another client). Fall back to Tier 1: a
//             fresh shell with the saved scrollback replayed above it.
//   orphan  — window exists, no pane wants it. Left running, it is a shell
//             leaked forever — one per pane per launch, which is precisely
//             the failure stable keys exist to prevent.
//
// Three rules that are easy to get wrong and expensive to get wrong:
//
// 1. Panes outside the `hut_` namespace are NEVER ours (a window a user
//    opened in a legacy tmux project session, say), and reaping one would
//    be us destroying state we never created.
//
// 2. `paneKeys` must be the union across EVERY workspace, not just the one
//    booting. Split trees are persisted per anchor path and workspaces are
//    restored lazily on switch, so a parked workspace's panes are absent from
//    the booting tree while their windows are very much alive. Scoping the
//    orphan sweep to the active workspace would kill exactly those, and the
//    user would discover it by switching back to a workspace whose shells had
//    been silently emptied.
//
// 3. A REMOTE host may be shared by several term.hut installs, none of which
//    can see the others' persisted panes. Remote windows therefore carry the
//    minting install's id and the sweep is scoped to it — see the long note
//    on reconcileShells, and shellKeys.js for the naming.
import {
  isOurSession, isQuickSession, isScopedSession, paneKeyOf, sessionName,
} from "./shellKeys.js";

/// Parse a pane listing (pane_list / pane_list_remote): one line per pane,
/// tab-separated
///   `@id  name  project  pane_dead  command  cwd`
/// as panes.rs list_line writes a holder's (`@h<pid>`) and legacy_tmux.rs
/// LIST_FORMAT a legacy tmux window's (`@<n>`). `command` is the pane's
/// foreground program (the panels' agent icons, agentIcons.js), empty when
/// the OS wouldn't say. Legacy windows in grouped sessions are listed once
/// per session, so rows are deduped on the id. Unknown shapes are skipped
/// rather than allowed to fail the whole boot.
export function parseWindows(stdout, installId = null) {
  const out = [];
  const seen = new Set();
  for (const line of String(stdout ?? "").split("\n")) {
    const [id, name, project, dead, command, ...cwd] = line.split("\t");
    if (!id || !id.startsWith("@") || !name) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name,
      project: project || null,
      paneKey: paneKeyOf(name, installId), // null for windows that aren't ours
      // A legacy window whose shell exited is listed for a beat
      // (remain-on-exit); a holder's leaves the listing with its shell.
      dead: dead === "1",
      command: command || null,
      cwd: cwd.length ? cwd.join("\t") : null,
    });
  }
  return out;
}

/// Just the names — the cheap read used on the boot path, where only
/// identity matters. Deduped along with the rows.
export const parseWindowNames = (stdout) => parseWindows(stdout).map((w) => w.name);

/// Intersect the panes we persisted with the windows the host actually has.
///
/// `paneKeys` — every pane key across every workspace (see rule 2 above).
/// `windows`  — every window name on the host, ours and not.
/// `installId` — set for a REMOTE host, null for the local one. See rule 3.
///
/// Rule 3, and the one with teeth. On a remote host the sweep must consider
/// only windows minted by THIS install. `paneKeys` comes from our own
/// localStorage, which knows nothing about the panes another machine has
/// anchored to the same box — so without scoping, every one of that machine's
/// live windows reads as an orphan and gets killed. With `installId` set,
/// `paneKeyOf` returns null for anything not bearing our id, so those
/// windows fall out of the orphan list exactly the way a user's own window
/// already does.
///
/// The consequence to accept: a window this install minted and then forgot
/// (localStorage cleared) is no longer collectable by anyone. That is the
/// right trade — leaking a shell is recoverable with `th sessions kill`,
/// killing a colleague's live shell is not.
export function reconcileShells(paneKeys, windows, installId = null) {
  const wanted = new Set(paneKeys);
  const live = new Set(windows);
  const attach = [];
  const replay = [];
  for (const key of wanted) {
    (live.has(sessionName(key, installId)) ? attach : replay).push(key);
  }
  // Ours, in the host's list, wanted by nobody. Note the isOurSession guard
  // rather than paneKeyOf: a window minted by an older version of the app
  // may not match today's key shape, but it is still ours to collect — and
  // leaving it would leak it permanently, since no future pane can claim it.
  //
  // That guard is scoped too when `installId` is set: unscoped legacy names on
  // a remote host predate this feature, so they can only have come from some
  // other machine's local-shaped run, and are not ours to reap.
  // Locally, `isOurSession` stays deliberately wide — a name minted by an
  // older version of the app may not match today's pane-key shape and is
  // still ours to collect — but it must exclude scoped names: those are the
  // remote path's, reconciled against a remote host's list, and they show up
  // in a LOCAL window list whenever an anchor reaches this same machine over
  // SSH.
  //
  // Nor are the quick terminal's windows (shellKeys.js quickSession): ours,
  // but wanted by the hotkey rather than by any split tree.
  const mine = (name) =>
    installId
      ? paneKeyOf(name, installId) !== null
      : isOurSession(name) && !isScopedSession(name) && !isQuickSession(name);
  const orphans = [...live].filter(
    (name) =>
      mine(name) && !(paneKeyOf(name, installId) && wanted.has(paneKeyOf(name, installId))),
  );
  return { attach, replay, orphans };
}
