// Pins ui/src/connectStages.js: the connect dialog's stage list
// (docs/plans/remote-server.md, Zed table "Connection UI"; T3.3 / T8.2).
//
// The ids and labels must be hut-proto's ConnectStatus exactly — the same
// words Zed's status delegate shows — and the rows must say at a glance what
// is done, what is running, what was not needed, and where it stopped.
import { test, expect } from "bun:test";
import { CONNECT_STAGES, stageLabel, stageRows } from "../src/connectStages.js";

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
