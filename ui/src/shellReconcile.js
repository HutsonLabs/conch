// Boot reconciliation for persistent shells — the pure half, modelled on the
// one agents already has.
//
// An agent's source of truth is `$HOME/.term-hut/agents/*/` on the host, and
// agents_list reads it fresh on every boot rather than trusting anything the
// last run wrote down. Persistent shells work the same way: `zmx ls` on the
// host is authoritative about which shells exist, and the persisted split
// trees are authoritative about which panes WANT one. Reconciling is just
// intersecting the two, and every launch must do it before spawning anything.
//
// Three outcomes, and all three matter:
//   attach  — pane and session both exist. Re-attach; the daemon owns the
//             shell and its scrollback, so this is the good path.
//   replay  — pane persisted, session gone (host rebooted, zmx upgraded,
//             someone ran `zmx kill`). Fall back to Tier 1: a fresh shell
//             with the saved scrollback replayed above it.
//   orphan  — session exists, no pane wants it. Left running, it is a daemon
//             leaked forever — one per pane per launch, which is precisely
//             the failure stable keys exist to prevent.
//
// Two rules that are easy to get wrong and expensive to get wrong:
//
// 1. Sessions outside the `hut_` namespace are NEVER ours. A user's own
//    `zmx attach dev` shares the socket dir, and reaping it — or resizing it
//    to some pane's grid — would be us destroying state we never created.
//
// 2. `paneKeys` must be the union across EVERY workspace, not just the one
//    booting. Split trees are persisted per anchor path and workspaces are
//    restored lazily on switch, so a parked workspace's panes are absent from
//    the booting tree while their sessions are very much alive. Scoping the
//    orphan sweep to the active workspace would kill exactly those, and the
//    user would discover it by switching back to a workspace whose shells had
//    been silently emptied.
import { isOurSession, paneKeyOf, sessionName } from "./shellKeys.js";

/// Parse `zmx ls` (long form). Lines look like
///   ` name=hut_sh_x\tpid=82712\tclients=0\tcreated=1786220402\tstart_dir=/x`
/// with `ended=`/`exit_code=` appended once the session's process is gone.
/// Tab-separated `k=v`, leading whitespace, unknown keys tolerated — the
/// format is a CLI's human output, so anything unparseable is skipped rather
/// than allowed to fail the whole boot.
export function parseSessions(stdout) {
  const out = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const fields = {};
    for (const part of line.trim().split("\t")) {
      const eq = part.indexOf("=");
      if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1);
    }
    if (!fields.name) continue;
    const num = (k) => (fields[k] === undefined ? null : Number(fields[k]) || 0);
    out.push({
      name: fields.name,
      paneKey: paneKeyOf(fields.name), // null for sessions that aren't ours
      pid: num("pid"),
      clients: num("clients") ?? 0,
      created: num("created"),
      cwd: fields.start_dir ?? null,
      // `ended` present at all means the session's process exited; the shell
      // is gone even though zmx still holds the scrollback.
      ended: fields.ended !== undefined,
      exitCode: num("exit_code"),
    });
  }
  return out;
}

/// Parse `zmx ls --short` — bare names, one per line, empty when there are
/// none. The cheap probe used on the boot path where only identity matters.
export const parseSessionNames = (stdout) =>
  String(stdout ?? "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);

/// Intersect the panes we persisted with the sessions the host actually has.
///
/// `paneKeys` — every pane key across every workspace (see rule 2 above).
/// `sessions` — every session name on the host, ours and not.
export function reconcileShells(paneKeys, sessions) {
  const wanted = new Set(paneKeys);
  const live = new Set(sessions);
  const attach = [];
  const replay = [];
  for (const key of wanted) {
    (live.has(sessionName(key)) ? attach : replay).push(key);
  }
  // Ours, in the host's list, wanted by nobody. Note the isOurSession guard
  // rather than paneKeyOf: a session minted by an older version of the app
  // may not match today's key shape, but it is still ours to collect — and
  // leaving it would leak it permanently, since no future pane can claim it.
  const orphans = [...live].filter(
    (name) => isOurSession(name) && !(paneKeyOf(name) && wanted.has(paneKeyOf(name))),
  );
  return { attach, replay, orphans };
}
