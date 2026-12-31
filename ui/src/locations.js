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
// A location stays put until it names nothing: losing the project you stood
// in (its ×, or another client removing it) lands on the most recent project
// left at the same location, else No project there — never the doc's first
// anchor, which may be anywhere. Only a location that is gone (its server
// forgotten) gives way to this machine.
//
// DOM-free so bun can test it; anchors.js and titlebar.js render it.
import { hostKey, connLabel, serverLabel, LOCAL_HOST } from "./hostPaths.js";
import { serverGroups } from "./servers.js";
import { filterCommands } from "./commands.js";

/// The location key of a connection: "local" for none.
export function locationKey(conn) {
  return hostKey(conn ?? null);
}

/// Where you are when nowhere else is chosen: this machine, or `state.home`,
/// the connection standing in for it where the app can't use the machine
/// itself (This Mac in the iPad app on a Mac, platform.js onMac).
const homeKey = (state) => locationKey(state.home);

/// Every server there is to stand on, keyed: `home` first when there is one,
/// then the saved ones and any a project names (servers.js serverGroups,
/// which fixes the order).
function serverPlaces(state) {
  const groups = serverGroups(state.servers, state.anchors ?? []).map((g) => [g.key, g.conn]);
  return new Map(state.home ? [[homeKey(state), state.home], ...groups] : groups);
}

/// The server at location `key`; null for this machine or a key that names
/// nothing.
export function locationConn(state, key) {
  return serverPlaces(state).get(key) ?? null;
}

/// Does `key` name a place in `state` — this machine, or a server it knows?
export function namesPlace(state, key) {
  return key === homeKey(state) || (typeof key === "string" && serverPlaces(state).has(key));
}

/// The selected location's key, from `{ anchors, activeAnchorId, servers,
/// location }`: the active project's location, else a `location` that still
/// names this machine or a known server, else home ("local", mostly).
export function selectedLocation(state) {
  const active = state.anchors.find((a) => a.id === state.activeAnchorId);
  if (active) return locationKey(active.connection);
  return namesPlace(state, state.location) ? state.location : homeKey(state);
}

/// What a location is called: the name this device gave it (the doc's
/// `serverNames`, hostPaths.js serverLabel), else this machine's label or the
/// server's host.
const placeName = (state, conn, localLabel) => serverLabel(conn, state.serverNames, localLabel);

/// The server menu, top to bottom: a row per location (this machine, then
/// every server in serverGroups order), then — for a selected server — its
/// actions, then "+ Connect a server…". "-" separates the groups.
///
/// Location rows: `{ kind: "location", key, conn, name, detail, selected }`.
/// Actions: `{ kind: "action", action, label, conn?, danger? }`, `action`
/// one of openFolder, reconnect, connection, rename, forget, connect. This
/// machine, selected, has its rename too (`conn` null). A named place's
/// detail line keeps what it would be called otherwise: the address, or
/// this machine's label.
/// `remoteOnly` (the touch app): no row for this machine. With a `home`
/// connection its row (`home: true`) is in this machine's place, with no
/// address and nothing to forget; `state.homeReady` is whether it is set up.
export function serverMenuEntries(state, { localLabel, remoteOnly = false }) {
  const selected = selectedLocation(state);
  const row = (key, conn) => ({
    kind: "location",
    key,
    conn,
    name: placeName(state, conn, localLabel),
    detail: key === homeKey(state)
      ? (state.serverNames?.[key] ? localLabel : "")
      : conn ? connLabel(conn) : "",
    selected: key === selected,
    ...(state.home && key === homeKey(state) ? { home: true } : {}),
  });
  const places = serverPlaces(state);
  const entries = [...(remoteOnly || state.home ? [] : [row(LOCAL_HOST, null)]), ...[...places].map(([key, conn]) => row(key, conn))];
  const conn = locationConn(state, selected);
  const act = (action, label) => ({ kind: "action", action, label, conn });
  if (state.home && selected === homeKey(state)) {
    entries.push("-", ...(state.homeReady
      ? [act("reconnect", "Reconnect"), act("connection", "Connection…"), act("rename", "Rename…")]
      : [act("connection", `Set up ${localLabel}…`)]));
  } else if (conn) {
    entries.push(
      "-",
      act("openFolder", `Open folder on ${placeName(state, conn)}…`),
      act("reconnect", "Reconnect"),
      act("connection", "Connection…"),
      act("rename", "Rename…"),
      "-",
      { ...act("forget", "Forget server…"), danger: true },
    );
  } else if (!remoteOnly) {
    entries.push("-", { kind: "action", action: "rename", label: "Rename…", conn: null });
  }
  entries.push("-", { kind: "action", action: "connect", label: "+ Connect a server…" });
  return entries;
}

/// The anchors at location `key`, worktrees included, in doc order.
const anchorsAt = (anchors, key) => anchors.filter((a) => locationKey(a.connection) === key);

