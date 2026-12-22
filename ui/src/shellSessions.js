// The Shell sessions panel's decisions, kept pure so bun can pin them
// (ui/test/shellSessions.test.js); shellSessionsUi.js does the DOM and the IO.
//
// Closing a tab or a panel only hides a shell: its holder keeps it running, every
// project's, on every host — which is the point of persistence, and also how
// a machine ends up with forty forgotten shells. The panel lists all of them
// (shellPersist.listSessions) and stops the ones you pick. The rules here:
// which shells are idle, what "Stop idle" and the background cleanup reach,
// and when a Stop has to ask.
import { isQuickSession } from "./shellKeys.js";
import { isLegacyWindow } from "./legacyTmux.js";

/// Foreground programs that mean "a shell at its prompt": nothing would be
/// lost by stopping it beyond the shell itself. A listing may report a login
/// shell as `-zsh` on some systems, and a path on others.
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "tcsh", "csh", "nu", "pwsh", "elvish", "xonsh"]);

export function shellName(command) {
  const c = String(command ?? "").replace(/^-/, "");
  return c.split("/").pop();
}

/// Is this shell sitting at a prompt (or already dead)? An unknown command
/// (a listing that left it blank) is not idle: when in doubt, ask.
export const isIdle = (s) => !!s && (s.dead || SHELLS.has(shellName(s.command)));

/// The panel's rows: one per shell, grouped by host then project (local
/// first, then hosts in the order given; projects and shells alphabetical),
/// each with the tab it is open in, if any.
///
///   hosts    listSessions(): `[{ conn, sessions: [PaneSession] }]`
///   open     terminals.persistentPanes(): `connKey|session` → `{ termId, title, live }`
///   keyOf    anchors.connKey, for a conn (null → "")
///   labelOf  conn → the host's label ("this Mac" for null is the caller's)
///
/// A shell that is not in a holder is `legacy`: still in its tmux window from
/// before the upgrade, running on until it ends (legacyTmux.js).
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
        legacy: isLegacyWindow(s.window),
      });
    }
  }
  return rows;
}

/// Group label for a row: its project, with the host when it isn't local.
export const groupOf = (r) => (r.hostKey ? `${r.project} · ${r.host}` : r.project);

/// Shells at a prompt that no tab in this window shows and no other client
/// is watching: nothing on screen anywhere, nothing running. The footer's
/// "idle" count when no threshold applies.
export const idleTargets = (rows) => rows.filter((r) => r.idle && !r.tab && !(r.clients > 0));

/// Seconds since a shell last printed anything, or null where the listing doesn't
/// say (an SSH host's rows).
export const quietSecs = (r, nowMs) => (r.activity == null ? null : Math.max(0, nowMs / 1000 - r.activity));

/// Is a client other than this window's own tab watching the shell? The tab
/// showing a shell is itself one of its clients.
export const watchedElsewhere = (r) => (r.clients ?? 0) > (r.tab ? 1 : 0);

/// An agent card's statuses (agentSessions.js) that mean nothing is left in
/// flight: it finished its turn, or has sat at its prompt since.
const AGENT_AT_REST = new Set(["done", "idle"]);

/// The key a row and an agent card share: `hostKey|session`.
export const rowKey = (r) => `${r.hostKey}|${r.session}`;

/// What "Stop idle" reaches: everything quiet for at least `minutes` with
/// nothing in progress —
///   * a shell at its prompt, open in a tab (here or in a parked project) or
///     not;
///   * an agent whose card says finished or idle (`agents`: rowKey → card
///     status; an agent with no card yet counts as busy);
///   * a shell whose program already exited.
/// Never one another client is watching (an attach from a terminal,
/// another window), and never a quick-terminal shell, which is meant to be
/// there when the hotkey is pressed. An SSH host's rows carry no activity
/// time, so there only a shell at its prompt that no tab shows qualifies.
export function staleTargets(rows, { nowMs, minutes, agents = null }) {
  return rows.filter((r) => {
    if (isQuickSession(r.session) || watchedElsewhere(r)) return false;
    if (r.dead) return true;
    const agent = agents?.get(rowKey(r)) ?? null;
    const quiet = quietSecs(r, nowMs);
    if (quiet == null) return r.idle && !r.tab && !agent;
    if (quiet < minutes * 60) return false;
    return agent ? AGENT_AT_REST.has(agent) : r.idle;
  });
}

/// "1 hour", "3 hours", "45 minutes".
export function quietSpan(minutes) {
  const m = Math.max(1, Math.round(minutes));
  if (m % 60) return `${m} minute${m === 1 ? "" : "s"}`;
  const h = m / 60;
  return `${h} hour${h === 1 ? "" : "s"}`;
}

