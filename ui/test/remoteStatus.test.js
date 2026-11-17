// Pins ui/src/remoteStatus.js: the per-workspace liveness store the backend's
// remote:// events fold into, and the workspace chip read off it
// (docs/plans/remote-server.md T8.2 → G8.2).
//
// The chip is the one place a user sees that a workspace is on its way up,
// queued behind a reconnect, or down — and when it is down, which stage
// failed and why. Everything here is about that readout never lying: no
// stale error after recovery, no state for a local folder, one key per
// connection whichever way the event spells it.
import { test, expect } from "bun:test";
import {
  STATES,
  remoteKey,
  createRemoteStatus,
  bindRemoteEvents,
  hydrate,
  chipModel,
  savesDeferred,
  reconnectSession,
  retryIfDown,
  timeoutNotice,
  WEDGED_TIMEOUTS,
  RETRY_AGAIN_MS,
} from "../src/remoteStatus.js";

const BOX = { host: "build-box", user: "dev", port: 22 };
const BOX_KEY = "dev@build-box:22";
const OTHER = { host: "other-box", user: "me", port: 2222 };

const spawnFailed = {
  stage: "spawn",
  kind: "fixable",
  retryable: false,
  tried: ["exec ~/.hutsonlabs/term.hut/server/hut-server-stable-1.2.3: permission denied", "alt dir: noexec"],
  remedy: "set_server_directory",
  detail: "$HOME is mounted noexec",
  status: "starting_proxy",
};

// --- keys --------------------------------------------------------------------

test("the store key matches the backend's pool key for every connection spelling", () => {
  expect(remoteKey(BOX)).toBe(BOX_KEY);
  // Defaults spelled out, never omitted: `@host:0` is what SshConn::key() emits.
  expect(remoteKey({ host: "h" })).toBe("@h:0");
  // Events may carry the key itself; it passes through untouched.
  expect(remoteKey(BOX_KEY)).toBe(BOX_KEY);
  expect(remoteKey(null)).toBeNull();
});

test("the four states are the backend's, in its spelling", () => {
  expect(STATES).toEqual(["connecting", "connected", "reconnecting", "disconnected"]);
});

// --- the store ---------------------------------------------------------------

test("a local workspace, or one never heard about, has no entry", () => {
  const s = createRemoteStatus();
  expect(s.get(null)).toBeNull();
  expect(s.get(BOX)).toBeNull();
});

test("state events land under the connection's key, however the conn is spelled", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "connecting", status: "downloading_server" });
  expect(s.get(BOX)).toMatchObject({ state: "connecting", status: "downloading_server", error: null });
  expect(s.get(BOX_KEY)).toMatchObject({ state: "connecting" });
  s.state({ conn: BOX_KEY, state: "connected" });
  expect(s.get(BOX).state).toBe("connected");
});

test("an incident records its error without inventing a state change", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "reconnecting" });
  s.incident({ conn: BOX, error: spawnFailed });
  expect(s.get(BOX)).toMatchObject({ state: "reconnecting", error: spawnFailed });
});

test("a state event may carry the error that caused it", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  expect(s.get(BOX)).toMatchObject({ state: "disconnected", error: spawnFailed });
});

test("reaching connected clears the old error, so the chip never shows a healed failure", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  s.state({ conn: BOX, state: "connected" });
  expect(s.get(BOX).error).toBeNull();
  // And the next outage without a fresh error doesn't resurrect it.
  s.state({ conn: BOX, state: "reconnecting" });
  expect(s.get(BOX).error).toBeNull();
});

test("a request that fails while connected never resurfaces as the cause of a later outage", () => {
  // A per-command failure on a healthy link is its own, finished story: the
  // next reconnect or disconnect that brings no error of its own must not be
  // blamed on it.
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "connected" });
  s.incident({ conn: BOX, error: { stage: "command", kind: "fixable", retryable: false, tried: [], detail: "EACCES" } });
  s.state({ conn: BOX, state: "disconnected" });
  expect(s.get(BOX).error).toBeNull();
  expect(chipModel(s.get(BOX), "build-box").tooltip).not.toContain("request");
});

