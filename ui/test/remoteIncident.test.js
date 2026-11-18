// Pins ui/src/remoteIncident.js: the one message a remote failure earns
// (docs/plans/remote-server.md "Failure handling and forgiveness" §4–§5).
//
// Three promises are pinned: the headline says in plain words what failed and
// where, never a raw error string or a snake_case id; what was tried is there
// but collapsed; and the buttons are the error's remedy plus the way in that
// always works for an SSH host — a terminal. Then the dedupe: however many
// commands fail inside one incident, the user sees one message.
import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import {
  REMEDY_LABELS,
  headline,
  incidentMessage,
  createIncidentLog,
  restartNote,
  runRemedy,
  serverDirSetting,
  syncServerDir,
  createIncidentBoard,
} from "../src/remoteIncident.js";

/// A RemoteError as the backend serializes it (hut-proto error.rs).
const err = (stage, over = {}) => ({
  stage,
  kind: "fixable",
  retryable: false,
  tried: [],
  remedy: "retry",
  detail: "",
  status: null,
  ...over,
});

const STAGES = [
  "connect", "auth", "host_key", "probe", "download", "upload",
  "verify", "install", "spawn", "handshake", "session", "command",
];

// --- remedy labels -------------------------------------------------------------

test("every remedy the backend can send has its button text", () => {
  expect(REMEDY_LABELS).toEqual({
    retry: "Retry",
    restart_server: "Restart server",
    reinstall_server: "Reinstall server",
    upload_instead_of_download: "Upload instead of download",
    set_server_directory: "Set server directory…",
    open_terminal_on_host: "Open terminal on host",
    show_server_log: "Show server log",
    copy_diagnostics: "Copy diagnostics",
    copy_install_command: "Copy install command",
  });
});

// --- headlines -----------------------------------------------------------------

test("each stage has its own plain-language headline naming the host", () => {
  expect(headline(err("connect"), "build-box")).toBe("Couldn't reach build-box");
  expect(headline(err("auth"), "build-box")).toBe("Couldn't sign in to build-box");
  expect(headline(err("host_key"), "build-box")).toBe("Couldn't verify build-box's identity");
  expect(headline(err("probe"), "build-box")).toBe("Couldn't detect build-box's platform");
  expect(headline(err("download"), "build-box")).toBe("Couldn't download term.hut's server on build-box");
  expect(headline(err("upload"), "build-box")).toBe("Couldn't upload term.hut's server to build-box");
  expect(headline(err("verify"), "build-box")).toBe("Couldn't verify term.hut's server on build-box");
  expect(headline(err("install"), "build-box")).toBe("Couldn't install term.hut's server on build-box");
  expect(headline(err("spawn"), "build-box")).toBe("Couldn't start term.hut's server on build-box");
  expect(headline(err("handshake"), "build-box")).toBe("Couldn't talk to term.hut's server on build-box");
  expect(headline(err("session"), "build-box")).toBe("Lost the connection to build-box");
  expect(headline(err("command"), "build-box")).toBe("A request to build-box failed");
});

test("no two stages share a headline, and none leaks a stage id", () => {
  const seen = new Set();
  for (const s of STAGES) {
    const h = headline(err(s), "build-box");
    expect(h).toContain("build-box");
    expect(h).not.toContain("_");
    seen.add(h);
  }
  expect(seen.size).toBe(STAGES.length);
});

test("an unsupported host is said as what it is, not as a failed step", () => {
  const e = err("probe", { kind: "unsupported", detail: "FreeBSD amd64" });
  expect(headline(e, "bsd-box")).toBe("bsd-box can't run term.hut's server");
});

test("an unknown stage from a newer backend still gets a sentence, not undefined", () => {
  const h = headline(err("teleport"), "build-box");
  expect(h).toContain("build-box");
  expect(h).not.toContain("undefined");
  expect(h).not.toContain("teleport");
});

// --- the message ---------------------------------------------------------------

test("the message carries the headline and the detail as its reason", () => {
  const m = incidentMessage(
    err("spawn", { detail: "$HOME is mounted noexec", remedy: "set_server_directory" }),
    { host: "build-box" },
  );
  expect(m.headline).toBe("Couldn't start term.hut's server on build-box");
  expect(m.detail).toBe("$HOME is mounted noexec");
});

