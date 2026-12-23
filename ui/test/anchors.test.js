// anchors.js addRemoteProjects: the projects Add server found (add-server D,
// "They're already in Projects too") filed under their server in ONE save,
// none made active — unlike anchorRemote, which opens the one you picked.
//
// bun has no DOM and no Tauri: window.__TAURI__ is shimmed before the module
// loads (tauri.js reads it at import), and document answers no elements, so
// the menus anchors.js paints have nowhere to go.
import { test, expect, beforeAll, afterAll, beforeEach } from "bun:test";

let calls = [];
let mod;
let was = null; // another suite's shim, put back after
let wasDoc;

beforeAll(async () => {
  // Shared with the other suites in this process: add to what's there
  // (tauri.js reads __TAURI__.core.invoke at each call), restore after.
  globalThis.window ??= {};
  globalThis.window.__TAURI__ ??= { core: {}, event: { listen: async () => () => {} } };
  was = globalThis.window.__TAURI__.core.invoke ?? null;
  globalThis.window.__TAURI__.core.invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    return null;
  };
  globalThis.window.addEventListener ??= () => {};
  wasDoc = globalThis.document;
  globalThis.document = { getElementById: () => null, querySelector: () => null, addEventListener: () => {} };
  mod = await import("../src/anchors.js");
});

afterAll(() => {
  if (was) globalThis.window.__TAURI__.core.invoke = was;
  globalThis.document = wasDoc;
});

beforeEach(() => {
  calls = [];
});

const BOX = { host: "box.tail3c1e.ts.net", user: "dev" };
const applies = () => calls.filter(([cmd]) => cmd === "anchors_apply").map(([, a]) => a.ops);

test("several projects on a server, one save, none active, the server saved with them", async () => {
  const before = mod.activeAnchor()?.id ?? null;
  const ids = await mod.addRemoteProjects(BOX, ["/home/dev/code/conch-server", "/home/dev/code/vtparse"]);
  expect(ids).toHaveLength(2);
  const saves = applies();
  expect(saves).toHaveLength(1);
  const ops = saves[0];
  expect(ops.filter((o) => o.op === "upsert").map((o) => [o.anchor.path, o.anchor.connection])).toEqual([
    ["/home/dev/code/conch-server", BOX],
    ["/home/dev/code/vtparse", BOX],
  ]);
  expect(ops.filter((o) => o.op === "upsert").map((o) => o.anchor.id)).toEqual(ids);
  expect(ops.some((o) => o.op === "setActive" || o.op === "setLocation")).toBe(false);
  expect(ops.filter((o) => o.op === "upsertServer")).toEqual([{ op: "upsertServer", server: BOX }]);
  expect(mod.activeAnchor()?.id ?? null).toBe(before);
  expect(mod.allAnchors().filter((a) => a.connection?.host === BOX.host).map((a) => a.path)).toEqual([
    "/home/dev/code/conch-server", "/home/dev/code/vtparse",
  ]);
});

test("a project already there keeps its id and isn't saved again; the same path twice is one; nothing new, no save", async () => {
  const [kept] = mod.allAnchors().filter((a) => a.path === "/home/dev/code/vtparse");
  const ids = await mod.addRemoteProjects(BOX, ["/home/dev/code/vtparse", "/home/dev/code/sensors", "/home/dev/code/sensors"]);
  expect(ids[0]).toBe(kept.id);
  expect(ids).toHaveLength(2);
  expect(applies()).toHaveLength(1);
  expect(applies()[0].filter((o) => o.op === "upsert").map((o) => o.anchor.path)).toEqual(["/home/dev/code/sensors"]);
  calls = [];
  expect(await mod.addRemoteProjects(BOX, ["/home/dev/code/sensors"])).toHaveLength(1);
  expect(await mod.addRemoteProjects(BOX, [])).toEqual([]);
  expect(applies()).toEqual([]);
});

test("the same path on another server is another project", async () => {
  const pi = { host: "pi.tail3c1e.ts.net", user: "hutson" };
  const [id] = await mod.addRemoteProjects(pi, ["/home/dev/code/vtparse"]);
  const onBox = mod.allAnchors().find((a) => a.path === "/home/dev/code/vtparse" && a.connection?.host === BOX.host);
  expect(id).not.toBe(onBox.id);
});
