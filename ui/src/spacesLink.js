// Open in term.hut from Spaces, pure: what a redeemed launch becomes
// (docs/plans/spaces-open.md, "term.hut"). The backend checks the
// termhut://clone link, redeems its ticket and clones the repository on
// this computer (src-tauri/src/spaces_link.rs); spacesLinkUi.js walks the
// steps below in a panel. This module is the words, the rows, the folder
// remembered per forge and the file that opens at the end.
//
// DOM-free so bun can test it.

/// The panel's steps, in the order the flow walks them.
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

// The folder last chosen for each forge, in `storage` (localStorage): the
// picker starts there next time.
const FOLDERS = "hut.spaces.lastFolder";

function readFolders(storage) {
  try {
    const v = JSON.parse(storage?.getItem(FOLDERS) ?? "null");
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export function lastFolder(storage, forge) {
  const f = readFolders(storage)[forge];
  return typeof f === "string" && f ? f : null;
}

export function rememberFolder(storage, forge, folder) {
  try {
    storage?.setItem(FOLDERS, JSON.stringify({ ...readFolders(storage), [forge]: folder }));
  } catch {
    // A full or missing store only costs the picker its starting place.
  }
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