test("what was tried is kept, oldest first, but collapsed behind a count", () => {
  const tried = ["curl: 403", "wget: not found", "upload: sftp ok, exec: noexec"];
  const m = incidentMessage(err("download", { tried }), { host: "build-box" });
  expect(m.tried.collapsed).toBe(true);
  expect(m.tried.items).toEqual(tried);
  expect(m.tried.summary).toBe("Tried 3 things");
});

test("one attempt reads in the singular; none means no tried section at all", () => {
  expect(incidentMessage(err("download", { tried: ["curl: 403"] }), { host: "h" }).tried.summary)
    .toBe("Tried 1 thing");
  expect(incidentMessage(err("download"), { host: "h" }).tried).toBeNull();
});

test("the error's own remedy is the primary button", () => {
  const m = incidentMessage(err("download", { remedy: "upload_instead_of_download" }), { host: "h" });
  expect(m.actions[0]).toEqual({ remedy: "upload_instead_of_download", label: "Upload instead of download" });
});

test("an SSH workspace always offers a terminal on the host, because it works with the server down", () => {
  for (const s of STAGES) {
    const m = incidentMessage(err(s, { remedy: "reinstall_server" }), { host: "h" });
    expect(m.actions.map((a) => a.remedy)).toContain("open_terminal_on_host");
  }
});

test("every card offers Retry after its own remedy: the fix happens elsewhere, and Retry is how the workspace picks it up", () => {
  const t = incidentMessage(
    err("session", { kind: "transient", retryable: true, remedy: "show_server_log" }),
    { host: "h" },
  );
  expect(t.actions.map((a) => a.remedy)).toContain("retry");
  // Fixable: the key added to the agent, the host key accepted, the server
  // directory set. A first connect that failed never retries by itself, so
  // without the button the workspace would stay down until a wake.
  for (const e of [
    err("install", { remedy: "set_server_directory" }),
    err("auth", { remedy: "copy_diagnostics" }),
    err("host_key", { remedy: "copy_diagnostics" }),
    err("spawn", { kind: "bug", remedy: "show_server_log" }),
  ]) {
    const ids = incidentMessage(e, { host: "h" }).actions.map((a) => a.remedy);
    expect(ids).toContain("retry");
    expect(ids.indexOf("retry")).toBe(ids[0] === "retry" ? 0 : 1);
  }
  // A host that can't run the server at all: retrying changes nothing.
  const u = incidentMessage(err("probe", { kind: "unsupported", remedy: "copy_diagnostics" }), { host: "h" });
  expect(u.actions.map((a) => a.remedy)).not.toContain("retry");
});

test("copy diagnostics is always offered, and no button ever appears twice", () => {
  const cases = [
    err("spawn", { remedy: "open_terminal_on_host" }),
    err("session", { kind: "transient", retryable: true, remedy: "retry" }),
    err("handshake", { kind: "bug", remedy: "copy_diagnostics" }),
  ];
  for (const e of cases) {
    const ids = incidentMessage(e, { host: "h" }).actions.map((a) => a.remedy);
    expect(ids).toContain("copy_diagnostics");
    expect(new Set(ids).size).toBe(ids.length);
  }
});

test("button order: remedy, retry, terminal, diagnostics", () => {
  const m = incidentMessage(
    err("session", { kind: "transient", retryable: true, remedy: "show_server_log" }),
    { host: "h" },
  );
  expect(m.actions.map((a) => a.remedy)).toEqual([
    "show_server_log", "retry", "restart_server", "open_terminal_on_host", "copy_diagnostics",
  ]);
});

test("Restart server is offered when the server was up and stopped answering, never for a connect that never got there", () => {
  for (const stage of ["session", "handshake"]) {
    const ids = incidentMessage(err(stage, { kind: "transient", retryable: true }), { host: "h" }).actions.map((a) => a.remedy);
    expect(ids).toContain("restart_server");
  }
  for (const stage of ["connect", "auth", "install", "spawn"]) {
    const ids = incidentMessage(err(stage), { host: "h" }).actions.map((a) => a.remedy);
    expect(ids).not.toContain("restart_server");
  }
  expect(REMEDY_LABELS.restart_server).toBe("Restart server");
});

