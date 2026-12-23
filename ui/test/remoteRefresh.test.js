// Pins the window's side of `remote://refresh {conn}` (ui/src/remoteStatus.js;
// docs/plans/remote-server.md, Phase 6).
//
// conch-server holds the events it pushes (fs://, git://, lsp://) for a client
// that is away, up to a budget; past it the oldest go, and the resync after
// the reconnect says how many were lost. The app turns that into one
// `remote://refresh {conn}`, and the window re-reads what those events would
// have told it: the open tree if it is on that host, and every git status
// watch on that host. Nothing else is touched, and a refresh never changes
// where the workspace stands.
import { test, expect } from "bun:test";
import { createRemoteStatus, bindRemoteEvents, refreshWorkspace } from "../src/remoteStatus.js";

const BOX = { host: "build-box", user: "dev", port: 22 };
const BOX_KEY = "dev@build-box:22";
const OTHER = { host: "other-box" };

function fakeListen() {
  const handlers = new Map();
  const listen = (name, fn) => (handlers.set(name, fn), Promise.resolve(() => {}));
  return { handlers, listen };
}

// --- the store -----------------------------------------------------------------

test("a refresh is announced with the workspace's key and leaves its state alone", async () => {
  const { handlers, listen } = fakeListen();
  const s = createRemoteStatus();
  const heard = [];
  s.onRefresh((key) => heard.push(key));
  await bindRemoteEvents(listen, s);
  handlers.get("remote://state")({ payload: { conn: BOX, state: "connected" } });
  handlers.get("remote://refresh")({ payload: { conn: BOX } });
  expect(heard).toEqual([BOX_KEY]);
  expect(s.get(BOX).state).toBe("connected");
});

test("a refresh subscriber can leave", () => {
  const s = createRemoteStatus();
  const heard = [];
  const off = s.onRefresh((key) => heard.push(key));
  s.refresh({ conn: BOX });
  off();
  s.refresh({ conn: BOX });
  expect(heard).toEqual([BOX_KEY]);
});

test("a malformed or local refresh is ignored", () => {
  const s = createRemoteStatus();
  const heard = [];
  s.onRefresh((key) => heard.push(key));
  s.refresh(undefined);
  s.refresh({});
  s.refresh({ conn: null });
  expect(heard).toEqual([]);
  expect(s.get(BOX)).toBeNull();
});

// --- what the window re-reads -----------------------------------------------------

function deps({ active, watches }) {
  const calls = [];
  let relisted = 0;
  return {
    calls,
    relisted: () => relisted,
    deps: {
      activeConn: () => active,
      refreshTree: () => {
        relisted += 1;
        return Promise.resolve();
      },
      gitWatches: () => watches,
      invoke: (cmd, args) => (calls.push([cmd, args]), Promise.resolve(null)),
    },
  };
}

test("the open tree on that host is relisted and every git watch on it is poked", async () => {
  const d = deps({
    active: BOX,
    watches: [
      { root: "/home/dev/app", conn: BOX },
      { root: "/home/dev/lib", conn: { ...BOX } },
      { root: "/srv/other", conn: OTHER },
      { root: "/Users/me/local", conn: null },
    ],
  });
  await refreshWorkspace(BOX_KEY, d.deps);
  expect(d.relisted()).toBe(1);
  expect(d.calls).toEqual([
    ["git_status_poke", { root: "/home/dev/app", conn: BOX }],
    ["git_status_poke", { root: "/home/dev/lib", conn: BOX }],
  ]);
});

test("a tree open on another host, or a local one, is left alone", async () => {
  for (const active of [OTHER, null]) {
    const d = deps({ active, watches: [{ root: "/home/dev/app", conn: BOX }] });
    await refreshWorkspace(BOX_KEY, d.deps);
    expect(d.relisted()).toBe(0);
    expect(d.calls).toEqual([["git_status_poke", { root: "/home/dev/app", conn: BOX }]]);
  }
});

test("a poke that fails doesn't stop the others or throw", async () => {
  const calls = [];
  const invoke = (cmd, args) => {
    calls.push(args.root);
    return args.root === "/a" ? Promise.reject(new Error("reconnecting")) : Promise.resolve(null);
  };
  await refreshWorkspace(BOX_KEY, {
    activeConn: () => null,
    refreshTree: () => Promise.resolve(),
    gitWatches: () => [
      { root: "/a", conn: BOX },
      { root: "/b", conn: BOX },
    ],
    invoke,
  });
  expect(calls).toEqual(["/a", "/b"]);
});