/// The project menu for the selected location: its projects, each followed by
/// its worktree children (`{ anchor, depth }`), the empty state's words when
/// it has none, and its "+ Open folder…" (`{ label, conn }`).
export function projectMenuModel(state, { localLabel }) {
  const key = selectedLocation(state);
  const conn = locationConn(state, key);
  const away = conn && key !== homeKey(state);
  const items = [];
  for (const a of anchorsAt(state.anchors, key).filter((x) => !x.parentId)) {
    items.push({ anchor: a, depth: 0 });
    for (const c of state.anchors.filter((x) => x.parentId === a.id)) items.push({ anchor: c, depth: 1 });
  }
  return {
    items,
    empty: items.length ? null : `No projects on ${placeName(state, conn, localLabel)} yet`,
    open: { label: away ? `+ Open folder on ${placeName(state, conn)}…` : "+ Open folder…", conn },
  };
}

/// The ⌘P project picker's rows (projectPicker.js): every project on every
/// location, worktrees included, most recently used first (never-used ones
/// after, in doc order), then "+ Open folder…" for the selected location and
/// "No project". A row is `{ kind: "project", anchor, title, section,
/// active }` or `{ kind: "open", conn, title, section }` / `{ kind: "none",
/// title, section }`; `title` is the project's folder name and `section` its
/// place and path, so a query matches either (filterCommands, title first).
/// `sel` is the row ⏎ takes with no query: the first that isn't where you
/// stand, so ⌘P ⏎ flips back to the previous project.
///
/// `remoteOnly` (the touch app, which has no "this machine"): only server
/// projects, and the trailing rows add a project on each server and add a
/// server, in place of "Open folder…" and "No project".
export function projectPickerModel(state, query, { localLabel, remoteOnly = false }) {
  const recency = (a) => (typeof a.lastUsed === "number" ? a.lastUsed : -Infinity);
  const projects = state.anchors
    .filter((a) => !remoteOnly || a.connection)
    .map((a, i) => ({ a, i }))
    .sort((x, y) => recency(y.a) - recency(x.a) || x.i - y.i)
    .map(({ a }) => ({
      kind: "project",
      anchor: a,
      title: a.path.replace(/\/+$/, "").split("/").pop() || a.path,
      // Home collapsed to ~, or "hut" would match every project under /Users/hutson.
      section: `${placeName(state, a.connection ?? null, localLabel)} ${a.path.replace(/^\/(Users|home)\/[^/]+/, "~")}`,
      active: a.id === state.activeAnchorId,
    }));
  const tail = remoteOnly
    ? [
        ...serverGroups(state.servers, state.anchors).map((g) => ({
          kind: "open", conn: g.conn, title: `Add a project on ${placeName(state, g.conn)}…`, section: "",
        })),
        { kind: "server", title: "Add a server…", section: "" },
      ]
    : (() => {
        const { conn } = projectMenuModel(state, { localLabel }).open;
        const away = conn && locationKey(conn) !== homeKey(state);
        return [
          { kind: "open", conn, title: away ? `Open folder on ${placeName(state, conn)}…` : "Open folder…", section: "" },
          { kind: "none", title: "No project", section: "", active: !state.activeAnchorId },
        ];
      })();
  const rows = [...projects, ...tail];
  const shown = filterCommands(rows, query);
  const firstOther = shown.findIndex((r) => r.kind === "project" && !r.active);
  return { rows: shown, sel: String(query ?? "").trim() || firstOther < 0 ? 0 : firstOther };
}

/// The project at `key` used most recently (largest `lastUsed`, worktrees
/// included; the earlier one wins a tie); with no recency at all, the first
/// top-level project there; null when the location has none.
export function mostRecentProject(anchors, key) {
  const here = anchorsAt(anchors, key);
  let best = null;
  for (const a of here) {
    if (typeof a.lastUsed === "number" && (!best || a.lastUsed > best.lastUsed)) best = a;
  }
  return best ?? here.find((a) => !a.parentId) ?? here[0] ?? null;
}

/// What choosing location `key` in the server menu does: `{ kind: "stay" }`
/// for the one already selected (or a key that names nothing), `{ kind:
/// "switch", id }` to its most recent project, or `{ kind: "pick", key, conn
/// }` to open its folder picker when it has no projects.
export function chooseLocation(state, key) {
  if (key === selectedLocation(state) || !namesPlace(state, key)) return { kind: "stay" };
  const project = mostRecentProject(state.anchors, key);
  if (project) return { kind: "switch", id: project.id };
  return { kind: "pick", key, conn: locationConn(state, key) };
}

/// The anchors_apply batch for switching to project `id` (null: "No
/// project") at time `now`: setActive, a lastUsed stamp for a project, and
/// setLocation so the location survives a restart in No project.
export function activationOps(state, id, now) {
  const anchor = id == null ? null : state.anchors.find((a) => a.id === id);
  if (!anchor) {
    return [{ op: "setActive", id: null }, { op: "setLocation", location: selectedLocation(state) }];
  }
  return [
    { op: "setActive", id },
    { op: "patch", id, patch: { lastUsed: now } },
    { op: "setLocation", location: locationKey(anchor.connection) },
  ];
}