/// Whether "Stop idle" asks first. Shells at a prompt that no tab shows go
/// without a word, as they always have; a tab that will show "exited", or an
/// agent ending, asks — naming how many of each.
export function stalePrompt(targets, minutes) {
  const n = targets.length;
  const agents = targets.filter((r) => !r.idle);
  const tabbed = targets.filter((r) => r.tab).length;
  if (!agents.length && !tabbed) return null;
  const shells = n - agents.length;
  const what = [
    shells ? `${shells} shell${shells === 1 ? "" : "s"} at a prompt` : "",
    agents.length
      ? `${agents.length} agent${agents.length === 1 ? "" : "s"} with nothing in flight (${[...new Set(agents.map((r) => r.command))].join(", ")})`
      : "",
  ].filter(Boolean).join(" and ");
  return {
    title: `Stop ${n} idle session${n === 1 ? "" : "s"}?`,
    body: `${what}, quiet for over ${quietSpan(minutes)}.`
      + (tabbed ? ` ${tabbed === 1 ? "The tab showing one says" : `The ${tabbed} tabs showing them say`} it exited.` : ""),
    confirmLabel: n === 1 ? "Stop" : `Stop ${n}`,
  };
}

/// What the background cleanup stops on its own, with no one asked: shells
/// at a prompt (or already exited) that no tab here shows and no client
/// watches, quiet for at least `hours`. Never an agent, never a quick
/// terminal, never an SSH host's (no activity time to go by).
export function autoStopTargets(rows, nowMs, hours) {
  if (!(hours > 0)) return [];
  return rows.filter((r) => {
    if (r.tab || isQuickSession(r.session) || watchedElsewhere(r)) return false;
    if (r.dead) return true;
    const quiet = quietSecs(r, nowMs);
    return r.idle && quiet != null && quiet >= hours * 3600;
  });
}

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
    body: `This ends ${n === 1 ? "it" : "every one of them"}.${what}`
      + (open ? ` ${open === 1 ? "A tab showing one says" : `${open} tabs showing them say`} it exited.` : ""),
    confirmLabel: n === 1 ? "Stop" : `Stop ${n}`,
  };
}

/// Removing a project ends its shells: the anchor-removed eviction hangs up
/// the parked ones with their sessions and snapshots (terminals.js), and the
/// boot orphan sweep reaps any it never opened this run. So the confirm says
/// that, rather than the "nothing on the server is deleted" it used to — true
/// of the files, false of whatever was running. Desktop × and the phone's
/// "Remove project…" both ask with this.
export function projectRemovePrompt(label) {
  return {
    title: `Remove ${label}?`,
    body: "It leaves Conch's list, and its shells are stopped, along with anything still " +
      "running in them (an agent included). Files are not touched.",
    confirmLabel: "Remove",
    danger: true,
  };
}

/// Forgetting a server removes every project on it, and so (above) ends their
/// shells. `n` counts the projects that leave the list.
export function serverForgetPrompt(label, n) {
  return {
    title: `Forget ${label}?`,
    body:
      (n ? `Its ${n} project${n === 1 ? "" : "s"} leave${n === 1 ? "s" : ""} the list too, and ` +
        `${n === 1 ? "its" : "their"} shells are stopped, along with anything still running in them. ` : "") +
      "No files on the server are touched; connect to it again any time.",
    confirmLabel: "Forget server",
    danger: true,
  };
}

/// Closing a tab ends its shell — every tab alike, the last one too
/// (terminals.js closeTab). A shell with a command or an agent running asks
/// first (unless termConfirmClose is off); one at its prompt closes at once,
/// as it always has. A watched shell
/// (another device's) only detaches, so it never asks.
///
/// `panes` are plain facts, one per shell in the tab:
///   { watch, running, command, agent } — running: a command is running
///   (OSC 133), command: its name if known, agent: the pane listing's
///   foreground program (terminals.js pollCommands).
/// Returns the confirm to show, or null for "close without asking".
/// `confirm`: the termConfirmClose setting — off, no tab ever asks.
export const paneBusy = (p) => !!(p?.running || p?.agent);

export function tabClosePrompt(panes, label, { confirm = true } = {}) {
  if (!confirm) return null;
  const busy = (panes ?? []).filter((p) => !p.watch && paneBusy(p));
  if (!busy.length) return null;
  const names = [...new Set(busy.map((p) => p.agent || p.command).filter(Boolean))];
  const what = !names.length ? "A command is still running"
    : `${names.map((x) => `“${x}”`).join(", ")} ${names.length === 1 ? "is" : "are"} still running`;
  return {
    title: `Close ${label}?`,
    body: `${what} in it. Closing the tab ends ${busy.length === 1 ? "its shell" : "its shells"} ` +
      "and everything running there.",
    confirmLabel: "Close tab",
    danger: true,
  };
}

/// "idle 5m" / "idle 3h" / "idle 2d" from the last-activity seconds, or ""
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

/// The footer's summary: "12 shells · 7 idle". `idle`: what Stop idle
/// would reach.
export function sessionsSummary(rows, idle = idleTargets(rows).length) {
  if (!rows.length) return "";
  return `${rows.length} shell${rows.length === 1 ? "" : "s"}` + (idle ? ` · ${idle} idle` : "");
}
