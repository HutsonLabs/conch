// Pins hostReady's caching rule (ui/src/shellPersist.js, issue #8): only a
// definite answer from the host is kept for the run. A probe that could not
// reach the host — rejected, or timed out — settles "unavailable, retry
// later" and the next caller asks again; a settled "no" is forgotten when a
// connection to the host comes up. A host persists on conch-server's shell
// holders (holders_probe_remote), and this machine always does (#52).
import { test, expect, beforeAll } from "bun:test";
import { installDelegatingTauri } from "./support/tauriShim.js";

const w = installDelegatingTauri();
w.addEventListener ??= () => {};

// The backend, scripted per test.
const calls = [];
const listeners = {};
let probe = async () => ({ available: true, path: "/h/.hutsonlabs/term.hut/server/hut-server-stable-1" });
const backend = {
  install_id: () => "test1234",
  holders_probe_remote: () => probe(),
  pane_list: () => "",
  pane_list_remote: () => "",
  pane_kill_remote: () => null,
  shell_snapshot_prune: () => 0,
  gui_windows: () => ["main"],
  pty_live_ids: () => [],
};

let sp;
beforeAll(async () => {
  w.__TAURI__ = {
    core: {
      invoke: async (cmd, args) => {
        calls.push(cmd);
        const h = backend[cmd];
        if (!h) throw new Error(`unscripted command ${cmd}`);
        return h(args);
      },
    },
    event: {
      listen: async (event, cb) => {
        (listeners[event] ??= []).push(cb);
        return () => {};
      },
    },
  };
  sp = await import("../src/shellPersist.js");
  await sp.shellsReady();
});

const PANE = "sh_abc123";
let n = 0;
// A fresh host per test: the caches are module state.
const host = () => ({ host: `box${++n}`, user: "me", port: 22 });
const probes = () => calls.filter((c) => c === "holders_probe_remote").length;
const yes = async () => ({ available: true, path: "/h/conch-server" });

test("a probe that can't reach the host is not cached: the next call re-probes and attaches", async () => {
  const conn = host();
  const before = probes();
  probe = async () => {
    throw new Error("ssh connect to box failed: no response after 10s");
  };
  const first = await sp.hostReady(conn);
  expect(first.available).toBe(false);
  expect(first.retry).toBe(true);
  expect(first.unreachable).toBe(true);
  expect(sp.sessionFor(PANE, { conn })).toBe(null);

  probe = yes;
  const second = await sp.hostReady(conn);
  expect(second).toEqual({ available: true });
  expect(probes() - before).toBe(2);
  expect(sp.sessionFor(PANE, { conn })).toBe(`hut_test1234_${PANE}`);
});

test("a definite 'no' (conch-server can't be installed there) is kept for the run", async () => {
  const conn = host();
  const before = probes();
  probe = async () => ({ available: false, reason: "conch-server could not be installed (Probe): unsupported" });
  expect(await sp.hostReady(conn)).toEqual({ available: false });
  expect(await sp.hostReady(conn)).toEqual({ available: false });
  expect(probes() - before).toBe(1);
  expect(sp.sessionFor(PANE, { conn })).toBe(null);
});

test("a settled 'no' is asked again once a connection to the host comes up", async () => {
  const conn = host();
  probe = async () => ({ available: false });
  await sp.hostReady(conn);
  const before = probes();
  const key = `${conn.user}@${conn.host}:${conn.port}`;
  for (const cb of listeners["ssh://state"] ?? []) cb({ payload: { key, up: true } });
  probe = yes;
  expect(await sp.hostReady(conn)).toEqual({ available: true });
  expect(probes() - before).toBe(1);
  // A settled "yes" is not re-reconciled on the next one.
  for (const cb of listeners["ssh://state"] ?? []) cb({ payload: { key, up: true } });
  expect(await sp.hostReady(conn)).toEqual({ available: true });
  expect(probes() - before).toBe(1);
});

test("an install that can't be done for now is retried, not cached", async () => {
  const conn = host();
  probe = async () => {
    throw new Error("conch-server could not be installed (Connect): no route to host");
  };
  expect((await sp.hostReady(conn)).retry).toBe(true);
  probe = yes;
  expect(await sp.hostReady(conn)).toEqual({ available: true });
});

test("a backend call that never answers settles 'retry later' at the timeout, uncached", async () => {
  const conn = host();
  const saved = { ...sp.hostTimeouts };
  sp.hostTimeouts.probeMs = 50;
  try {
    probe = () => new Promise(() => {});
    const first = await sp.hostReady(conn);
    expect(first.retry).toBe(true);
    expect(sp.sessionFor(PANE, { conn })).toBe(null);
    probe = yes;
    expect(await sp.hostReady(conn)).toEqual({ available: true });
  } finally {
    Object.assign(sp.hostTimeouts, saved);
  }
});

test("a listing that fails after the probe got through is retried, but isn't 'unreachable'", async () => {
  const conn = host();
  probe = yes;
  const list = backend.pane_list_remote;
  backend.pane_list_remote = () => {
    throw new Error("timed out after 15s");
  };
  try {
    const first = await sp.hostReady(conn);
    expect(first.retry).toBe(true);
    expect(first.unreachable).toBe(false);
  } finally {
    backend.pane_list_remote = list;
  }
  expect(await sp.hostReady(conn)).toEqual({ available: true });
});

test("this machine's panes always persist, in shell holders, and are stopped and counted there", async () => {
  backend.pane_kill = () => null;
  backend.pane_list = () => `@h7\thut_${PANE}\tproj\t0\t\t/w\n`;
  try {
    expect(sp.sessionFor(PANE)).toBe(`hut_${PANE}`);
    const before = calls.filter((c) => c === "pane_kill").length;
    await sp.resetSession(PANE);
    expect(calls.filter((c) => c === "pane_kill").length - before).toBe(1);
    expect(await sp.shellCounts()).toEqual(new Map([["proj", 1]]));
  } finally {
    delete backend.pane_kill;
    backend.pane_list = () => "";
  }
});

test("a host's orphans are stopped with pane_kill_remote, its live panes kept", async () => {
  const conn = host();
  probe = yes;
  const list = backend.pane_list_remote;
  const kills = [];
  backend.pane_kill_remote = ({ sessions }) => {
    kills.push(...sessions);
    return null;
  };
  // A holder and a legacy tmux window, neither wanted by any workspace.
  backend.pane_list_remote = () => `@h9\thut_test1234_sh_gone01\tproj\t0\tzsh\t/w\n@3\thut_test1234_sh_gone02\tproj\t0\tvim\t/w\n`;
  try {
    expect(await sp.hostReady(conn)).toEqual({ available: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(kills.sort()).toEqual(["hut_test1234_sh_gone01", "hut_test1234_sh_gone02"]);
    expect(calls).not.toContain("tmux_probe_remote");
  } finally {
    backend.pane_list_remote = list;
    backend.pane_kill_remote = () => null;
  }
});

test("snapshotsSettled waits for the snapshot writes in flight (a quit waits them out)", async () => {
  let land;
  backend.shell_snapshot_save = () => new Promise((r) => (land = r));
  let settled = false;
  sp.saveSnapshot(PANE, ["line one", "line two"], { cwd: "/w", title: "zsh" });
  const done = sp.snapshotsSettled().then(() => (settled = true));
  await new Promise((r) => setTimeout(r, 0));
  expect(settled).toBe(false);
  land();
  await done;
  expect(settled).toBe(true);
  // Nothing in flight: settles at once.
  await sp.snapshotsSettled();
  delete backend.shell_snapshot_save;
});
