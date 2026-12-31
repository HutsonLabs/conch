// The iPhone's Projects tab as data, pure (ui/test/mobileProjectsModel.test.js;
// design/iphone/projects.html A, B, C; design/plans/iphone-redesign.md §3,
// the Projects row). mobileProjects.js draws it.
//
// One section per server, in the servers' order (servers.js serverGroups),
// its head carrying the server's health as shape + word (mobileStates.js:
// Connected, Connecting…, Disconnected, or an empty ring for unknown). A
// server that can't be reached collapses (Q14): its head and the inline
// error row (the cause, the host and timeout, one likely fix, Reconnect),
// and no project rows — not even dimmed last-known ones (a deliberate
// deviation from projects B). A server reconnecting after a wake keeps its
// projects with their counts and says why the ring is there (projects C).
//
// Each project row: its name, its branch with ↑ ahead / ↓ behind its
// upstream, how many of its agents wait on you and how many work, and the one
// sentence VoiceOver reads for the row ("term.hut, branch ios-now, 1 waiting
// on you, 1 working"); ahead/behind go in the row's description (VoiceOver's
// more content), as accessibility H keeps labels short.
//
// Nothing here answers, stops or removes an agent.
import { stateOf } from "./mobileStates.js";
import { headline } from "./remoteIncident.js";
import { THIS_MAC, isThisMac } from "./thisMac.js";

/// A server's health for its section head: mobileStates.js's server state,
/// with a session being resumed (reconnecting) read as Connecting… — the
/// projects tab shows the ring while it comes back (projects C), not the
/// session screen's Disconnected. `live`: the word changes on its own, so the
/// head is a polite status region.
export function healthOf(entry) {
  const s = entry?.state === "reconnecting" ? stateOf({ state: "connecting" }) : stateOf(entry ?? {});
  const word = s.kind === "working" && s.word ? `${s.word}…` : s.word;
  return { ...s, word, live: s.kind === "working" };
}

/// ↑ ahead and ↓ behind, as the row prints them ("↑2 ↓1"); "" when even.
export function aheadText(ahead, behind) {
  const out = [];
  if (ahead > 0) out.push(`↑${ahead}`);
  if (behind > 0) out.push(`↓${behind}`);
  return out.join(" ");
}

const aheadWords = (ahead, behind) => {
  const out = [];
  if (ahead > 0) out.push(`${ahead} ahead of upstream`);
  if (behind > 0) out.push(`${behind} behind`);
  return out.join(", ");
};

/// What VoiceOver reads for a project row, in a fixed order: the name, the
/// branch, the agents waiting on you, the ones working ("nothing running"
/// when neither), then "updating" while its server comes back.
export function rowLabel({ name, branch = null, waiting = 0, working = 0, updating = false }) {
  const parts = [name];
  if (branch) parts.push(`branch ${branch}`);
  if (waiting) parts.push(`${waiting} waiting on you`);
  if (working) parts.push(`${working} working`);
  if (!waiting && !working) parts.push("nothing running");
  if (updating) parts.push("updating");
  return parts.join(", ");
}

/// The likeliest fix for a failed connect, as one short question or step —
/// a hint, not a second button (projects B, note 3). Null when there's no
/// good guess.
export function hintFor(error, conn) {
  const stage = error?.stage ?? "connect";
  const host = String(conn?.host ?? "");
  switch (stage) {
    case "connect":
    case "session":
      if (isThisMac(conn)) return "Is conch-server running in Terminal?";
      return /\.ts\.net$/i.test(host) ? "Is Tailscale on?" : "Is it on, and on this network?";
    case "auth":
      return "Is this iPhone's key installed there?";
    case "host_key":
      return "Its host key changed. Check it in Edit server";
    default:
      return null;
  }
}

const address = (conn) => isThisMac(conn) ? THIS_MAC : (conn?.port ? `${conn.host}:${conn.port}` : String(conn?.host ?? ""));

/// The inline error row for a server that can't be reached: what happened in
/// plain words, the host and the timeout (the error's own detail) in the code
/// face, the hint, and the one next step.
export function errorRow(error, { name, conn }) {
  const stage = error?.stage ?? "connect";
  const title = stage === "connect" ? `Can't reach ${name}` : headline(error, name);
  const tried = error?.tried?.length ? error.tried[error.tried.length - 1] : "";
  return { title, why: error?.detail || tried || address(conn), hint: hintFor(error, conn), action: "Reconnect" };
}

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || String(p ?? "");
const n = (v) => (typeof v === "number" && v > 0 ? v : 0);

/// One project's row.
function projectRow(a, { git, counts, updating }) {
  const name = baseName(a.path);
  const branch = git?.branch || null;
  const ahead = n(git?.ahead);
  const behind = n(git?.behind);
  const waiting = n(counts?.waiting);
  const working = n(counts?.working);
  return {
    id: a.id, name, branch, ahead, behind, aheadText: aheadText(ahead, behind),
    waiting, working,
    label: rowLabel({ name, branch, waiting, working, updating }),
    description: aheadWords(ahead, behind),
  };
}

/// The Projects tab: `{ sections, empty }`.
///
/// `groups`: serverGroups' `[{ key, conn, projects: [anchor] }]`;
/// `nameOf(conn)` the server's name on this device; `entryOf(conn)` its
/// remote status entry (remoteStatus.js) or null; `gitOf(anchor)` its
/// `{ branch, ahead?, behind? }` or null; `countsOf(anchor)` its agents'
/// `{ waiting, working }` (agentModel.js projectCounts) or null.
export function projectsModel({ groups, nameOf, entryOf, gitOf, countsOf }) {
  const sections = (groups ?? []).map((g) => {
    const name = nameOf(g.conn);
    const entry = entryOf(g.conn);
    const health = healthOf(entry);
    const collapsed = health.kind === "error";
    const updating = health.kind === "working";
    return {
      key: g.key, conn: g.conn, name, health, collapsed,
      menuLabel: `${name}: server actions`,
      error: collapsed ? errorRow(entry?.error ?? null, { name, conn: g.conn }) : null,
      foot: entry?.state === "reconnecting" ? `Back from the background: ${name} is picking up where it left off.` : null,
      rows: collapsed ? [] : g.projects.map((a) => projectRow(a, { git: gitOf(a), counts: countsOf(a), updating })),
    };
  });
  return { sections, empty: sections.length === 0 };
}

/// The server's ⋯ (projects A, note 5): Add project first (Q15), Edit
/// server, Install key, and Forget server last, set apart as destructive.
/// Ids, not actions: mobileProjects.js binds them.
export function serverMenu() {
  return [
    { id: "addProject", label: "Add project", icon: "plus" },
    { id: "edit", label: "Edit server", icon: "pencil" },
    { id: "installKey", label: "Install key", icon: "key" },
    "-",
    { id: "forget", label: "Forget server", icon: "trash", role: "destructive" },
  ];
}
