// The before-quit handshake's sequencing (ui/src/quitFlush.js): the editors
// flush and the terminals snapshot before the window answers quit_ready;
// local edits on no disk prompt (Save / Don't Save / Cancel) with the
// timeout held; a hung step can't keep the window from answering; and a
// phone backgrounding the app flushes without asking anyone.
import { test, expect } from "bun:test";
import { createQuitFlush, initQuitFlush, unsavedPrompt } from "../src/quitFlush.js";

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

function harness({ unsaved = [], answers = [], saveLeaves = () => [] } = {}) {
  const log = [];
  let pending = [...unsaved];
  const fx = {
    flushEditors: async () => log.push("flush"),
    snapshot: async () => log.push("snapshot"),
    unsaved: () => pending,
    ask: async (tabs) => {
      log.push(`ask:${tabs.map((t) => t.path).join(",")}`);
      return answers.shift() ?? null;
    },
    save: async (tabs) => {
      log.push(`save:${tabs.map((t) => t.path).join(",")}`);
      pending = saveLeaves(tabs);
      return pending;
    },
    invoke: async (cmd, args) => log.push(`${cmd}:${args?.id}`),
  };
  return { q: createQuitFlush(fx), log, fx };
}

test("flushes editors, then snapshots, then answers ready", async () => {
  const { q, log } = harness();
  expect(await q.beforeQuit(7)).toBe("ready");
  expect(log).toEqual(["flush", "snapshot", "quit_ready:7"]);
});

test("the snapshot waits for the editors' writes to land", async () => {
  const { q, log, fx } = harness();
  const write = deferred();
  fx.flushEditors = async () => {
    await write.promise;
    log.push("flush");
  };
  const done = q.beforeQuit(1);
  await Promise.resolve();
  expect(log).toEqual([]);
  write.resolve();
  await done;
  expect(log).toEqual(["flush", "snapshot", "quit_ready:1"]);
});

test("unsaved local tabs hold the timeout and ask; Save writes them, then ready", async () => {
  const tab = { path: "/w/a.txt", title: "a.txt", dirty: true };
  const { q, log } = harness({ unsaved: [tab], answers: ["save"] });
  expect(await q.beforeQuit(3)).toBe("ready");
  expect(log).toEqual(["flush", "snapshot", "quit_hold:3", "ask:/w/a.txt", "save:/w/a.txt", "quit_ready:3"]);
});

test("Don't Save quits without writing", async () => {
  const tab = { path: "/w/a.txt", conflict: true };
  const { q, log } = harness({ unsaved: [tab], answers: ["discard"] });
  expect(await q.beforeQuit(4)).toBe("ready");
  expect(log).not.toContain("save:/w/a.txt");
  expect(log.at(-1)).toBe("quit_ready:4");
});

test("Cancel answers quit_cancel and never ready", async () => {
  const { q, log } = harness({ unsaved: [{ path: "/w/a.txt", dirty: true }], answers: [null] });
  expect(await q.beforeQuit(5)).toBe("cancelled");
  expect(log.at(-1)).toBe("quit_cancel:5");
  expect(log.some((l) => l.startsWith("quit_ready"))).toBe(false);
});

test("a save that fails again asks again", async () => {
  const tab = { path: "/w/a.txt", dirty: true };
  let tries = 0;
  const { q, log } = harness({
    unsaved: [tab],
    answers: ["save", "save"],
    saveLeaves: (tabs) => (++tries === 1 ? tabs : []),
  });
  expect(await q.beforeQuit(6)).toBe("ready");
  expect(log.filter((l) => l.startsWith("ask:")).length).toBe(2);
});

test("a failing flush or snapshot still answers ready", async () => {
  const { q, log, fx } = harness();
  fx.flushEditors = async () => {
    throw new Error("disk full");
  };
  fx.snapshot = () => {
    throw new Error("buffer gone");
  };
  const err = console.error;
  console.error = () => {};
  try {
    expect(await q.beforeQuit(8)).toBe("ready");
  } finally {
    console.error = err;
  }
  expect(log).toEqual(["quit_ready:8"]);
});

test("the same round asked twice is answered once", async () => {
  const { q, log } = harness();
  await Promise.all([q.beforeQuit(9), q.beforeQuit(9)]);
  expect(log.filter((l) => l === "quit_ready:9").length).toBe(1);
});

test("the prompt names the files and warns about conflicts", () => {
  const one = unsavedPrompt([{ title: "a.txt", conflict: true }]);
  expect(one.title).toBe("Save changes before quitting?");
  expect(one.body).toContain("a.txt has edits");
  expect(one.body).toContain("overwrites the version changed on disk");
  const many = unsavedPrompt([1, 2, 3, 4, 5, 6].map((n) => ({ title: `f${n}` })));
  expect(many.title).toBe("Save changes to 6 files before quitting?");
  expect(many.body).toContain("and 2 more");
  expect(many.body).not.toContain("overwrites");
});

// --- wiring -----------------------------------------------------------------

function target() {
  const handlers = {};
  return {
    visibilityState: "visible",
    addEventListener: (ev, fn) => ((handlers[ev] ??= []).push(fn)),
    fire: (ev) => (handlers[ev] ?? []).forEach((fn) => fn()),
  };
}

test("desktop app: joins the quit round and answers app://before-quit", async () => {
  const calls = [];
  const listeners = {};
  initQuitFlush({
    inApp: true,
    isMobile: false,
    invoke: async (cmd, args) => calls.push([cmd, args]),
    listen: (ev, cb) => (listeners[ev] = cb),
    choiceDialog: async () => null,
    flushEditors: async () => calls.push(["flush"]),
    snapshot: async () => calls.push(["snapshot"]),
    unsaved: () => [],
    save: async () => [],
  });
  expect(calls[0]).toEqual(["quit_join", undefined]);
  await listeners["app://before-quit"]({ payload: { id: 2 } });
  await new Promise((r) => setTimeout(r, 0));
  expect(calls.map((c) => c[0])).toEqual(["quit_join", "flush", "snapshot", "quit_ready"]);
});

test("phone: going to the background flushes and snapshots, no handshake", async () => {
  const calls = [];
  const doc = target();
  const win = target();
  const heard = {};
  initQuitFlush({
    inApp: true,
    isMobile: true,
    doc,
    win,
    invoke: async (cmd) => calls.push(cmd),
    listen: async (name, fn) => void (heard[name] = fn),
    choiceDialog: async () => null,
    flushEditors: async () => calls.push("flush"),
    snapshot: async () => calls.push("snapshot"),
    unsaved: () => [{ path: "/w/a", dirty: true }],
    save: async () => [],
  });
  doc.fire("visibilitychange"); // still visible: nothing
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toEqual([]);
  doc.visibilityState = "hidden";
  doc.fire("visibilitychange");
  win.fire("pagehide"); // overlaps the first: one flush
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toEqual(["flush", "snapshot"]);
  // The iPad app on a Mac leaves the front without being hidden.
  expect(Object.keys(heard)).toEqual(["app://suspended"]);
  heard["app://suspended"]();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toEqual(["flush", "snapshot", "flush", "snapshot"]);
});

test("a served browser page takes no part", () => {
  const calls = [];
  initQuitFlush({
    inApp: false,
    isMobile: false,
    invoke: async (cmd) => calls.push(cmd),
    listen: () => calls.push("listen"),
  });
  expect(calls).toEqual([]);
});
