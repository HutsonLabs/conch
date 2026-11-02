// Open in term.hut from Spaces, pure: what a redeemed launch becomes
// (docs/plans/spaces-open.md, "term.hut"). The backend checks the
// termhut://clone link, redeems its ticket and clones the repository on
// this computer or on a server (src-tauri/src/spaces_link.rs);
// spacesLinkUi.js shows one sheet — where it goes, the forge's trust folded
// in — and then walks the steps below in the same panel. This module is the
// words, the rows, where the clone goes by default (the place and the folder
// remembered per forge), and the file that opens at the end.
//
// DOM-free so bun can test it.
import { hostKey, LOCAL_HOST, connLabel } from "./hostPaths.js";
import { DISCOVERY_ROOTS, expandHome, tildePath } from "./servers.js";

/// The panel's steps, in the order the flow walks them once the sheet's
/// primary button is pressed. "Choosing a folder" is only a confirmation by
/// then: the sheet chose it, before the redeem (whose key is the place's).
export const LINK_STEPS = [
  { id: "key", label: "Setting up your key" },
  { id: "folder", label: "Choosing a folder" },
  { id: "clone", label: "Cloning" },
  { id: "open", label: "Opening" },
];

/// The rows with the flow at step `at` (an index; LINK_STEPS.length when
/// it's finished): `[{ id, label, state }]`, state done | active | failed |
/// pending — the connect dialog's `.connect-stage` states.
export function stepRows(at, failed = false) {
  return LINK_STEPS.map(({ id, label }, i) => ({
    id,
    label,
    state: i < at ? "done" : i > at ? "pending" : failed ? "failed" : "active",
  }));
}

/// The panel's title, naming the repository once the redeem says which.
export function panelTitle(repo) {
  return repo?.full_name ? `Opening ${repo.full_name} from Spaces` : "Opening from Spaces";
}

/// The folder picker's title.
export function pickerTitle(repo) {
  return `Where should ${repo?.full_name || "this repository"} go?`;
}

/// A forge's host (with a port, if it has one), as the user knows it.
export function forgeHost(forge) {
  try {
    return new URL(forge).host;
  } catch {
    return String(forge);
  }
}

/// The question the first link from a forge asks.
export function trustQuestion(forge) {
  return `Open repositories from Spaces at ${forgeHost(forge)}?`;
}

// Where each forge's clones went, in `storage` (localStorage), so the next
// link from it needs nothing but the primary button: the place (LAST_PLACE,
// forge -> hostKey, LOCAL_HOST for this computer) and the folder per place
// (FOLDERS). This computer's folder keeps the bare forge key it had before
// servers were a place, so a folder chosen then is still the default.
const FOLDERS = "hut.spaces.lastFolder";
const LAST_PLACE = "hut.spaces.lastPlace";

