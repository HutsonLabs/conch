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

// ---- The iPhone's stages (F3) ----------------------------------------------
//
// The eight fold into the stages a person can tell apart
// (design/iphone/add-server.html B, states.html B): SSH (connect,
// authenticate), install (probe the platform, download or upload, extract),
// start (proxy, handshake), then the step the connect was for — finding the
// server's projects (Add server) or attaching to a session (a session's
// screen). An install the connect didn't need drops out, and start says
// "Already installed": never a stage that isn't coming.

/// The connect folds, in order: `{ id, of: [status ids], label, done, needs? }`.
/// `label` is the stage as it runs (or waits); `done` once it has. A fold
/// with `needs` drops out once those all were skipped (probing the platform
/// always runs; it's the download, upload or extract that makes an install).
export const FOLDS = [
  { id: "ssh", of: ["connecting", "authenticating"], label: "Connecting over SSH", done: "Connected over SSH" },
  {
    id: "install",
    of: ["probing", "downloading_server", "uploading_server", "installing"],
    label: "Installing hut-server",
    done: "Installed hut-server",
    needs: ["downloading_server", "uploading_server", "installing"],
  },
  { id: "start", of: ["starting_proxy", "handshaking"], label: "Starting hut-server", done: "Started hut-server" },
];

/// The step after the connect, by `then`.
const THEN = {
  projects: { label: "Finding your projects", done: "Found your projects" },
  attach: { label: "Attach to the session", done: "Attached" },
};

/// The live sub-step under a running fold, in small type.
const SUB = {
  connecting: "connecting",
  authenticating: "signing in",
  probing: "detecting the platform",
  downloading_server: "downloading",
  uploading_server: "uploading",
  installing: "extracting",
  starting_proxy: "starting",
  handshaking: "handshaking",
};

/// One fold's state from its rows' (`stageRows`): failed, active, skipped
/// (none of it was needed), done, or pending.
function foldState(rows) {
  const s = rows.map((r) => r.state);
  if (s.includes("failed")) return "failed";
  if (s.includes("active")) return "active";
  if (s.every((x) => x === "skipped")) return "skipped";
  if (s.every((x) => x === "done" || x === "skipped")) return "done";
  if (s.every((x) => x === "pending")) return "pending";
  return "active";
}

/// The iPhone's stages for `rows` (stageRows' output):
/// `[{ id, label, state, current, detail }]`, state `done | active | pending
/// | failed`. `then`: the step after the connect, `projects` (Add server) or
/// `attach` (a session). `finished`: that step is done too. `current` is the
/// status id running inside an active fold; `detail` its sub-step in words.
export function foldStages(rows, { then = "projects", finished = false } = {}) {
  const byId = new Map((rows ?? []).map((r) => [r.id, r]));
  const out = [];
  let installSkipped = false;
  let blocked = false;
  for (const f of FOLDS) {
    const mine = f.of.map((id) => byId.get(id) ?? { id, state: "pending" });
    const unneeded = f.needs?.every((id) => byId.get(id)?.state === "skipped") ?? false;
    const state = foldState(mine);
    if (state === "skipped" || (unneeded && state === "done")) {
      if (f.id === "install") installSkipped = true;
      continue;
    }
    const cur = state === "active" || state === "failed" ? mine.find((r) => r.state === state) ?? null : null;
    const current = cur?.id ?? null;
    const parts = [];
    if (f.id === "start" && installSkipped) parts.push("Already installed");
    if (state === "active" && current) parts.push(SUB[current]);
    out.push({
      id: f.id,
      label: state === "done" ? f.done : f.label,
      state,
      current,
      detail: parts.length ? parts.join(" · ") : null,
    });
    if (state !== "done") blocked = true;
  }
  const last = THEN[then] ?? THEN.projects;
  const lastState = blocked ? "pending" : finished ? "done" : "active";
  out.push({
    id: THEN[then] ? then : "projects",
    label: lastState === "done" ? last.done : last.label,
    state: lastState,
    current: null,
    detail: null,
  });
  return out;
}

/// "Step 2 of 4": the running (or failed) fold's place, else the last once
/// all are done, else the first.
export function foldStep(folds) {
  const of = folds.length;
  const i = folds.findIndex((f) => f.state === "active" || f.state === "failed");
  if (i >= 0) return { step: i + 1, of };
  if (of && folds.every((f) => f.state === "done")) return { step: of, of };
  const p = folds.findIndex((f) => f.state === "pending");
  return { step: p >= 0 ? p + 1 : 1, of };
}
