// Local backup of unsaved remote buffers (docs/plans/remote-server.md §3,
// "Never lose work"; Zed's unsaved-buffer backup). A dirty buffer on an SSH
// host or a paired device is copied to localStorage keyed by connection and
// path, together with the base hash it was loaded at, so neither a dead link
// nor an app restart loses it. Local files are never backed up: the disk is
// right there.

import { remoteKey } from "./remoteStatus.js";

/// Namespace of the backup entries in localStorage; versioned so a future
/// format change can't be misread as today's.
const PREFIX = "termhut.remoteBackup.v1:";

/// The entries in `entries` under the workspace rooted at `root`. The root
/// may be spelled with a trailing slash, and may be `/` itself — a naive
/// `root + "/"` prefix would be `//` there and match nothing, stranding the
/// backups for good.
export function backupsUnder(entries, root) {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return entries.filter((e) => e.path.startsWith(prefix));
}

/// A backup store over `storage` (localStorage's interface). `put`, `get`,
/// `remove`, and `list(conn?)` of `{ conn, path, text, baseHash, savedAt }`.
///
/// Every entry lives under its own localStorage key (`PREFIX` + connection
/// key + NUL + path) so one buffer's write never rewrites the others, and a
/// crash mid-write can corrupt at most the entry it was writing — which
/// `list` then skips. A full storage (QuotaExceededError) makes `put` answer
/// false: losing the backup must never cost the editor its buffer.
export function createBackupStore(storage) {
  const keyOf = (conn, path) => `${PREFIX}${remoteKey(conn)}\u0000${path}`;
  const parse = (raw) => {
    try {
      const e = JSON.parse(raw);
      return e && typeof e.path === "string" && typeof e.text === "string" && e.conn ? e : null;
    } catch {
      return null;
    }
  };
  return {
    /// Back up `path` on `conn`; true when the backup landed.
    put(conn, path, { text, baseHash }) {
      if (!remoteKey(conn)) return false; // local: the disk is right there
      const entry = { conn, path, text, baseHash: baseHash ?? null, savedAt: Date.now() };
      try {
        storage.setItem(keyOf(conn, path), JSON.stringify(entry));
        return true;
      } catch {
        return false;
      }
    },
    get(conn, path) {
      if (!remoteKey(conn)) return null;
      const raw = storage.getItem(keyOf(conn, path));
      return raw == null ? null : parse(raw);
    },
    remove(conn, path) {
      if (remoteKey(conn)) storage.removeItem(keyOf(conn, path));
    },
    /// Every backup, or only `conn`'s — enumerated from storage itself, so a
    /// fresh launch finds what the last one left behind.
    list(conn) {
      const want = conn === undefined ? null : remoteKey(conn);
      const out = [];
      for (let i = 0; i < storage.length; i++) {
        const k = storage.key(i);
        if (!k?.startsWith(PREFIX)) continue;
        const e = parse(storage.getItem(k));
        if (!e || k !== keyOf(e.conn, e.path)) continue; // corrupt or foreign
        if (want && remoteKey(e.conn) !== want) continue;
        out.push(e);
      }
      return out;
    },
  };
}