test("an error naming restart_server (hut-proto's Remedy::RestartServer) leads with Restart server, once", () => {
  const m = incidentMessage(
    err("session", { kind: "transient", retryable: true, remedy: "restart_server", detail: "the server didn't answer fs_list in 30 s" }),
    { host: "h" },
  );
  expect(m.actions.map((a) => a.remedy)).toEqual([
    "restart_server", "retry", "open_terminal_on_host", "copy_diagnostics",
  ]);
  expect(m.actions[0].label).toBe("Restart server");
});

test("a bug shows the panic text from the server log as its detail", () => {
  const m = incidentMessage(
    err("session", { kind: "bug", detail: "panicked at 'index out of bounds' (handlers.rs:212)", remedy: "show_server_log" }),
    { host: "h" },
  );
  expect(m.detail).toContain("panicked at");
});

// --- one incident, one message -------------------------------------------------

test("however many commands fail inside one incident, only the first report is new", () => {
  const log = createIncidentLog();
  const first = log.report("dev@build-box:22", err("session", { kind: "transient", retryable: true }));
  expect(first.isNew).toBe(true);
  for (let i = 0; i < 5; i++) {
    const again = log.report("dev@build-box:22", err("command"));
    expect(again.isNew).toBe(false);
    expect(again.id).toBe(first.id);
  }
});

test("while an incident is open, per-command failures on that workspace are already explained", () => {
  const log = createIncidentLog();
  expect(log.covers("dev@build-box:22")).toBe(false);
  log.report("dev@build-box:22", err("session"));
  expect(log.covers("dev@build-box:22")).toBe(true);
  // Another workspace's errors are its own news.
  expect(log.covers("me@studio:22")).toBe(false);
});

test("incidents are per workspace: two hosts failing at once get two messages", () => {
  const log = createIncidentLog();
  const a = log.report("dev@build-box:22", err("session"));
  const b = log.report("me@studio:22", err("session"));
  expect(a.isNew && b.isNew).toBe(true);
  expect(a.id).not.toBe(b.id);
});

test("once the workspace recovers, the next failure is a new incident with a new message", () => {
  const log = createIncidentLog();
  const a = log.report("dev@build-box:22", err("session"));
  log.resolve("dev@build-box:22");
  expect(log.covers("dev@build-box:22")).toBe(false);
  const b = log.report("dev@build-box:22", err("session"));
  expect(b.isNew).toBe(true);
  expect(b.id).not.toBe(a.id);
});

test("a later, worse error inside the same incident updates the message instead of adding one", () => {
  const log = createIncidentLog();
  const a = log.report("k", err("session", { kind: "transient", retryable: true }));
  const b = log.report("k", err("spawn", { kind: "bug", remedy: "show_server_log" }));
  expect(b.isNew).toBe(false);
  expect(b.id).toBe(a.id);
  expect(log.current("k")).toMatchObject({ stage: "spawn", kind: "bug" });
});

// --- restarts -------------------------------------------------------------------

test("a daemon restart is one short note naming the host", () => {
  const n = restartNote("build-box", { docs: 3, watches: 1, ptys: 0 });
  expect(n).toContain("build-box");
  expect(n).toContain("restarted");
  expect(restartNote("build-box", undefined)).toContain("build-box");
});

test("the restart note reads the backend's count of what was restored", () => {
  // remote://restarted carries `rehydrated` as the number of intents sent.
  expect(restartNote("studio", 3)).toBe("term.hut's server on studio restarted — restored 3 open items");
  expect(restartNote("studio", 1)).toBe("term.hut's server on studio restarted — restored 1 open item");
  expect(restartNote("studio", 0)).toBe("term.hut's server on studio restarted");
});

// The window re-attached a paired device's terminals itself after its daemon
// restarted, and the note counted them (a third argument). Pairing is gone,
// and an SSH workspace's terminals ride their own SSH channel, which a
// daemon restart never touches (coordinator decision 2026-09-26): the note
// counts only what the backend restored, and takes nothing else.
test("the restart note takes no count of re-attached terminals", () => {
  expect(restartNote.length).toBe(2);
  expect(restartNote("studio", 3, 2)).toBe("term.hut's server on studio restarted — restored 3 open items");
  expect(restartNote("studio", 0, 2)).toBe("term.hut's server on studio restarted");
  const src = readFileSync(join(import.meta.dir, "../src/remoteIncident.js"), "utf8");
  expect(src).not.toMatch(/re-?attach/i);
});

