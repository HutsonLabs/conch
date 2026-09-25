// The webview transport's byte replies (ui/src/tauri.js nativeInvoke).
//
// `fs_read_bytes` callers do `new Uint8Array(await invoke(...))`, so the
// reply must be an ArrayBuffer on every transport. The app's own command
// hands the webview one directly, but an invoke the app answers through
// web::dispatch (an SSH workspace routed to hut-server, or a paired device
// via `peer_invoke`) comes back as JSON, where bytes are framed as
// `{ $bin: <base64> }`, the same frame the WebSocket transport unwraps.
// The webview must unwrap it too, or image, media and hex previews of
// remote files read an empty array.
import { test, expect, beforeAll } from "bun:test";

let replies = {};
const fakeInvoke = async (cmd, args) => replies[cmd]?.(args);

let invoke;

beforeAll(async () => {
  globalThis.window = { __TAURI__: { core: { invoke: fakeInvoke }, event: { listen: () => {} } } };
  // A query suffix gives this file its own tauri.js instance, built with
  // the shim above whatever other test files installed first.
  ({ invoke } = await import("../src/tauri.js?native-bytes"));
});

test("a {$bin} reply from a routed command reads as an ArrayBuffer", async () => {
  replies = { fs_read_bytes: () => ({ $bin: btoa(String.fromCharCode(0, 1, 2, 255)) }) };
  const bytes = new Uint8Array(await invoke("fs_read_bytes", { path: "/x.png", conn: { host: "box" } }));
  expect([...bytes]).toEqual([0, 1, 2, 255]);
});

test("the same through peer_invoke", async () => {
  replies = { peer_invoke: ({ cmd }) => (cmd === "fs_read_bytes" ? { $bin: btoa("hi") } : null) };
  const bytes = new Uint8Array(await invoke("fs_read_bytes", { path: "/x", conn: { kind: "peer", id: "p" } }));
  expect([...bytes]).toEqual([104, 105]);
});

test("the native command's ArrayBuffer and other replies pass through unchanged", async () => {
  const buf = new Uint8Array([9, 8]).buffer;
  replies = { fs_read_bytes: () => buf, fs_list: () => ({ entries: [] }) };
  expect(await invoke("fs_read_bytes", { path: "/local" })).toBe(buf);
  expect(await invoke("fs_list", { path: "/" })).toEqual({ entries: [] });
});
