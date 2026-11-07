// Pins hostReady's caching rule (ui/src/shellPersist.js, issue #8): only a
// definite answer from the host is kept for the run. A probe that could not
// reach the host — rejected, or timed out — settles "unavailable, retry
// later" and the next caller asks again; a settled "no tmux" is forgotten
// when a connection to the host comes up.
import { test, expect, beforeAll } from "bun:test";
import { installDelegatingTauri } from "./support/tauriShim.js";

const w = installDelegatingTauri();
w.addEventListener ??= () => {};
// theme.js (via tmuxStyle.js) reads the root's computed style and makes a 2d
// context when it first loads. Whatever document an earlier suite left up may
// not be able to, so a capable one stands in for the import only and the
// previous globals go back after (see beforeAll).
const loadDoc = {
  documentElement: { style: {}, dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains: () => false } },
  createElement: () => ({
    getContext: () => ({
      fillStyle: "#000",
      fillRect() {},
      createLinearGradient: () => "grad",
      measureText: () => ({ width: 10 }),
      getImageData: () => ({ data: [0, 0, 0, 255] }),
    }),
  }),
  addEventListener() {},
};

// The backend, scripted per test.
const calls = [];
const listeners = {};
let probe = async () => ({ available: true, socket: "hut", install_hint: "" });
const backend = {
  tmux_style: () => null,
  tmux_probe: () => ({ available: false, install_hint: "", socket: "hut" }),
  install_id: () => "test1234",
  tmux_probe_remote: () => probe(),
  tmux_list_remote: () => "",
  tmux_kill_remote: () => null,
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
  const prev = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  globalThis.document = loadDoc;
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  try {
    // These pin the tmux side; holders (the default since #50) are pinned
    // per test below, as a config.toml's explicit "tmux" is here.
    const { setSettings } = await import("../src/settings.js");
    setSettings({ "terminal.backend": "tmux" });
    sp = await import("../src/shellPersist.js");
  } finally {
    globalThis.document = prev.document;
    globalThis.getComputedStyle = prev.getComputedStyle;
  }
  await sp.shellsReady();
});

const PANE = "sh_abc123";
let n = 0;
// A fresh host per test: the caches are module state.
const host = () => ({ host: `box${++n}`, user: "me", port: 22 });
const probes = () => calls.filter((c) => c === "tmux_probe_remote").length;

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

  probe = async () => ({ available: true, socket: "hut", install_hint: "" });
  const second = await sp.hostReady(conn);
  expect(second).toEqual({ available: true });
  expect(probes() - before).toBe(2);
  expect(sp.sessionFor(PANE, { conn })).toBe(`hut_test1234_${PANE}`);
});

test("a definite 'no tmux' is kept for the run", async () => {
  const conn = host();
  const before = probes();
  probe = async () => ({ available: false, socket: "hut", install_hint: "sudo apt install tmux" });
  expect(await sp.hostReady(conn)).toEqual({ available: false });
  expect(await sp.hostReady(conn)).toEqual({ available: false });
  expect(probes() - before).toBe(1);
});

test("a settled 'no tmux' is asked again once a connection to the host comes up", async () => {
  const conn = host();
  probe = async () => ({ available: false, socket: "hut", install_hint: "" });
  await sp.hostReady(conn);
  const before = probes();
  const key = `${conn.user}@${conn.host}:${conn.port}`;
  for (const cb of listeners["ssh://state"] ?? []) cb({ payload: { key, up: true } });
  probe = async () => ({ available: true, socket: "hut", install_hint: "" });
  expect(await sp.hostReady(conn)).toEqual({ available: true });
  expect(probes() - before).toBe(1);
  // A settled "yes" is not re-reconciled on the next one.
  for (const cb of listeners["ssh://state"] ?? []) cb({ payload: { key, up: true } });
  expect(await sp.hostReady(conn)).toEqual({ available: true });
  expect(probes() - before).toBe(1);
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
    probe = async () => ({ available: true, socket: "hut", install_hint: "" });
    expect(await sp.hostReady(conn)).toEqual({ available: true });
  } finally {
    Object.assign(sp.hostTimeouts, saved);
  }
});

test("a listing that fails after the probe got through is retried, but isn't 'unreachable'", async () => {
  const conn = host();
  probe = async () => ({ available: true, socket: "hut", install_hint: "" });
  const list = backend.tmux_list_remote;
  backend.tmux_list_remote = () => {
    throw new Error("timed out after 15s");
  };
  try {
    const first = await sp.hostReady(conn);
    expect(first.retry).toBe(true);
    expect(first.unreachable).toBe(false);
  } finally {
    backend.tmux_list_remote = list;
  }
  expect(await sp.hostReady(conn)).toEqual({ available: true });
});

