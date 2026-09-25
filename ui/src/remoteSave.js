// Remote saves, pure: the base-hash save flow, conflict resolution and
// offline editing for SSH and paired workspaces (docs/plans/remote-server.md
// §3: "Saves are conflict-checked", "Offline editing").
//
// The editor remembers the hash of what it loaded; every save carries it as
// `baseHash`, and the server refuses to overwrite a file that changed
// underneath (`conflict:` error). The user then chooses keep-mine,
// take-theirs or diff. While the workspace is disconnected buffers stay
// editable; a save is deferred (kept in the local backup) and nothing is
// written on reconnect until the user saves again, after the buffer has been
// re-checked against the remote base hash.

/// The conflict in a failed save's error, `{ remoteHash }`, or null when the
/// error is anything else.
export function parseConflict(err) {
  throw new Error("todo: parseConflict");
}

/// Lowercase hex SHA-256 of a string's UTF-8 bytes (hut-core's content_hash).
export async function sha256Hex(text) {
  throw new Error("todo: sha256Hex");
}

/// The conflict dialog's choices, in order: `[{ id, label }]`.
export const CONFLICT_CHOICES = [];

/// The status line for a save result on `host`.
export function saveStatusText(result, host) {
  throw new Error("todo: saveStatusText");
}

/// The save flow. `fx`: `{ invoke, backups, isOffline(conn) }`.
export function createRemoteSaver(fx) {
  throw new Error("todo: createRemoteSaver");
}
