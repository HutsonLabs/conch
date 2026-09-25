// The incident message, pure: one plain-language message per workspace per
// incident, built from the backend's structured `RemoteError`
// (docs/plans/remote-server.md, "Failure handling and forgiveness" §4–§5).
//
// The message says what failed and where ("Couldn't start term.hut's server
// on build-box"), what was already tried (collapsed), and offers the remedy
// buttons. It never shows a raw error string as the headline, and it never
// repeats per command: every request that fails inside one incident is
// covered by the one message already on screen.
//
// No DOM and no Tauri: the remedy runner takes its effects injected.

/// Button text per `Remedy` id (hut-proto's snake_case spelling).
export const REMEDY_LABELS = {};

/// The plain-language headline for a `RemoteError` on `host`.
export function headline(error, host) {
  throw new Error("todo: headline");
}

/// Everything the incident message renders: `{ headline, detail, tried,
/// actions }`. `tried` is null or `{ summary, items, collapsed }`; `actions`
/// is `[{ remedy, label }]`, primary first.
export function incidentMessage(error, { host, ssh }) {
  throw new Error("todo: incidentMessage");
}

/// One message per workspace per incident. `report(key, error)` →
/// `{ id, isNew }` (a later error in the same incident updates it in place);
/// `current(key)` is the error the open message shows; `resolve(key)` closes
/// the incident; `covers(key)` says whether a per-command failure is already
/// explained on screen.
export function createIncidentLog() {
  throw new Error("todo: createIncidentLog");
}

/// The one note a daemon restart earns (`remote://restarted`).
export function restartNote(host, rehydrated) {
  throw new Error("todo: restartNote");
}

/// Run a remedy button. `fx`: `{ invoke, openTerminal, openSettings, copy }`.
export function runRemedy(fx, conn, remedy) {
  throw new Error("todo: runRemedy");
}
