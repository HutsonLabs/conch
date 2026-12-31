// Path identity across workspaces, pure: normalising a directory, deciding
// whether two paths are even comparable, and rendering one the way a human
// reads it.
//
// The one rule everything here exists to enforce: A PATH COMPARISON IS ONLY
// MEANINGFUL WITHIN ONE FILESYSTEM. `/srv/app/main.rs` on your mac and
// `/srv/app/main.rs` on a build box are different files, and treating them as
// one is the worst bug a surface that reverts hunks could have — hence
// `hostKey`/`sameHost`, which every caller is expected to check first.
//
// Pure and DOM-free on purpose (the gitHunks.js precedent): the connection
// key is duplicated from anchors.js rather than imported, because anchors.js
// reaches for the DOM at load and this has to be importable from anywhere.
//
// Containment is lexical: there is no realpath in the UI, and asking the
// backend for one would be a round trip per row. That has one real
// consequence (a symlinked path reads as outside the root it actually
// resolves into) and one common macOS artifact, which IS handled — see
// PRIVATE_ALIASES.

import { THIS_MAC, isThisMac } from "./thisMac.js";

/// The connection-pool key for a descriptor, or "local" for a local one. Must
/// agree with anchors.js's connKey (which mirrors SshConn::key() in ssh.rs) —
/// duplicated rather than imported because this module is pure: anchors.js
/// reaches for the DOM at load. Same split editor.js's `hostKey` makes.
export const LOCAL_HOST = "local";

export function hostKey(conn) {
  if (!conn) return LOCAL_HOST;
  return `${conn.user ?? ""}@${conn.host}:${conn.port ?? 0}`;
}

/// How a connection reads to a human: `user@host:port`, omitting the parts it
/// doesn't carry. The one rendering of a connection (anchors.js re-exports it
/// for the chrome; locations.js labels the server menu's rows with it).
export function connLabel(c) {
  if (isThisMac(c)) return THIS_MAC;
  return `${c.user ? `${c.user}@` : ""}${c.host}${c.port ? `:${c.port}` : ""}`;
}

/// What a place is called on this device: the name given it here (the
/// anchors doc's `serverNames`, keyed by hostKey, so "local" names this
/// machine and two addresses of one machine keep a name each), else a
/// server's host, else `localLabel` for this machine. The one rendering of a
/// place's name; connLabel stays its address.
export function serverLabel(conn, names = null, localLabel = "") {
  return names?.[hostKey(conn ?? null)] || (isThisMac(conn) ? THIS_MAC : conn ? conn.host : localLabel);
}

/// Are two things on the same filesystem? The precondition for comparing any
/// two paths at all.
export const sameHost = (a, b) => hostKey(a) === hostKey(b);

// macOS puts the real /tmp, /var and /etc under /private and symlinks the
// short names on top. A shell's OSC 7 report carries the physical path
// ("/private/var/folders/…") while an anchor picked through the folder dialog
// carries the short one — a pure prefix test on those two says "outside the
// workspace" for a directory that IS the workspace. This is the one symlink
// case common enough to hard-code; every other one degrades to a false
// "outside", which is why the cwd check is the only one that types anything
// and even that one needs a click.
const PRIVATE_ALIASES = /^\/private(\/(?:tmp|var|etc)(?:\/|$))/;

/// A path in the one form every comparison and label here uses: absolute,
/// `~` expanded against `home`, `.`/`..` collapsed, no trailing slash (except
/// the root itself), macOS /private aliases folded away. Falsy → "".
export function normDir(p, home = null) {
  let s = String(p ?? "").trim();
  if (!s) return "";
  if (s === "~") s = home ?? s;
  else if (s.startsWith("~/")) s = home ? home + s.slice(1) : s;
  // A relative path can't be compared to anything — it has no root. Returned
  // as-is so the caller's isUnder simply fails rather than inventing a root.
  if (!s.startsWith("/")) return s.replace(/\/+$/, "");
  const parts = [];
  for (const seg of s.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  s = "/" + parts.join("/");
  return s.replace(PRIVATE_ALIASES, "$1").replace(/(.)\/+$/, "$1");
}

/// Is `child` at or inside `parent`? Both are normalised first, so trailing
/// slashes and `~` don't matter. The `/` boundary is required, which is the
/// whole reason this isn't a startsWith: `/a/foobar` is NOT under `/a/foo`.
/// Relative or empty input is never "under" anything.
export function isUnder(child, parent, home = null) {
  const c = normDir(child, home);
  const p = normDir(parent, home);
  if (!c || !p || !c.startsWith("/") || !p.startsWith("/")) return false;
  if (c === p) return true;
  return c.startsWith(p === "/" ? "/" : p + "/");
}

/// A path as a human reads it: workspace-relative when it's inside the root
/// (the form the tree, the mentions and the transcript all use), else
/// home-relative, else absolute.
export function displayPath(path, { root = null, home = null } = {}) {
  const p = normDir(path, home);
  if (!p) return "";
  if (root && isUnder(p, root, home)) {
    const r = normDir(root, home);
    return p === r ? "." : p.slice(r.length + 1);
  }
  const h = home ? normDir(home) : null;
  if (h && (p === h || p.startsWith(h + "/"))) return "~" + p.slice(h.length);
  return p;
}