// terminal.backend = "holder" (src-tauri/src/holders.rs): this machine's
// panes persist in shell holders, whether or not tmux is installed. Under
// an explicit tmux the probe still decides.
test("under the holder backend local panes persist without tmux; under tmux the probe decides", async () => {
  const { setSettings } = await import("../src/settings.js");
  backend.tmux_kill = () => null;
  backend.tmux_list = () => `@h7\thut_${PANE}\tproj\t0\t\t/w\n`;
  try {
    // The local probe above found no tmux.
    expect(sp.tmuxInfo().available).toBe(false);
    expect(sp.sessionFor(PANE)).toBe(null);
    setSettings({ "terminal.backend": "holder" });
    expect(sp.sessionFor(PANE)).toBe(`hut_${PANE}`);
    // Stopping and counting this machine's panes reach the backend too.
    const before = calls.filter((c) => c === "tmux_kill").length;
    await sp.resetSession(PANE);
    expect(calls.filter((c) => c === "tmux_kill").length - before).toBe(1);
    expect(await sp.shellCounts()).not.toBe(null);
  } finally {
    setSettings({ "terminal.backend": "tmux" });
    delete backend.tmux_kill;
    delete backend.tmux_list;
  }
  expect(sp.sessionFor(PANE)).toBe(null);
});

// terminal.backend = "holder" on an SSH host (src-tauri/src/remote/holders.rs):
// a host's panes persist when hut-server is (or can be) installed there,
// tmux or not, and its listing is the holders' plus any tmux windows.
test("under the holder backend a host persists on hut-server, not tmux", async () => {
  const { setSettings } = await import("../src/settings.js");
  const holderProbes = () => calls.filter((c) => c === "holders_probe_remote").length;
  let holders = async () => ({ available: true, path: "/h/.hut_server/hut-server-stable-1" });
  backend.holders_probe_remote = () => holders();
  probe = async () => ({ available: false, socket: "hut", install_hint: "sudo apt install tmux" });
  try {
    setSettings({ "terminal.backend": "holder" });
    const conn = host();
    const tmuxBefore = probes();
    expect(await sp.hostReady(conn)).toEqual({ available: true });
    expect(probes() - tmuxBefore).toBe(0);
    expect(sp.sessionFor(PANE, { conn })).toBe(`hut_test1234_${PANE}`);

    // An install that can't be done for now is retried, not cached.
    const down = host();
    holders = async () => {
      throw new Error("hut-server could not be installed (Connect): no route to host");
    };
    expect((await sp.hostReady(down)).retry).toBe(true);
    // One that can't be done here at all is a host of plain shells.
    holders = async () => ({ available: false, reason: "hut-server could not be installed (Probe): unsupported" });
    expect(await sp.hostReady(down)).toEqual({ available: false });
    expect(sp.sessionFor(PANE, { conn: down })).toBe(null);

    // Changing the backend asks a host that said no again.
    const before = holderProbes();
    setSettings({ "terminal.backend": "tmux" });
    probe = async () => ({ available: true, socket: "hut", install_hint: "" });
    expect(await sp.hostReady(down)).toEqual({ available: true });
    expect(holderProbes() - before).toBe(0);
  } finally {
    setSettings({ "terminal.backend": "tmux" });
    delete backend.holders_probe_remote;
    probe = async () => ({ available: true, socket: "hut", install_hint: "" });
  }
});

// #50: under holders, a host's panes still in a tmux window (made before
// holders were the default) are attached through tmux until they end;
// paneRoute.js reads it from here before the spawn.
test("under the holder backend a host's tmux-only panes are legacy until listed otherwise", async () => {
  const { setSettings } = await import("../src/settings.js");
  backend.holders_probe_remote = async () => ({ available: true, path: "/h/hut-server" });
  const list = backend.tmux_list_remote;
  const old = `hut_test1234_${PANE}`;
  const held = "hut_test1234_sh_held01";
  backend.tmux_list_remote = () => `@h9\t${held}\tproj\t0\tzsh\t/w\n@3\t${old}\tproj\t0\tvim\t/w\n`;
  try {
    setSettings({ "terminal.backend": "holder" });
    expect(sp.holdersOn()).toBe(true);
    const conn = host();
    expect(await sp.hostReady(conn)).toEqual({ available: true });
    expect(sp.inLegacyTmux(old, conn)).toBe(true);
    expect(sp.inLegacyTmux(held, conn)).toBe(false);
    // Another host's (and this machine's) list is its own.
    expect(sp.inLegacyTmux(old, host())).toBe(false);
    expect(sp.inLegacyTmux(old)).toBe(false);
    // Its client ended: its next shell is a holder.
    sp.forgetLegacyTmux(old, conn);
    expect(sp.inLegacyTmux(old, conn)).toBe(false);
    // A later listing (the command poll) replaces the host's whole.
    const { parseWindows } = await import("../src/shellReconcile.js");
    sp.noteWindows(conn, parseWindows(`@4\t${held}\tproj\t0\tzsh\t/w\n`));
    expect(sp.inLegacyTmux(held, conn)).toBe(true);
  } finally {
    setSettings({ "terminal.backend": "tmux" });
    delete backend.holders_probe_remote;
    backend.tmux_list_remote = list;
  }
  expect(sp.holdersOn()).toBe(false);
});