function readMap(storage, key) {
  try {
    const v = JSON.parse(storage?.getItem(key) ?? "null");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function writeMap(storage, key, k, v) {
  try {
    storage?.setItem(key, JSON.stringify({ ...readMap(storage, key), [k]: v }));
  } catch {
    // A full or missing store only costs the sheet its remembered default.
  }
}

const folderKey = (forge, place) => (!place || place === LOCAL_HOST ? forge : `${place} ${forge}`);
const str = (v) => (typeof v === "string" && v ? v : null);

/// The folder last used for `forge` on `place` (a hostKey; this computer
/// when absent), or null.
export function lastFolder(storage, forge, place = LOCAL_HOST) {
  return str(readMap(storage, FOLDERS)[folderKey(forge, place)]);
}

export function rememberFolder(storage, forge, folder, place = LOCAL_HOST) {
  writeMap(storage, FOLDERS, folderKey(forge, place), folder);
}

/// The place (a hostKey) last cloned onto from `forge`, or null.
export function lastPlace(storage, forge) {
  return str(readMap(storage, LAST_PLACE)[forge]);
}

export function rememberPlace(storage, forge, place) {
  writeMap(storage, LAST_PLACE, forge, place);
}

/// Where a clone can go: this computer when there is one (platform.js
/// hasLocalMachine), then every saved server (servers.js serverGroups'
/// conns, in its order). `[{ key, conn, label }]`; conn is null for this
/// computer.
export function clonePlaces({ local = false, localLabel = "This computer", servers = [] } = {}) {
  const out = local ? [{ key: LOCAL_HOST, conn: null, label: localLabel }] : [];
  for (const conn of servers) {
    const key = hostKey(conn);
    if (conn?.host && !out.some((p) => p.key === key)) out.push({ key, conn, label: conn.host });
  }
  return out;
}

/// The place the sheet starts on: the one last used for this forge, else
/// the active project's (its server, or this computer for a local one), else
/// the only server, else the first place. `active` is the active project's
/// hostKey (LOCAL_HOST for a local project), or null with none open.
export function defaultPlace(places, { last = null, active = null } = {}) {
  const has = (k) => (k ? places.find((p) => p.key === k) : undefined);
  const servers = places.filter((p) => p.conn);
  return has(last) ?? has(active) ?? (servers.length === 1 ? servers[0] : null) ?? places[0] ?? null;
}

/// A server's default folder: the first of the usual checkout roots
/// (servers.js DISCOVERY_ROOTS) its home has, else ~/code (the clone makes
/// it) — `~`-relative, as the folder field shows it. `entries` is home's
/// listing (fs_list); with no home known, ~/code.
export function serverFolder(home, entries = []) {
  const dirs = new Set((entries ?? []).filter((e) => e?.isDir).map((e) => e.name));
  const root = DISCOVERY_ROOTS.find((r) => dirs.has(r)) ?? "code";
  return home ? tildePath(`${home.replace(/\/+$/, "")}/${root}`, home) : `~/${root}`;
}

/// Whose key the redeem adds to the Spaces account: "this Mac's" (the
/// local label, lower-cased), or the server's.
export function keyOwner(place) {
  if (!place) return "this computer's";
  return place.conn ? `${place.label}'s` : `${place.label.replace(/^This\b/, "this")}'s`;
}

/// The sheet's words for the clone about to happen. The repository can't be
/// named yet: the link carries only a ticket, and the redeem that says which
/// repository it is waits for the place, whose key it posts.
/// `{ title, line, trust, primary }`: `trust` is null for a forge already
/// trusted, else the line a forge's first link adds, and the primary button
/// then says it does both.
export function sheetWords({ forge, place, folder, trusted }) {
  const host = forgeHost(forge);
  return {
    title: "Open from Spaces",
    line: `Clone from ${host} onto ${place?.label ?? "…"} in ${folder || "…"}`,
    trust: trusted ? null : `term.hut will add ${keyOwner(place)} key to your account at ${host}.`,
    primary: trusted ? "Clone" : "Trust & Clone",
  };
}

/// The folder the clone is sent, from what the field holds: trimmed, a
/// server's `~` expanded against its home when known (servers.js
/// expandHome; spaces_link.rs remote_dir_word expands it on the server
/// otherwise). Null for an empty field.
export function chosenFolder(text, home = null) {
  const t = String(text ?? "").trim();
  if (!t) return null;
  return home ? expandHome(t, home) : t;
}

/// A place as the progress panel and errors name it.
export function placeLabel(place) {
  return place?.conn ? connLabel(place.conn) : (place?.label ?? "");
}

/// What opens once the repository is on disk: its folder, and for
/// `edit_file` the file at `path` (relative to the repository) at `line`.
/// Every other action opens the repository.
export function openTarget(launch, root) {
  const folder = String(root).replace(/(.)\/+$/, "$1");
  const path = launch?.action === "edit_file" && launch.path ? String(launch.path).replace(/^\/+/, "") : null;
  return {
    folder,
    file: path ? `${folder}/${path}` : null,
    line: path && Number.isInteger(launch.line) ? launch.line : null,
  };
}

/// The toast for a checkout with uncommitted changes, which the launch
/// left as it was.
export function dirtyNote(root) {
  return `${root} has uncommitted changes, so term.hut opened it as it is.`;
}