test("a command failure from the connected past doesn't outrank the outage's own milder error", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "connected" });
  s.incident({ conn: BOX, error: { stage: "command", kind: "fixable", retryable: false, tried: [], detail: "EACCES" } });
  s.state({ conn: BOX, state: "reconnecting" });
  const lost = { stage: "session", kind: "transient", retryable: true, tried: [], detail: "broken pipe" };
  s.incident({ conn: BOX, error: lost });
  expect(s.get(BOX).error).toEqual(lost);
});

test("the connect status is dropped once connected; a stage is only news while connecting", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "connecting", status: "starting_proxy" });
  s.state({ conn: BOX, state: "connected" });
  expect(s.get(BOX).status ?? null).toBeNull();
});

test("two hosts never share an entry", () => {
  const s = createRemoteStatus();
  s.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  s.state({ conn: OTHER, state: "connected" });
  expect(s.get(BOX).state).toBe("disconnected");
  expect(s.get(OTHER)).toMatchObject({ state: "connected", error: null });
});

test("subscribers hear every change with the key and the new entry, and can leave", () => {
  const s = createRemoteStatus();
  const heard = [];
  const off = s.subscribe((key, entry) => heard.push([key, entry.state]));
  s.state({ conn: BOX, state: "connecting" });
  s.incident({ conn: BOX, error: spawnFailed });
  s.state({ conn: BOX, state: "disconnected" });
  off();
  s.state({ conn: BOX, state: "connected" });
  expect(heard).toEqual([
    [BOX_KEY, "connecting"],
    [BOX_KEY, "connecting"],
    [BOX_KEY, "disconnected"],
  ]);
});

test("malformed events are ignored rather than creating a phantom workspace", () => {
  const s = createRemoteStatus();
  s.state({ state: "connected" }); // no conn
  s.state({ conn: BOX, state: "exploded" }); // not a state
  s.incident({ conn: BOX }); // no error
  expect(s.get(BOX)).toBeNull();
});

// --- the transport -----------------------------------------------------------

test("bindRemoteEvents subscribes to the five remote:// events and folds their payloads in", async () => {
  const handlers = new Map();
  const listen = (name, fn) => {
    handlers.set(name, fn);
    return Promise.resolve(() => {});
  };
  const s = createRemoteStatus();
  await bindRemoteEvents(listen, s);
  expect([...handlers.keys()].sort()).toEqual([
    "remote://incident",
    "remote://refresh",
    "remote://restarted",
    "remote://state",
    "remote://timeout",
  ]);
  handlers.get("remote://state")({ payload: { conn: BOX, state: "reconnecting" } });
  handlers.get("remote://incident")({ payload: { conn: BOX, error: spawnFailed } });
  expect(s.get(BOX)).toMatchObject({ state: "reconnecting", error: spawnFailed });
});

test("a restart is announced to subscribers but doesn't disturb the state", async () => {
  const handlers = new Map();
  const listen = (name, fn) => (handlers.set(name, fn), Promise.resolve(() => {}));
  const s = createRemoteStatus();
  const restarts = [];
  s.onRestarted((key, rehydrated) => restarts.push([key, rehydrated]));
  await bindRemoteEvents(listen, s);
  handlers.get("remote://state")({ payload: { conn: BOX, state: "connected" } });
  handlers.get("remote://restarted")({ payload: { conn: BOX, rehydrated: { docs: 3, watches: 1, ptys: 0 } } });
  expect(restarts).toEqual([[BOX_KEY, { docs: 3, watches: 1, ptys: 0 }]]);
  expect(s.get(BOX).state).toBe("connected");
});

