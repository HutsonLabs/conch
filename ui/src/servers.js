// Remote servers, pure: which servers there are to stand on and the "open folder
// on a server" picker's path handling (owner request 2026-09-26, Zed's
// remote projects: log in to a server once, then open any folder on it
// without typing the host again).
//
// A server is a connection descriptor { host, user?, port? } saved in the
// anchors doc (`servers`, anchors.rs upsertServer / removeServer). Servers
// saved before this existed live only on their projects, so the groups are
// the saved list plus any server a project names that the list doesn't.
//
// DOM-free so bun can test it; locations.js lists the servers in the server
// menu and serverPicker.js drives the picker.
import { hostKey } from "./hostPaths.js";

/// The server groups, in order: saved servers first (the order
/// they were connected in), then any server only a project names, in project
/// order. Each carries its top-level projects; worktrees nested under a
/// project are rendered with their parent, not grouped here.
export function serverGroups(saved, anchors) {
  const groups = new Map();
  const add = (conn) => {
    const key = hostKey(conn);
    if (!groups.has(key)) groups.set(key, { key, conn, projects: [] });
    return groups.get(key);
  };
  for (const s of Array.isArray(saved) ? saved : []) if (s?.host) add(s);
  for (const a of anchors) {
    if (a.connection && !a.parentId) add(a.connection).projects.push(a);
  }
  return [...groups.values()];
}

/// The directories people keep their checkouts in, looked into one level deep
/// when discovering projects on a server.
export const DISCOVERY_ROOTS = [
  "code", "Code", "src", "projects", "Projects", "dev", "repos", "work", "git", "Developer", "workspace",
];

/// At most this many folders are asked "are you a git repo?" per server.
export const DISCOVERY_CAP = 60;

/// Expand a leading `~` against the server's home directory.
export function expandHome(text, home) {
  if (text === "~") return home;
  if (text.startsWith("~/")) return home.replace(/\/+$/, "") + text.slice(1);
  return text;
}

/// A path as a human reads it on that server: its home as `~`.
export function tildePath(path, home) {
  if (!home || home === "/") return path;
  const h = home.replace(/\/+$/, "");
  if (path === h) return "~";
  return path.startsWith(h + "/") ? "~" + path.slice(h.length) : path;
}

/// Split what's typed into the directory to list and the name being typed in
/// it: "~/code/te" → { dir: "/home/u/code", prefix: "te" }, "~/code/" →
/// { dir: "/home/u/code", prefix: "" }. Anything that isn't absolute once
/// `~` is expanded is taken relative to home.
export function splitTyped(text, home) {
  let full = expandHome(text.trim() || "~/", home);
  if (!full.startsWith("/")) full = home.replace(/\/+$/, "") + "/" + full;
  const cut = full.lastIndexOf("/");
  return { dir: full.slice(0, cut) || "/", prefix: full.slice(cut + 1) };
}

/// The directories in a listing that match the name being typed: prefix
/// matches first, then the rest that contain it, case-insensitively. Hidden
/// folders show only once a dot is typed.
export function matchDirs(entries, prefix) {
  const q = prefix.toLowerCase();
  const dirs = entries.filter((e) => e.isDir && (q.startsWith(".") || !e.name.startsWith(".")));
  const starts = dirs.filter((e) => e.name.toLowerCase().startsWith(q));
  const contains = dirs.filter((e) => !e.name.toLowerCase().startsWith(q) && e.name.toLowerCase().includes(q));
  return [...starts, ...contains].map((e) => e.name);
}

/// Where discovery looks, given home's listing: the folders directly in home,
/// and which of them are checkout roots worth listing one level further.
/// Roots themselves aren't candidates — `~/code` is where projects live, not
/// a project.
export function discoveryPlan(home, homeEntries) {
  const h = home.replace(/\/+$/, "");
  const dirs = homeEntries.filter((e) => e.isDir && !e.name.startsWith(".")).map((e) => e.name);
  const roots = dirs.filter((n) => DISCOVERY_ROOTS.includes(n)).map((n) => `${h}/${n}`);
  const direct = dirs.filter((n) => !DISCOVERY_ROOTS.includes(n)).map((n) => `${h}/${n}`);
  return { roots, direct };
}
