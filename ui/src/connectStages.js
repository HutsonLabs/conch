// The connect dialog's stage list, pure: Zed's status-delegate stages
// ("Connecting", "Downloading remote development server on host", …) in the
// order a connect walks them, and the row state of each as the backend's
// `remote://state` status reports arrive (docs/plans/remote-server.md, Zed
// table "Connection UI", T3.3 / T8.2).
//
// The ids and labels mirror hut-proto's `ConnectStatus` exactly, so the
// dialog, the workspace chip and `th remote doctor` name a stage the same way.

/// `[{ id, label, stage }]` in Zed's order; `stage` is the `RemoteError`
/// stage a failure during it belongs to.
export const CONNECT_STAGES = [];

/// The label for a status id, or the id itself when it is unknown.
export function stageLabel(id) {
  throw new Error("todo: stageLabel");
}

/// The dialog rows for the statuses `seen` so far (in arrival order):
/// `[{ id, label, state }]` with state `done | active | pending | skipped |
/// failed`. `error` marks the stage that failed; `done` means connected.
export function stageRows(seen, { error = null, done = false } = {}) {
  throw new Error("todo: stageRows");
}