test("hydrate asks remote_state for the workspace and adopts the answer", async () => {
  const calls = [];
  const invoke = (cmd, args) => {
    calls.push([cmd, args]);
    return Promise.resolve({ state: "disconnected", error: spawnFailed });
  };
  const s = createRemoteStatus();
  await hydrate(invoke, s, BOX);
  expect(calls).toEqual([["remote_state", { conn: BOX }]]);
  expect(s.get(BOX)).toMatchObject({ state: "disconnected", error: spawnFailed });
});

test("hydrate against a backend that can't answer leaves no entry and doesn't throw", async () => {
  const s = createRemoteStatus();
  await hydrate(() => Promise.reject("unknown command"), s, BOX);
  expect(s.get(BOX)).toBeNull();
});

test("hydrate never asks about a local workspace", async () => {
  let asked = 0;
  const s = createRemoteStatus();
  await hydrate(() => (asked++, Promise.resolve(null)), s, null);
  expect(asked).toBe(0);
});

test("a late hydrate answer never overwrites a fresher event", async () => {
  let answer;
  const invoke = () => new Promise((r) => (answer = r));
  const s = createRemoteStatus();
  const pending = hydrate(invoke, s, BOX);
  s.state({ conn: BOX, state: "connected" });
  answer({ state: "connecting", status: "connecting" });
  await pending;
  expect(s.get(BOX).state).toBe("connected");
});

// --- the chip ----------------------------------------------------------------

test("no entry, no chip", () => {
  expect(chipModel(null, "build-box")).toBeNull();
});

test("connecting names the Zed stage it is on", () => {
  const c = chipModel({ state: "connecting", status: "downloading_server", error: null }, "build-box");
  expect(c.label).toBe("Connecting…");
  expect(c.tone).toBe("busy");
  expect(c.tooltip).toContain("build-box");
  expect(c.tooltip).toContain("Downloading remote development server on host");
});

test("connected is quiet and green", () => {
  const c = chipModel({ state: "connected", status: null, error: null }, "build-box");
  expect(c.label).toBe("Connected");
  expect(c.tone).toBe("ok");
  expect(c.tooltip).toContain("build-box");
});

test("reconnecting is a warning, not an error: requests are queued, not failing", () => {
  const c = chipModel({ state: "reconnecting", status: null, error: null }, "build-box");
  expect(c.label).toBe("Reconnecting…");
  expect(c.tone).toBe("warn");
  expect(c.tooltip).toContain("build-box");
  expect(c.tooltip.toLowerCase()).not.toContain("failed");
});

test("disconnected says which stage failed and why", () => {
  const c = chipModel({ state: "disconnected", status: null, error: spawnFailed }, "build-box");
  expect(c.label).toBe("Disconnected");
  expect(c.tone).toBe("bad");
  expect(c.tooltip).toContain("Couldn't start term.hut's server on build-box");
  expect(c.tooltip).toContain("$HOME is mounted noexec");
});

test("with no detail, the reason is the last thing tried", () => {
  const err = { ...spawnFailed, detail: "" };
  const c = chipModel({ state: "disconnected", error: err }, "build-box");
  expect(c.tooltip).toContain("alt dir: noexec");
});

test("disconnected with no error recorded still says so, without inventing a stage", () => {
  const c = chipModel({ state: "disconnected", status: null, error: null }, "build-box");
  expect(c.label).toBe("Disconnected");
  expect(c.tooltip).toContain("build-box");
  expect(c.tooltip).not.toContain("undefined");
  expect(c.tooltip).not.toContain("null");
});

test("the tooltip never leaks a raw snake_case stage id", () => {
  for (const status of ["downloading_server", "starting_proxy", "uploading_server"]) {
    const c = chipModel({ state: "connecting", status, error: null }, "build-box");
    expect(c.tooltip).not.toContain(status);
  }
  const d = chipModel({ state: "disconnected", error: { ...spawnFailed, stage: "host_key" } }, "build-box");
  expect(d.tooltip).not.toContain("host_key");
});

// --- offline save policy -----------------------------------------------------