// Every remote workspace is an SSH one, so there is no `ssh` option to tell
// one apart (it existed beside paired devices): the message takes `{ host }`.
test("no caller passes the message an `ssh` option", () => {
  const offenders = [];
  for (const file of readdirSync(join(import.meta.dir, "../src")).filter((f) => f.endsWith(".js"))) {
    const src = readFileSync(join(import.meta.dir, "../src", file), "utf8");
    for (const m of src.matchAll(/incidentMessage\(([^;]*?)\);/gs)) {
      if (/\bssh\s*:/.test(m[1])) offenders.push(`${file}: ${m[0]}`);
    }
  }
  expect(offenders).toEqual([]);
});

// --- remedy buttons ------------------------------------------------------------

function fakeFx(answer = null) {
  const fx = { calls: [], terminals: [], settings: [], copied: [] };
  fx.invoke = (cmd, args) => (fx.calls.push([cmd, args]), Promise.resolve(answer));
  fx.openTerminal = (conn) => fx.terminals.push(conn);
  fx.openSettings = (pane) => fx.settings.push(pane);
  fx.copy = (text) => fx.copied.push(text);
  fx.shown = [];
  fx.showLog = (text, conn) => fx.shown.push([text, conn]);
  return fx;
}
const BOX = { host: "build-box", user: "dev", port: 22 };

test("server-side remedies go to the backend as remote_remedy", async () => {
  for (const remedy of ["retry", "reinstall_server", "upload_instead_of_download", "show_server_log"]) {
    const fx = fakeFx();
    await runRemedy(fx, BOX, remedy);
    expect(fx.calls).toEqual([["remote_remedy", { conn: BOX, remedy }]]);
  }
});

test("Open terminal on host opens a terminal locally and never waits on the server", async () => {
  const fx = fakeFx();
  await runRemedy(fx, BOX, "open_terminal_on_host");
  expect(fx.terminals).toEqual([BOX]);
  expect(fx.calls).toEqual([]);
});

test("the copy remedies copy what the backend produces (the doctor report, the install command)", async () => {
  for (const remedy of ["copy_diagnostics", "copy_install_command"]) {
    const fx = fakeFx(`report for ${remedy}`);
    await runRemedy(fx, BOX, remedy);
    expect(fx.calls).toEqual([["remote_remedy", { conn: BOX, remedy }]]);
    expect(fx.copied).toEqual([`report for ${remedy}`]);
  }
});

test("Show server log shows the log lines the backend returns, and says so when there are none", async () => {
  const fx = fakeFx("line one\nthread 'main' panicked at handlers.rs:212");
  fx.shown = [];
  fx.showLog = (text, conn) => fx.shown.push([text, conn]);
  await runRemedy(fx, BOX, "show_server_log");
  expect(fx.calls).toEqual([["remote_remedy", { conn: BOX, remedy: "show_server_log" }]]);
  expect(fx.shown).toEqual([["line one\nthread 'main' panicked at handlers.rs:212", BOX]]);

  const empty = fakeFx("");
  empty.shown = [];
  empty.showLog = (text) => empty.shown.push(text);
  await runRemedy(empty, BOX, "show_server_log");
  expect(empty.shown.length).toBe(1);
  expect(empty.shown[0]).toMatch(/no log lines/i);
});

test("Set server directory opens the setting it names rather than guessing a path", async () => {
  const fx = fakeFx();
  await runRemedy(fx, BOX, "set_server_directory");
  expect(fx.settings).toEqual(["remote"]);
  expect(fx.calls).toEqual([]);
});

test("a remedy the backend rejects surfaces as a rejection, not a silent no-op", async () => {
  const fx = fakeFx();
  fx.invoke = () => Promise.reject("still no route to host");
  await expect(runRemedy(fx, BOX, "retry")).rejects.toBe("still no route to host");
});

// --- the server directory setting ------------------------------------------------

