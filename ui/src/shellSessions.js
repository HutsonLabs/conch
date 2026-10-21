// The Shell sessions panel's decisions, kept pure so bun can pin them
// (ui/test/shellSessions.test.js); shellSessionsUi.js does the DOM and the IO.
//
// Closing a tab or a panel only hides a shell: tmux keeps it running, every
// project's, on every host — which is the point of persistence, and also how
// a machine ends up with forty forgotten shells. The panel lists all of them
// (shellPersist.listSessions) and stops the ones you pick. The rules here:
// which shells are idle, what "Stop idle" reaches, and when a Stop has to ask.

/// Foreground programs that mean "a shell at its prompt": nothing would be
/// lost by stopping it beyond the shell itself. tmux reports a login shell
/// as `-zsh` on some systems, and a path on others.
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "pwsh", "elvish", "xonsh"]);

export function shellName(command) {
  const c = String(command ?? "").replace(/^-/, "");
  return c.split("/").pop();
}

/// Is this shell sitting at a prompt (or already dead)? An unknown command
/// (an older tmux that left it blank) is not idle: when in doubt, ask.
export const isIdle = (s) => !!s && (s.dead || SHELLS.has(shellName(s.command)));

/// The panel's rows: one per shell, grouped by host then project (local
/// first, then hosts in the order given; projects and shells alphabetical),
/// each with the tab it is open in, if any.
///
///   hosts    listSessions(): `[{ conn, sessions: [TmuxSession] }]`
///   open     terminals.tmuxPanes(): `connKey|session` → `{ termId, title, live }`
///   keyOf    anchors.connKey, for a conn (null → "")
///   labelOf  conn → the host's label ("this Mac" for null is the caller's)
export function sessionRows(hosts, open, keyOf, labelOf) {
  const rows = [];
  for (const { conn, sessions } of hosts ?? []) {
    const hostKey = conn ? keyOf(conn) : "";
    const host = labelOf(conn);
    const sorted = [...(sessions ?? [])].sort(
      (a, b) => a.project.localeCompare(b.project) || a.session.localeCompare(b.session),
    );
    for (const s of sorted) {
      rows.push({
        ...s,
        conn,
        hostKey,
        host,
        tab: open?.get(`${hostKey}|${s.session}`) ?? null,
        idle: isIdle(s),
      });
    }
  }
  return rows;
}

/// Group label for a row: its project, with the host when it isn't local.
export const groupOf = (r) => (r.hostKey ? `${r.project} · ${r.host}` : r.project);

/// What "Stop idle" reaches: shells at a prompt that no tab in this window
/// shows and no other client is watching. A shell open in a tab is one the
/// user can see and close themselves; stopping it from here would make a
/// visible pane die under them.
export const idleTargets = (rows) => rows.filter((r) => r.idle && !r.tab && !(r.clients > 0));

/// Whether stopping `targets` should ask first, and what to say. Idle shells
/// go without a word — the shell is all there is to lose. Anything running
/// a program asks, naming it (or counting them).
export function stopPrompt(targets) {
  const busy = targets.filter((r) => !r.idle);
  if (!busy.length) return null;
  const what = busy.length === 1
    ? `“${busy[0].command}” is running in ${busy[0].project}.`
    : `${busy.length} shells are running programs (${[...new Set(busy.map((r) => r.command))].join(", ")}).`;
  const n = targets.length;
  return {
    title: n === 1 ? "Stop this shell?" : `Stop ${n} shells?`,
    body: `${what} Stopping ends ${busy.length === 1 ? "it" : "them"} along with the shell, and any tab showing ${n === 1 ? "it" : "one"} says it exited.`,
    confirmLabel: n === 1 ? "Stop" : `Stop ${n}`,
  };
}

/// The rows "Stop this project's shells" reaches: every shell of `project`
/// on the host `hostKey` ("" for this machine), open in a tab or not.
export const projectTargets = (rows, project, hostKey) =>
  rows.filter((r) => r.project === project && r.hostKey === hostKey);

/// A whole project's Stop always asks — it is one gesture that can end many
/// shells at once, some of them on screen. Names what is running, if anything.
export function projectStopPrompt(targets, label) {
  const n = targets.length;
  const busy = targets.filter((r) => !r.idle);
  const what = !busy.length ? ""
    : busy.length === 1 ? ` “${busy[0].command}” is running in one of them.`
    : ` ${busy.length} are running programs (${[...new Set(busy.map((r) => r.command))].join(", ")}).`;
  const open = targets.filter((r) => r.tab).length;
  return {
    title: `Stop ${label}'s ${n === 1 ? "shell" : `${n} shells`}?`,
    body: `This ends ${n === 1 ? "it" : "every one of them"} in tmux.${what}`
      + (open ? ` ${open === 1 ? "A tab showing one says" : `${open} tabs showing them say`} it exited.` : ""),
    confirmLabel: n === 1 ? "Stop" : `Stop ${n}`,
  };
}

/// "idle 5m" / "idle 3h" / "idle 2d" from tmux's last-activity seconds, or ""
/// when unknown (a remote host) or under a minute.
export function idleFor(activitySecs, nowMs) {
  if (activitySecs == null) return "";
  const s = Math.max(0, Math.round(nowMs / 1000 - activitySecs));
  if (s < 60) return "";
  if (s < 3600) return `idle ${Math.floor(s / 60)}m`;
  if (s < 86400) return `idle ${Math.floor(s / 3600)}h`;
  return `idle ${Math.floor(s / 86400)}d`;
}

/// A cwd as it reads under $HOME.
export function tildePath(cwd, home) {
  const p = String(cwd ?? "");
  const h = String(home ?? "").replace(/\/+$/, "");
  if (h && (p === h || p.startsWith(h + "/"))) return "~" + p.slice(h.length);
  return p;
}

/// The footer's summary: "12 shells · 7 idle".
export function sessionsSummary(rows) {
  if (!rows.length) return "";
  const idle = idleTargets(rows).length;
  return `${rows.length} shell${rows.length === 1 ? "" : "s"}` + (idle ? ` · ${idle} idle` : "");
}