test("saves are deferred only once disconnected; while reconnecting they queue behind the flush", () => {
  expect(savesDeferred(null)).toBe(false); // local
  expect(savesDeferred({ state: "connecting" })).toBe(false);
  expect(savesDeferred({ state: "connected" })).toBe(false);
  expect(savesDeferred({ state: "reconnecting" })).toBe(false);
  expect(savesDeferred({ state: "disconnected" })).toBe(true);
});

// --- reconnecting by hand ------------------------------------------------------

function fakeInvoke(onRetry = () => {}) {
  const calls = [];
  const invoke = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === "remote_remedy") onRetry();
    return Promise.resolve(null);
  };
  return { calls, invoke };
}

test("Reconnect runs the session's Retry (a failed first connect never retries by itself) and says connected only once it is", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  const { calls, invoke } = fakeInvoke(() =>
    setTimeout(() => store.state({ conn: BOX, state: "connected" }), 5),
  );
  const out = await reconnectSession(BOX, { invoke, store, wait: 1000 });
  expect(calls).toEqual([
    ["ssh_disconnect", { conn: BOX }],
    ["remote_remedy", { conn: BOX, remedy: "retry" }],
  ]);
  expect(out).toEqual({ state: "connected", error: null, restarted: false, unchanged: false });
});

test("Reconnect on a connected workspace waits for the Retry's own reconnect instead of claiming it at once", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "connected" });
  let settledAt = null;
  const { invoke } = fakeInvoke(() => {
    setTimeout(() => store.state({ conn: BOX, state: "reconnecting" }), 5);
    setTimeout(() => {
      settledAt = Date.now();
      store.state({ conn: BOX, state: "connected" });
    }, 15);
  });
  const out = await reconnectSession(BOX, { invoke, store, wait: 1000 });
  expect(settledAt).not.toBeNull();
  expect(out).toEqual({ state: "connected", error: null, restarted: false, unchanged: false });
});

test("Reconnect that changed nothing says so, so the caller doesn't toast 'Reconnected'", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "connected" });
  const quiet = await reconnectSession(BOX, { invoke: () => Promise.resolve(null), store, wait: 20, now: () => 0 });
  expect(quiet).toMatchObject({ state: "connected", unchanged: true });
  const none = await reconnectSession(BOX, {
    invoke: (cmd) => Promise.resolve(cmd === "remote_remedy" ? { action: "none" } : null),
    store: createRemoteStatus(),
    wait: 1000,
  });
  expect(none.unchanged).toBe(true);
});

test("Reconnect forgets the host's tmux probe so its shells are probed afresh", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  const forgotten = [];
  const { invoke } = fakeInvoke(() => setTimeout(() => store.state({ conn: BOX, state: "connecting" }), 1));
  await reconnectSession(BOX, { invoke, store, wait: 20, forgetHost: (c) => forgotten.push(c) });
  expect(forgotten).toEqual([BOX]);
});

test("Reconnect restarts the server when its requests keep timing out: a Retry would resume the stuck daemon", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "connected" });
  for (let n = 1; n <= WEDGED_TIMEOUTS; n++) {
    store.timedOut({ conn: BOX, cmd: "fs_list", afterMs: 30000, consecutive: n, wedged: n >= WEDGED_TIMEOUTS });
  }
  expect(store.timeouts(BOX)).toBe(WEDGED_TIMEOUTS);
  const { calls, invoke } = fakeInvoke(() => {
    setTimeout(() => store.state({ conn: BOX, state: "reconnecting" }), 1);
    setTimeout(() => store.state({ conn: BOX, state: "connected" }), 5);
  });
  const out = await reconnectSession(BOX, { invoke, store, wait: 1000 });
  expect(calls[1]).toEqual(["remote_remedy", { conn: BOX, remedy: "restart_server" }]);
  expect(out).toMatchObject({ state: "connected", restarted: true });
  expect(store.timeouts(BOX)).toBe(0); // the new link starts a new run
});

