// The tree's New drawing (ui/src/newDrawing.js, excali-rust ex-603): the name
// a typed name becomes, the empty scene the file starts as, and the two calls
// that make it — fs_create, which never clobbers, then fs_write_text of the
// scene against the empty file's hash — with the workspace's connection.
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { drawingFileName, emptyScene, createDrawing, EMPTY_FILE_HASH } from "../src/newDrawing.js";

// Upstream's serializeAsJSON([], getDefaultAppState(), {}, "local") at
// excali-rust's pinned commit (packages/excalidraw/data/json.ts:52-75, the
// appState keys appState.ts marks `export: true`), as excali-rust holds it in
// crates/excali-core/tests/fixtures/empty-scene.excalidraw; `source` is
// getExportSource(), the page's origin.
const UPSTREAM_EMPTY = `{
  "type": "excalidraw",
  "version": 2,
  "source": "https://excalidraw.com",
  "elements": [],
  "appState": {
    "gridSize": 20,
    "gridStep": 5,
    "gridModeEnabled": false,
    "viewBackgroundColor": "#ffffff",
    "lockedMultiSelections": {}
  },
  "files": {}
}`;

test("the empty scene is upstream's serializeAsJSON of an empty scene, with the given source", () => {
  expect(emptyScene("https://excalidraw.com")).toBe(UPSTREAM_EMPTY);
  expect(JSON.parse(emptyScene("tauri://localhost")).source).toBe("tauri://localhost");
});

test("EMPTY_FILE_HASH is hut-core's content hash of an empty file", () => {
  expect(EMPTY_FILE_HASH).toBe(createHash("sha256").update("").digest("hex"));
});

test("a typed name gets .excalidraw unless it has it, in any case", () => {
  expect(drawingFileName("flow")).toBe("flow.excalidraw");
  expect(drawingFileName("flow.excalidraw")).toBe("flow.excalidraw");
  expect(drawingFileName("Flow.EXCALIDRAW")).toBe("Flow.EXCALIDRAW");
  expect(drawingFileName("notes.json")).toBe("notes.json.excalidraw");
});

function fakeInvoke(fail = {}) {
  const calls = [];
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    if (fail[cmd]) throw fail[cmd];
    return null;
  };
  return { calls, invoke };
}

test("createDrawing creates the file, then writes the scene against the empty hash", async () => {
  const { calls, invoke } = fakeInvoke();
  const path = await createDrawing("/w/docs", "flow", { invoke, conn: null, source: "tauri://localhost" });
  expect(path).toBe("/w/docs/flow.excalidraw");
  expect(calls).toEqual([
    ["fs_create", { path: "/w/docs/flow.excalidraw", isDir: false, conn: null }],
    ["fs_write_text", {
      path: "/w/docs/flow.excalidraw",
      contents: emptyScene("tauri://localhost"),
      baseHash: EMPTY_FILE_HASH,
      conn: null,
    }],
  ]);
});

test("on an SSH workspace both calls carry the connection", async () => {
  const conn = { host: "build-box", user: "dev", port: 22 };
  const { calls, invoke } = fakeInvoke();
  await createDrawing("/srv/app", "arch.excalidraw", { invoke, conn, source: "tauri://localhost" });
  expect(calls.map(([cmd, a]) => [cmd, a.path, a.conn])).toEqual([
    ["fs_create", "/srv/app/arch.excalidraw", conn],
    ["fs_write_text", "/srv/app/arch.excalidraw", conn],
  ]);
});

test("a taken name is fs_create's refusal, and nothing is written", async () => {
  const { calls, invoke } = fakeInvoke({ fs_create: 'exists: "flow.excalidraw" already exists' });
  await expect(createDrawing("/w", "flow", { invoke, conn: null, source: "x" }))
    .rejects.toBe('exists: "flow.excalidraw" already exists');
  expect(calls.map(([cmd]) => cmd)).toEqual(["fs_create"]);
});

test("a failed write leaves the created file and reports it", async () => {
  const { invoke } = fakeInvoke({ fs_write_text: "conflict: changed on disk" });
  await expect(createDrawing("/w", "flow", { invoke, conn: null, source: "x" }))
    .rejects.toThrow("flow.excalidraw was created, but its empty scene could not be written: conflict: changed on disk");
});
