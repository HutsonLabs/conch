// The "shells on this host" group of the sessions drawer — the shell-side
// twin of renderAgents (agents.js), rendered the same way for the same
// reason: both are things running on the host that outlive this window, and
// the drawer is where you go to see and end them.
//
// Deliberately narrower than the agents group. An agent row is clickable
// because attaching to an agent is a thing the chat panel can do on demand; a
// shell belongs to a PANE, and the way to reach it is to open the workspace
// that owns it. So these rows are read-only plus a kill — visibility and
// cleanup, not navigation.
//
// The bulk action passes explicit names, never a "kill everything" flag. Same
// discipline as agents_stop_all: under a filter it can only ever reach the
// rows actually on screen, which is the difference between "stop these six"
// and "stop whatever the backend happens to hold".
import { div, el, mkBtn, sectionHeader, timeAgo, tildify } from "./dom.js";
import { matchesFilter } from "./sessionsList.js";

/// Filter shell rows by name and cwd, matching the drawer's other groups.
export const filterShells = (rows, query) =>
  rows.filter((s) => matchesFilter(query, [s.name, s.cwd ?? "", s.paneKey ?? ""]));

/// Rows for the host's `hut_` sessions. `mine` is the set of pane keys the
/// running app currently has open, so a session can be shown as belonging to
/// a pane on screen versus one waiting in a workspace you have not opened —
/// the distinction that tells you whether killing it will visibly break
/// something in front of you.
///
/// Renders nothing (and returns false) when there is nothing to show, so a
/// host without zmx simply has no group rather than an empty one.
export function renderShells(host, { sessions, mine = new Set(), onKill, onKillAll }) {
  if (!sessions?.length) return false;

  const live = sessions.filter((s) => !s.ended);
  const acts = [];
  if (live.length) {
    acts.push({
      label: `kill all (${live.length})`,
      title: "End every persistent shell listed here",
      danger: true,
      onClick: () => onKillAll?.(live.map((s) => s.name)),
    });
  }
  host.appendChild(sectionHeader("shells on this host", acts));

  for (const s of sessions) {
    const item = div("agent-item" + (mine.has(s.paneKey) ? " attached" : ""));
    item.appendChild(el("span", "abadge" + (s.ended ? "" : " abadge-working")));

    const body = div("abody");
    body.appendChild(div("stitle", tildify(s.cwd ?? "") || s.name));
    const bits = [
      s.ended ? `exited (${s.exitCode ?? "?"})` : `live · pid ${s.pid}`,
      // `clients` is load-bearing, not decoration: the ladder assumes term.hut
      // is a session's only client, because pane size is pushed on every fit
      // and a second client letterboxes whoever has the smaller grid. A row
      // reading "2 clients" is the visible symptom of an external
      // `zmx attach`, so it is worth surfacing rather than hiding.
      s.clients > 1 ? `${s.clients} clients` : mine.has(s.paneKey) ? "open here" : "detached",
    ];
    if (s.created) bits.push(timeAgo(Date.now() / 1000 - s.created));
    body.appendChild(div("smeta", bits.join(" · ")));
    item.appendChild(body);

    const kill = mkBtn(s.ended ? "×" : "kill", "agent-act", (e) => {
      e.stopPropagation();
      onKill?.(s);
    });
    kill.title = s.ended
      ? "Forget this session and its saved scrollback"
      : "End this shell and everything running in it";
    item.appendChild(kill);
    host.appendChild(item);
  }
  return true;
}
