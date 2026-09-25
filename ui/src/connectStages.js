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
export const CONNECT_STAGES = [
  { id: "connecting", label: "Connecting", stage: "connect" },
  { id: "authenticating", label: "Authenticating", stage: "auth" },
  { id: "probing", label: "Detecting remote platform", stage: "probe" },
  { id: "downloading_server", label: "Downloading remote development server on host", stage: "download" },
  { id: "uploading_server", label: "Uploading remote development server", stage: "upload" },
  { id: "installing", label: "Extracting remote development server", stage: "install" },
  { id: "starting_proxy", label: "Starting proxy", stage: "spawn" },
  { id: "handshaking", label: "Handshaking with remote development server", stage: "handshake" },
];

const INDEX = new Map(CONNECT_STAGES.map((s, i) => [s.id, i]));

/// The label for a status id, or the id itself when it is unknown.
export function stageLabel(id) {
  const i = INDEX.get(id);
  return i === undefined ? id : CONNECT_STAGES[i].label;
}

/// The dialog rows for the statuses `seen` so far (in arrival order):
/// `[{ id, label, state }]` with state `done | active | pending | skipped |
/// failed`. `error` marks the stage that failed; `done` means connected.
///
/// The list always reads in Zed's order, whatever order the reports came in
/// (a download that fell back to an upload reported both). A stage the
/// connect never reported but walked past — no download when the right
/// binary is already installed — is `skipped`, not `pending`: the dialog must
/// not suggest it is still coming. Unknown ids (a newer backend) are ignored.
export function stageRows(seen, { error = null, done = false } = {}) {
  const known = seen.filter((id) => INDEX.has(id));
  const reported = new Set(known);
  const latest = known.length ? known[known.length - 1] : null;
  // The failed row: the status the error was raised under, else the first
  // stage it belongs to (an error the backend didn't tag with a status).
  let failed = null;
  if (error) {
    if (INDEX.has(error.status)) failed = error.status;
    else failed = CONNECT_STAGES.find((s) => s.stage === error.stage)?.id ?? null;
  }
  // How far the connect got: everything before this row was either done or
  // not needed.
  let reach = -1;
  for (const id of reported) reach = Math.max(reach, INDEX.get(id));
  if (failed) reach = Math.max(reach, INDEX.get(failed));
  return CONNECT_STAGES.map(({ id, label }, i) => {
    let state;
    if (id === failed) state = "failed";
    else if (reported.has(id)) state = id === latest && !done && !error ? "active" : "done";
    else if (done || i < reach) state = "skipped";
    else state = "pending";
    return { id, label, state };
  });
}