test("the server directory setting takes what the installer takes: absolute, or under ~/", () => {
  expect(serverDirSetting("/opt/hut")).toBe("/opt/hut");
  expect(serverDirSetting("~/bin/hut")).toBe("~/bin/hut");
  expect(serverDirSetting("~")).toBe("~");
  expect(serverDirSetting("  /opt/hut  ")).toBe("/opt/hut");
  // Relative paths would depend on the exec channel's working directory, and
  // `~user/` is not a spelling the installer resolves.
  for (const bad of ["opt/hut", "./hut", "~other/hut", "", "   ", null, undefined, 7]) {
    expect(serverDirSetting(bad)).toBeNull();
  }
});

test("a set server directory goes to the backend with every remedy, so Retry after setting it uses it", async () => {
  for (const remedy of ["retry", "reinstall_server", "upload_instead_of_download", "copy_install_command"]) {
    const fx = fakeFx();
    fx.serverDir = () => "/opt/hut";
    await runRemedy(fx, BOX, remedy);
    expect(fx.calls).toEqual([["remote_remedy", { conn: BOX, remedy, serverDir: "/opt/hut" }]]);
  }
});

test("an unset or invalid server directory is never sent", async () => {
  for (const dir of ["", "relative/dir"]) {
    const fx = fakeFx();
    fx.serverDir = () => dir;
    await runRemedy(fx, BOX, "retry");
    expect(fx.calls).toEqual([["remote_remedy", { conn: BOX, remedy: "retry" }]]);
  }
});

/// The setting's value, and a stand-in for settings.js's change feed.
function dirSource(initial) {
  const src = { value: initial, subs: new Set(), calls: [] };
  src.set = (v) => {
    src.value = v;
    for (const fn of src.subs) fn();
  };
  src.fx = {
    invoke: async (cmd, args) => void src.calls.push([cmd, args]),
    serverDir: () => src.value,
    onChange: (fn) => {
      src.subs.add(fn);
      return () => src.subs.delete(fn);
    },
  };
  return src;
}

test("the server directory reaches the backend up front, so every connect and reconnect installs there", () => {
  const src = dirSource("/opt/hut");
  syncServerDir(src.fx);
  expect(src.calls).toEqual([["remote_settings", { serverDir: "/opt/hut" }]]);
});

test("changing the server directory tells the backend again; clearing it sends null", () => {
  const src = dirSource("");
  syncServerDir(src.fx);
  src.set("~/bin/hut");
  src.set("   ");
  expect(src.calls).toEqual([
    ["remote_settings", { serverDir: null }],
    ["remote_settings", { serverDir: "~/bin/hut" }],
    ["remote_settings", { serverDir: null }],
  ]);
});

test("an invalid server directory is sent as unset, and an unchanged one is not sent twice", () => {
  const src = dirSource("relative/dir");
  syncServerDir(src.fx);
  src.set("also/relative");
  src.set("/opt/hut");
  src.set(" /opt/hut ");
  expect(src.calls).toEqual([
    ["remote_settings", { serverDir: null }],
    ["remote_settings", { serverDir: "/opt/hut" }],
  ]);
});

test("a backend that refuses the server directory doesn't break the page, and stopping the sync stops it", async () => {
  const src = dirSource("/opt/hut");
  src.fx.invoke = async (cmd, args) => {
    src.calls.push([cmd, args]);
    throw "unknown command";
  };
  const stop = syncServerDir(src.fx);
  await new Promise((r) => setTimeout(r, 0));
  stop();
  src.set("/srv/hut");
  expect(src.calls).toEqual([["remote_settings", { serverDir: "/opt/hut" }]]);
});

// --- the incident's lifecycle ---------------------------------------------------

const down = (error) => ({ state: "disconnected", status: null, error });

test("a workspace that goes down with an error gets one card; repeats of the same incident don't add cards", () => {
  const board = createIncidentBoard();
  const lost = err("session", { kind: "transient", retryable: true });
  expect(board.change("k", down(lost))).toEqual({ card: "new", reconnected: false });
  expect(board.current("k")).toEqual(lost);
  expect(board.change("k", down(lost)).card).toBeNull();
  expect(board.change("k", down(err("command", { kind: "transient" }))).card).toBeNull();
});

test("a worse error in the same incident redraws the card in place", () => {
  const board = createIncidentBoard();
  board.change("k", down(err("session", { kind: "transient" })));
  const spawn = err("spawn", { kind: "bug" });
  expect(board.change("k", down(spawn)).card).toBe("update");
  expect(board.current("k")).toEqual(spawn);
});