test("a second Reconnect soon after the first restarts the server; a later one just retries", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "connected" });
  const remedies = [];
  const invoke = (cmd, args) => {
    if (cmd === "remote_remedy") remedies.push(args.remedy);
    return Promise.resolve(null);
  };
  let t = 1_000_000;
  const now = () => t;
  await reconnectSession(BOX, { invoke, store, wait: 5, now });
  t += 30_000;
  await reconnectSession(BOX, { invoke, store, wait: 5, now });
  t += RETRY_AGAIN_MS + 1;
  await reconnectSession(BOX, { invoke, store, wait: 5, now });
  expect(remedies).toEqual(["retry", "restart_server", "retry"]);
});

test("a timeout earns a note on its first, a Restart server offer once the server looks wedged, and nothing in between", () => {
  const p = (consecutive) => ({ conn: BOX, cmd: "git_status", afterMs: 30000, consecutive, wedged: consecutive >= WEDGED_TIMEOUTS });
  const first = timeoutNotice(p(1), "build-box");
  expect(first.wedged).toBe(false);
  expect(first.text).toContain("git_status");
  expect(first.text).toContain("30 s");
  expect(timeoutNotice(p(2), "build-box")).toBeNull();
  const wedged = timeoutNotice(p(WEDGED_TIMEOUTS), "build-box");
  expect(wedged.wedged).toBe(true);
  expect(wedged.text).toContain("build-box");
  expect(timeoutNotice(p(WEDGED_TIMEOUTS + 1), "build-box")).toBeNull();
  expect(timeoutNotice(null, "build-box")).toBeNull();
});

test("timeouts don't move the workspace's state, and a state change starts a new run", () => {
  const store = createRemoteStatus();
  const seen = [];
  store.onTimeout((key, p) => seen.push([key, p.consecutive]));
  store.state({ conn: BOX, state: "connected" });
  store.timedOut({ conn: BOX, cmd: "fs_list", afterMs: 30000, consecutive: 2 });
  expect(store.get(BOX).state).toBe("connected");
  expect(seen).toEqual([[BOX_KEY, 2]]);
  expect(store.timeouts(BOX)).toBe(2);
  store.state({ conn: BOX, state: "connected" });
  expect(store.timeouts(BOX)).toBe(2);
  store.state({ conn: BOX, state: "reconnecting" });
  expect(store.timeouts(BOX)).toBe(0);
});

test("Reconnect reports a Retry that fails again as down, with its error, not as reconnected", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  const again = { ...spawnFailed, stage: "auth", detail: "still no key" };
  const { invoke } = fakeInvoke(() => {
    setTimeout(() => store.state({ conn: BOX, state: "connecting" }), 1);
    setTimeout(() => store.state({ conn: BOX, state: "disconnected", error: again }), 5);
  });
  const out = await reconnectSession(BOX, { invoke, store, wait: 1000 });
  expect(out.state).toBe("disconnected");
  expect(out.error).toEqual(again);
});

test("Reconnect that is still under way when the wait ends says so", async () => {
  const store = createRemoteStatus();
  store.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  const { invoke } = fakeInvoke(() => store.state({ conn: BOX, state: "connecting" }));
  const out = await reconnectSession(BOX, { invoke, store, wait: 20 });
  expect(out.state).toBe("connecting");
});

test("the connection dialog's successful check retries a workspace that is down, and leaves a healthy one alone", async () => {
  const store = createRemoteStatus();
  const { calls, invoke } = fakeInvoke();
  await retryIfDown(BOX, { invoke, store });
  expect(calls).toEqual([], "no session: nothing to retry");
  store.state({ conn: BOX, state: "connected" });
  await retryIfDown(BOX, { invoke, store });
  expect(calls).toEqual([]);
  store.state({ conn: BOX, state: "disconnected", error: spawnFailed });
  await retryIfDown(BOX, { invoke, store });
  expect(calls).toEqual([["remote_remedy", { conn: BOX, remedy: "retry" }]]);
});