/// Where to stand once the project you stood in, at location `key`, has left
/// `state` (its anchors and servers already without it): `preferred` when that
/// is a project at the same location (another client's active), else the most
/// recent project left there, else No project there. A location that names
/// nothing any more gives way to this machine, by the same rule. Returns `{
/// id, location }`, `id` null for No project.
export function landing(state, key, preferred = null) {
  const at = namesPlace(state, key) ? key : homeKey(state);
  const project =
    state.anchors.find((a) => a.id === preferred && locationKey(a.connection) === at) ??
    mostRecentProject(state.anchors, at);
  return { id: project?.id ?? null, location: at };
}

/// Removing anchors `ids` from `state` (its servers already updated, as a
/// forget does) at time `now`: the state after, and the anchors_apply batch
/// that persists it. When the removal takes where you stand — the active
/// project, or in No project the server you stood on — you land by `landing`
/// (a No project stays No project, on this machine if its server is gone),
/// and the landing's lastUsed stamp and setLocation go out with the remove
/// (activationOps). Otherwise nothing moves.
export function removal(state, ids, now) {
  const after = { ...state, anchors: state.anchors.filter((a) => !ids.includes(a.id)) };
  const remove = { op: "remove", ids };
  const active = state.anchors.find((a) => a.id === state.activeAnchorId) ?? null;
  const was = selectedLocation(state);
  if (active ? after.anchors.includes(active) : namesPlace(after, was)) {
    return { ...after, ops: [remove, { op: "setActive", id: state.activeAnchorId ?? null }] };
  }
  const to = active ? landing(after, was) : { id: null, location: namesPlace(after, was) ? was : homeKey(after) };
  const ops = activationOps({ ...after, activeAnchorId: null, location: to.location }, to.id, now);
  const stamp = ops.find((op) => op.op === "patch");
  const anchors = stamp
    ? after.anchors.map((a) => (a.id === stamp.id ? { ...a, ...stamp.patch } : a))
    : after.anchors;
  return { ...after, anchors, activeAnchorId: to.id, location: to.location, ops: [remove, ...ops] };
}

// --- Reordering --------------------------------------------------------------
//
// The project menu lists projects in doc order, so sorting it is moving an
// anchor in that order (the chip menu's Move up / Move down, ⌥↑ / ⌥↓ on a
// focused chip, or dragging a chip onto another). A project moves only among
// its siblings — the same location's projects, or the same parent's
// worktrees — since those are all the menu shows together. One move is one
// `{ op: "move", id, before }` (anchors.rs): `id` lands just before anchor
// `before`, or last for null. Addressed by neighbour rather than by index, so
// it still lands sensibly on a doc another client has changed meanwhile.

/// The anchors listed together with `a` in the project menu, in doc order.
function siblingsOf(anchors, a) {
  const key = locationKey(a.connection);
  const parent = a.parentId ?? null;
  return anchors.filter((x) => (x.parentId ?? null) === parent && locationKey(x.connection) === key);
}

/// The ids `id` can be reordered among (itself included), in menu order.
export function siblingIds(anchors, id) {
  const a = anchors.find((x) => x.id === id);
  return a ? siblingsOf(anchors, a).map((x) => x.id) : [];
}

/// The move op that puts `id` at index `to` among its siblings (clamped), or
/// null when that leaves it where it is.
export function placeOp(anchors, id, to) {
  const a = anchors.find((x) => x.id === id);
  if (!a) return null;
  const sibs = siblingsOf(anchors, a);
  const rest = sibs.filter((x) => x !== a);
  const at = Math.max(0, Math.min(to, rest.length));
  if (at === sibs.indexOf(a)) return null;
  if (at < rest.length) return { op: "move", id, before: rest[at].id };
  // Last among its siblings: just after the last of them, wherever that is.
  const others = anchors.filter((x) => x !== a);
  return { op: "move", id, before: others[others.indexOf(rest.at(-1)) + 1]?.id ?? null };
}

/// Move up (`delta` -1) or down (+1) one place among its siblings.
export function stepOp(anchors, id, delta) {
  const at = siblingIds(anchors, id).indexOf(id);
  return at < 0 ? null : placeOp(anchors, id, at + delta);
}

/// Dropping `id` on sibling `targetId`'s upper (`below` false) or lower half.
/// Null for a target that isn't a sibling, or a drop that moves nothing.
export function dropOp(anchors, id, targetId, below) {
  if (id === targetId) return null;
  const rest = siblingIds(anchors, id).filter((x) => x !== id);
  const at = rest.indexOf(targetId);
  return at < 0 ? null : placeOp(anchors, id, at + (below ? 1 : 0));
}

/// A move op applied to an anchors list, exactly as anchors.rs applies it: an
/// unknown `id` changes nothing, an unknown `before` sends it last.
export function applyMove(anchors, { id, before }) {
  const a = anchors.find((x) => x.id === id);
  if (!a || before === id) return anchors;
  const out = anchors.filter((x) => x !== a);
  const at = out.findIndex((x) => x.id === before);
  out.splice(at < 0 ? out.length : at, 0, a);
  return out;
}