test("a dismissed card stays dismissed for the rest of its incident", () => {
  const board = createIncidentBoard();
  board.change("k", down(err("session", { kind: "transient" })));
  board.dismiss("k");
  expect(board.change("k", down(err("spawn", { kind: "bug" }))).card).toBeNull();
});

test("while connecting or reconnecting failures are still being retried, and earn no card", () => {
  const board = createIncidentBoard();
  const e = err("connect", { kind: "transient" });
  expect(board.change("k", { state: "connecting", status: "connecting", error: e }).card).toBeNull();
  expect(board.change("k", { state: "reconnecting", status: null, error: e }).card).toBeNull();
  expect(board.change("k", down(null)).card).toBeNull(); // down, but nothing to explain
});

test("recovering closes the card and fires the reconnect hook; the next failure is a new card", () => {
  const board = createIncidentBoard();
  board.change("k", down(err("session", { kind: "transient" })));
  expect(board.change("k", { state: "connected", status: null, error: null })).toEqual({ card: "close", reconnected: true });
  expect(board.current("k")).toBeNull();
  expect(board.change("k", down(err("session", { kind: "transient" }))).card).toBe("new");
});

test("a dismissed incident still closes on recovery, and the next one is shown again", () => {
  const board = createIncidentBoard();
  board.change("k", down(err("session", { kind: "transient" })));
  board.dismiss("k");
  expect(board.change("k", { state: "connected", status: null, error: null })).toEqual({ card: null, reconnected: true });
  expect(board.change("k", down(err("session", { kind: "transient" }))).card).toBe("new");
});

test("only a comeback is a reconnect: the first connect, or a repeated connected, is not", () => {
  const board = createIncidentBoard();
  const up = { state: "connected", status: null, error: null };
  board.change("k", { state: "connecting", status: "connecting", error: null });
  expect(board.change("k", up).reconnected).toBe(false);
  expect(board.change("k", up).reconnected).toBe(false);
  board.change("k", { state: "reconnecting", status: null, error: null });
  expect(board.change("k", up).reconnected).toBe(true);
});

test("cards are per workspace", () => {
  const board = createIncidentBoard();
  expect(board.change("a", down(err("session"))).card).toBe("new");
  expect(board.change("b", down(err("session"))).card).toBe("new");
  board.dismiss("a");
  expect(board.change("b", down(err("spawn", { kind: "bug" }))).card).toBe("update");
});

test("covers: a workspace's request failures are explained while it is down or its incident is open", () => {
  const board = createIncidentBoard();
  expect(board.covers("k")).toBe(false);
  board.change("k", { state: "connected", status: null, error: null });
  expect(board.covers("k")).toBe(false);
  // Reconnecting: no incident yet, but the link is down.
  board.change("k", { state: "reconnecting", status: null, error: null });
  expect(board.covers("k")).toBe(true);
  board.change("k", down(err("session", { kind: "transient" })));
  expect(board.covers("k")).toBe(true);
  expect(board.covers("other")).toBe(false);
  board.change("k", { state: "connected", status: null, error: null });
  expect(board.covers("k")).toBe(false);
});

test("a comeback that walks the connect stages again is still a reconnect", () => {
  // Down, then Retry (or a fresh connect) reports `connecting` statuses on the
  // way back up: the state just before `connected` is `connecting`, but the
  // workspace was down since it was last connected, so this is a comeback.
  const board = createIncidentBoard();
  const up = { state: "connected", status: null, error: null };
  board.change("k", { state: "connecting", status: "connecting", error: null });
  board.change("k", up);
  board.change("k", down(err("session", { kind: "transient" })));
  board.change("k", { state: "connecting", status: "connecting", error: null });
  board.change("k", { state: "connecting", status: "handshaking", error: null });
  expect(board.change("k", up)).toEqual({ card: "close", reconnected: true });
  // …and only once: staying up is not another comeback.
  expect(board.change("k", up).reconnected).toBe(false);
});

test("reconnecting that falls back to the connect stages is a reconnect too", () => {
  const board = createIncidentBoard();
  const up = { state: "connected", status: null, error: null };
  board.change("k", up);
  board.change("k", { state: "reconnecting", status: null, error: null });
  board.change("k", { state: "connecting", status: "connecting", error: null });
  expect(board.change("k", up).reconnected).toBe(true);
});
