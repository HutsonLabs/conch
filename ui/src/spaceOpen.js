// Open in term.hut from Spaces, pure: what a redeemed launch becomes
// (docs/plans/spaces-open.md, "term.hut"). The backend checks the
// termhut://open link, redeems its ticket and pins the space's host key
// (src-tauri/src/space_open.rs); spaceOpenUi.js walks the steps below in a
// panel. This module is the words, the rows, the saved server and the
// folder and file that open at the end.
//
// DOM-free so bun can test it.
import { isSpace, serverName } from "./hostPaths.js";

export { isSpace, serverName };

// The Spaces mark (Spaces' web/assets/logo.svg): a Reuleaux triangle in
// three faces, each with its own blue-to-violet gradient. Built in, never
// fetched, so it draws offline and before the forge answers.
const SPACE_FACES = [
  { d: "M80 32 Q300 150 365 260 Q330 430 128 570 A540 540 0 0 1 80 32Z", from: "hsl(217,92%,45%)", to: "hsl(217,92%,70%)" },
  { d: "M80 32 A540 540 0 0 1 570 260 L365 260 Q300 150 80 32Z", from: "hsl(232,97%,40%)", to: "hsl(232,97%,60%)" },
  { d: "M365 260 L570 260 A540 540 0 0 1 128 570 Q330 430 365 260Z", from: "hsl(267,84%,25%)", to: "hsl(267,84%,40%)" },
];

/// The Spaces mark as an inline `<svg>`, sized like the server glyph it
/// stands in for. `uid` keeps its gradient ids apart from every other copy
/// on the page: a duplicated id paints from whichever comes first, which may
/// be a hidden one.
export function spaceMarkSvg(uid) {
  const id = (i) => `space-mark-${uid}-${i}`;
  const grads = SPACE_FACES.map(
    (f, i) =>
      `<linearGradient id="${id(i)}" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${f.from}"/><stop offset="1" stop-color="${f.to}"/></linearGradient>`,
  ).join("");
  const faces = SPACE_FACES.map((f, i) => `<path fill="url(#${id(i)})" d="${f.d}"/>`).join("");
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="20 22 560 560" aria-hidden="true">' +
    `<defs>${grads}</defs>${faces}</svg>`
  );
}

/// The panel's steps, in the order the flow walks them.
export const SPACE_STEPS = [
  { id: "key", label: "Setting up your key" },
  { id: "start", label: "Starting your space" },
  { id: "connect", label: "Connecting" },
  { id: "clone", label: "Cloning" },
  { id: "open", label: "Opening" },
];

/// The rows with the flow at step `at` (an index; SPACE_STEPS.length when
/// it's finished): `[{ id, label, state }]`, state done | active | failed |
/// pending — the connect dialog's `.connect-stage` states.
export function stepRows(at, failed = false) {
  return SPACE_STEPS.map(({ id, label }, i) => ({
    id,
    label,
    state: i < at ? "done" : i > at ? "pending" : failed ? "failed" : "active",
  }));
}

/// `Org/repo` from a clone URL: its last two path segments, `.git` dropped.
export function repoName(cloneUrl) {
  const parts = String(cloneUrl ?? "").replace(/\.git$/, "").split("/").filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join("/") : "";
}

/// The panel's title, naming the repository once the launch says which.
export function panelTitle(launch) {
  const name = repoName(launch?.clone_url);
  return name ? `Opening ${name} from Spaces` : "Opening from Spaces";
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

/// The space's SSH connection: the connection-pool key, nothing more.
export function spaceConn(space) {
  return { host: space.host, user: space.user, port: space.port };
}

/// The saved server for a redeemed launch: the connection plus `kind:
/// "space"`, the forge it came from, its name for the titlebar and the
/// forge's icon (anchors.rs upsertServer keeps these across re-saves).
export function spaceServer(resp, forge) {
  const server = { ...spaceConn(resp.space), kind: "space", forge, label: resp.space.name };
  if (resp.forge?.icon_url) server.icon_url = resp.forge.icon_url;
  return server;
}

/// What opens once the repository is on the space: its folder, and for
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

/// Why an `ssh_probe` of the space didn't get in, in one sentence; null when
/// it did. The redeem has just installed the key and pinned the host key, so
/// any of these is the space's doing, not something to fix here.
export function probeFailure(probe) {
  const d = probe?.diagnosis ?? {};
  const where = `${probe?.hostname}:${probe?.port}`;
  switch (d.kind) {
    case "ok":
      return null;
    case "tcp":
      return `Couldn't reach ${where}: ${d.detail}`;
    case "hostKeyChanged":
      return `The space's host key changed (${d.fingerprint}). Remove its line for ${where} from ~/.ssh/known_hosts if you expect this.`;
    case "hostKeyUnknown":
      return `The space's host key isn't pinned for ${where}.`;
    case "noIdentities":
      return "No key to connect with.";
    case "keyEncrypted":
      return `${d.path} is locked. Add it to ssh-agent and try again.`;
    case "authRejected":
      return `The space didn't accept your key (${probe?.user}@${where}).`;
    default:
      return `Couldn't connect to the space: ${d.kind}`;
  }
}
