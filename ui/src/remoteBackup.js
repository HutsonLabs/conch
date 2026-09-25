// Local backup of unsaved remote buffers (docs/plans/remote-server.md §3,
// "Never lose work"; Zed's unsaved-buffer backup). A dirty buffer on an SSH
// host or a paired device is copied to localStorage keyed by connection and
// path, together with the base hash it was loaded at, so neither a dead link
// nor an app restart loses it. Local files are never backed up: the disk is
// right there.

/// A backup store over `storage` (localStorage's interface). `put`, `get`,
/// `remove`, and `list(conn?)` of `{ conn, path, text, baseHash, savedAt }`.
export function createBackupStore(storage) {
  throw new Error("todo: createBackupStore");
}
