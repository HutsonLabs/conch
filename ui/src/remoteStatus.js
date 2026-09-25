// Remote workspace liveness, pure: the per-connection store the backend's
// `remote://state` / `remote://incident` / `remote://restarted` events fold
// into, and the view model of the workspace chip that reads it
// (docs/plans/remote-server.md, T8.2 → G8.2 and "Tell the user once").
//
// Why a store rather than the titlebar's old `downConns` set: with hut-server
// required, "up or down" is no longer the whole story. A workspace is
// connecting (and which Zed status stage it is on), connected, reconnecting
// (requests are queued, nothing is failing yet) or disconnected (and which
// stage failed, and why). The chip, the incident message, the editor's save
// policy and the connect dialog all read the same entry, so they can never
// disagree about a host.
//
// No DOM and no Tauri: the transport is injected (`bindRemoteEvents(listen,
// …)`, `hydrate(invoke, …)`) so bun pins every rule here.

/// The four workspace states, in the backend's spelling.
export const STATES = [];

/// The store key for a connection: a key string passes through unchanged; a
/// peer descriptor is `peer:<id>`; an SSH descriptor is `user@host:port`
/// with the defaults spelled out (anchors.js connKey / SshConn::key()).
/// null for a local workspace.
export function remoteKey(conn) {
  throw new Error("todo: remoteKey");
}

/// A fresh store. Entries are `{ state, status, error }` per connection key.
/// `state(payload)`, `incident(payload)` and `restarted(payload)` take the
/// three events' payloads; `get(conn)`, `subscribe(fn(key, entry))` and
/// `onRestarted(fn(key, rehydrated))` read them back.
export function createRemoteStatus() {
  throw new Error("todo: createRemoteStatus");
}

/// Wire the three backend events into `store` through the injected `listen`.
export function bindRemoteEvents(listen, store) {
  throw new Error("todo: bindRemoteEvents");
}

/// Ask the backend (`remote_state {conn}`) where a workspace stands, for a
/// page that loads after the events it would have heard.
export function hydrate(invoke, store, conn) {
  throw new Error("todo: hydrate");
}

/// The workspace chip for one entry: `{ label, tone, tooltip }`, or null
/// when there is nothing remote to report.
export function chipModel(entry, host) {
  throw new Error("todo: chipModel");
}

/// Whether saves to this workspace must be deferred (kept locally) rather
/// than sent: true only once the workspace has reached `disconnected`.
export function savesDeferred(entry) {
  throw new Error("todo: savesDeferred");
}
