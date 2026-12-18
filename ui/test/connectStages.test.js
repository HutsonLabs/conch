// Pins ui/src/connectStages.js: the connect dialog's stage list
// (docs/plans/remote-server.md, Zed table "Connection UI"; T3.3 / T8.2).
//
// The ids and labels must be hut-proto's ConnectStatus exactly — the same
// words Zed's status delegate shows — and the rows must say at a glance what
// is done, what is running, what was not needed, and where it stopped.
import { test, expect } from "bun:test";
import { CONNECT_STAGES, FOLDS, foldStages, foldStep, stageLabel, stageRows } from "../src/connectStages.js";

test("the stages are Zed's, in the order a connect walks them, with hut-proto's labels", () => {
  expect(CONNECT_STAGES).toEqual([
    { id: "connecting", label: "Connecting", stage: "connect" },
    { id: "authenticating", label: "Authenticating", stage: "auth" },
    { id: "probing", label: "Detecting remote platform", stage: "probe" },
    { id: "downloading_server", label: "Downloading remote development server on host", stage: "download" },
    { id: "uploading_server", label: "Uploading remote development server", stage: "upload" },
    { id: "installing", label: "Extracting remote development server", stage: "install" },
    { id: "starting_proxy", label: "Starting proxy", stage: "spawn" },
    { id: "handshaking", label: "Handshaking with remote development server", stage: "handshake" },
  ]);
});

test("stageLabel reads a status id as the dialog shows it, and never loses an unknown one", () => {
  expect(stageLabel("starting_proxy")).toBe("Starting proxy");
  expect(stageLabel("warp_drive")).toBe("warp_drive");
});

const states = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.state]));

test("before any report, every stage is pending", () => {
  const rows = stageRows([]);
  expect(rows.map((r) => r.id)).toEqual(CONNECT_STAGES.map((s) => s.id));
  expect(rows.every((r) => r.state === "pending")).toBe(true);
});

test("the latest report is active, earlier ones done, later ones pending", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "downloading_server"]);
  expect(states(rows)).toEqual({
    connecting: "done",
    authenticating: "done",
    probing: "done",
    downloading_server: "active",
    uploading_server: "pending",
    installing: "pending",
    starting_proxy: "pending",
    handshaking: "pending",
  });
});

test("stages a connect didn't need (a correct binary already installed) read as skipped, not pending", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "starting_proxy"]);
  const s = states(rows);
  expect(s.downloading_server).toBe("skipped");
  expect(s.uploading_server).toBe("skipped");
  expect(s.installing).toBe("skipped");
  expect(s.starting_proxy).toBe("active");
  expect(s.handshaking).toBe("pending");
});

test("the failed stage is marked failed and nothing after it looks like it's still coming", () => {
  const error = { stage: "spawn", kind: "fixable", tried: [], remedy: "retry", detail: "noexec", status: "starting_proxy" };
  const rows = stageRows(["connecting", "authenticating", "probing", "starting_proxy"], { error });
  const s = states(rows);
  expect(s.starting_proxy).toBe("failed");
  expect(s.connecting).toBe("done");
  expect(s.handshaking).toBe("pending");
  expect(rows.filter((r) => r.state === "failed")).toHaveLength(1);
  expect(rows.some((r) => r.state === "active")).toBe(false);
});

test("an error whose status was never reported still lands on its own row", () => {
  // Auth failing before the backend got to say "Authenticating".
  const error = { stage: "auth", kind: "fixable", tried: [], remedy: "retry", detail: "", status: "authenticating" };
  const s = states(stageRows(["connecting"], { error }));
  expect(s.connecting).toBe("done");
  expect(s.authenticating).toBe("failed");
});

test("an error with no status falls back to the row for its stage", () => {
  const error = { stage: "download", kind: "transient", tried: ["curl: 429"], remedy: "retry", detail: "", status: null };
  const s = states(stageRows(["connecting", "authenticating", "probing"], { error }));
  expect(s.downloading_server).toBe("failed");
});

test("once connected, nothing is active or pending: every row is done or skipped", () => {
  const rows = stageRows(
    ["connecting", "authenticating", "probing", "downloading_server", "installing", "starting_proxy", "handshaking"],
    { done: true },
  );
  const s = states(rows);
  expect(s.uploading_server).toBe("skipped");
  expect(s.handshaking).toBe("done");
  expect(rows.every((r) => r.state === "done" || r.state === "skipped")).toBe(true);
});

test("a fallback that went back to an earlier stage keeps the order of the list, not of arrival", () => {
  // Remote download failed and the client uploaded instead: both ran, the list
  // still reads top to bottom.
  const rows = stageRows(["connecting", "authenticating", "probing", "downloading_server", "uploading_server"]);
  expect(rows.map((r) => r.id)).toEqual(CONNECT_STAGES.map((s) => s.id));
  expect(states(rows).downloading_server).toBe("done");
  expect(states(rows).uploading_server).toBe("active");
});

