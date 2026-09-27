// Locations, pure: where the titlebar's two menus get their rows (owner
// request 2026-09-26: "The server menu should show all the options. The
// project menu should only show projects based on the selected location.").
//
// A location is this machine or one saved server, keyed by hostKey ("local",
// or `user@host:port` the way SshConn::key spells it). The server button's
// menu lists every location and, for a server, that server's actions; the
// project menu lists only the selected location's projects. Choosing a
// location lands on its most recently used project (anchors carry
// `lastUsed`, stamped on every switch), or, with none there yet, opens that
// location's folder picker.
//
// The selected location is the active project's, when there is one. With
// "No project" it is the doc's `location` (anchors.rs setLocation), so
// standing in No project on a server keeps that server selected.
//
// DOM-free so bun can test it; anchors.js and titlebar.js render it.

/// The location key of a connection: "local" for none.
export function locationKey(conn) {
  throw new Error(`todo: locationKey(${JSON.stringify(conn)})`);
}

/// The selected location's key, from `{ anchors, activeAnchorId, servers,
/// location }`: the active project's location, else a `location` that still
/// names this machine or a known server, else "local".
export function selectedLocation(state) {
  throw new Error(`todo: selectedLocation(${typeof state})`);
}

/// The server menu, top to bottom: a row per location (this machine, then
/// every server in allServers order), then — for a selected server — its
/// actions, then "+ Connect a server…". "-" separates the groups.
///
/// Location rows: `{ kind: "location", key, conn, name, detail, selected }`.
/// Actions: `{ kind: "action", action, label, conn?, danger? }`, `action`
/// one of openFolder, reconnect, connection, forget, connect.
export function serverMenuEntries(state, { localLabel }) {
  throw new Error(`todo: serverMenuEntries(${typeof state}, ${localLabel})`);
}

/// The project menu for the selected location: its projects, each followed by
/// its worktree children (`{ anchor, depth }`), the empty state's words when
/// it has none, and its "+ Open folder…" (`{ label, conn }`).
export function projectMenuModel(state, { localLabel }) {
  throw new Error(`todo: projectMenuModel(${typeof state}, ${localLabel})`);
}

/// The project at `key` used most recently (largest `lastUsed`, worktrees
/// included; the earlier one wins a tie); with no recency at all, the first
/// top-level project there; null when the location has none.
export function mostRecentProject(anchors, key) {
  throw new Error(`todo: mostRecentProject(${anchors?.length}, ${key})`);
}

/// What choosing location `key` in the server menu does: `{ kind: "stay" }`
/// for the one already selected (or a key that names nothing), `{ kind:
/// "switch", id }` to its most recent project, or `{ kind: "pick", key, conn
/// }` to open its folder picker when it has no projects.
export function chooseLocation(state, key) {
  throw new Error(`todo: chooseLocation(${typeof state}, ${key})`);
}

/// The anchors_apply batch for switching to project `id` (null: "No
/// project") at time `now`: setActive, a lastUsed stamp for a project, and
/// setLocation so the location survives a restart in No project.
export function activationOps(state, id, now) {
  throw new Error(`todo: activationOps(${typeof state}, ${id}, ${now})`);
}