test("a repeated report (a reconnect walking the stages again) doesn't duplicate rows", () => {
  const rows = stageRows(["connecting", "authenticating", "connecting"]);
  expect(rows).toHaveLength(CONNECT_STAGES.length);
});

test("an unknown status from a newer backend is ignored rather than breaking the list", () => {
  const rows = stageRows(["connecting", "warp_drive"]);
  expect(rows).toHaveLength(CONNECT_STAGES.length);
  expect(states(rows).connecting).toBe("active");
});

test("every row carries its label, so the dialog never renders an id", () => {
  for (const r of stageRows(["connecting"])) {
    expect(r.label).toBe(stageLabel(r.id));
  }
});

// ---- foldStages: the iPhone's stages (F3) ---------------------------------
//
// The eight fold into the stages a person can tell apart: SSH (connect,
// authenticate), install (probe, download or upload, extract), start (proxy,
// handshake), then the step the connect was for — finding projects on Add
// server (add-server.html B, "Step 2 of 4") or attaching on a session
// (states.html B, "Step 2 of 3", where hut-server was already installed).

const folded = (rows, opts) => foldStages(rows, opts).map((g) => [g.id, g.state]);

test("the folds cover every connect stage once, in order", () => {
  expect(FOLDS.map((f) => f.id)).toEqual(["ssh", "install", "start"]);
  expect(FOLDS.flatMap((f) => f.of)).toEqual(CONNECT_STAGES.map((s) => s.id));
});

test("add-server B: four stages, SSH done, installing active, the rest pending, with the mockup's words", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "downloading_server"]);
  const f = foldStages(rows);
  expect(f.map((g) => [g.id, g.state, g.label])).toEqual([
    ["ssh", "done", "Connected over SSH"],
    ["install", "active", "Installing hut-server"],
    ["start", "pending", "Starting hut-server"],
    ["projects", "pending", "Finding your projects"],
  ]);
  expect(f[1].current).toBe("downloading_server");
  expect(f[1].detail).toBe("downloading");
  expect(foldStep(f)).toEqual({ step: 2, of: 4 });
});

test("states B: an install that wasn't needed drops out, and start says so: \"Already installed · handshaking\"", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "starting_proxy", "handshaking"]);
  const f = foldStages(rows, { then: "attach" });
  expect(f.map((g) => [g.id, g.state, g.label])).toEqual([
    ["ssh", "done", "Connected over SSH"],
    ["start", "active", "Starting hut-server"],
    ["attach", "pending", "Attach to the session"],
  ]);
  expect(f[1].detail).toBe("Already installed · handshaking");
  expect(foldStep(f)).toEqual({ step: 2, of: 3 });
});

test("before any report, SSH is pending and nothing is skipped", () => {
  expect(folded(stageRows([]))).toEqual([
    ["ssh", "pending"], ["install", "pending"], ["start", "pending"], ["projects", "pending"],
  ]);
  expect(foldStages(stageRows([]))[0].label).toBe("Connecting over SSH");
  expect(foldStep(foldStages(stageRows([])))).toEqual({ step: 1, of: 4 });
});

test("SSH in progress: active, with the live sub-step in small type", () => {
  const f = foldStages(stageRows(["connecting", "authenticating"]));
  expect(f[0]).toMatchObject({ id: "ssh", state: "active", label: "Connecting over SSH", current: "authenticating", detail: "signing in" });
});

test("a failure marks its fold failed and leaves everything after it pending", () => {
  const error = { stage: "spawn", status: "starting_proxy", detail: "noexec" };
  const rows = stageRows(["connecting", "authenticating", "probing", "starting_proxy"], { error });
  expect(folded(rows)).toEqual([["ssh", "done"], ["start", "failed"], ["projects", "pending"]]);
  expect(foldStep(foldStages(rows))).toEqual({ step: 2, of: 3 });
});

test("connected: the last step runs until the caller says it's finished", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "starting_proxy", "handshaking"], { done: true });
  expect(folded(rows)).toEqual([["ssh", "done"], ["start", "done"], ["projects", "active"]]);
  expect(folded(rows, { finished: true })).toEqual([["ssh", "done"], ["start", "done"], ["projects", "done"]]);
  expect(foldStages(rows, { finished: true }).at(-1).label).toBe("Found your projects");
  expect(foldStep(foldStages(rows, { finished: true }))).toEqual({ step: 3, of: 3 });
});

test("a download that fell back to an upload is still one install stage", () => {
  const rows = stageRows(["connecting", "authenticating", "probing", "downloading_server", "uploading_server"]);
  expect(folded(rows)).toEqual([["ssh", "done"], ["install", "active"], ["start", "pending"], ["projects", "pending"]]);
  expect(foldStages(rows)[1].detail).toBe("uploading");
});
