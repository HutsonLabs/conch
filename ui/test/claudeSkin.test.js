import { test, expect, afterEach } from "bun:test";
import { initClaudeSkin, skinPayload, claudeSkinStatus } from "../src/claudeSkin.js";
import { applyTheme, fromGogh, fromSource, DEFAULT_SOURCE } from "../src/themes.js";

const DRACULA = fromGogh(["Dracula", "d", "Dracula", "282a36", "f8f8f2", "f8f8f2", "21222c", "ff5555", "50fa7b", "f1fa8c",
  "bd93f9", "ff79c6", "8be9fd", "f8f8f2", "6272a4", "ff6e6e", "69ff94", "ffffa5", "d6acff", "ff92df", "a4ffff", "ffffff"]);

const tick = () => new Promise((r) => setTimeout(r, 0));

/// A fake backend and settings store around initClaudeSkin.
function rig(start = {}, answers = {}) {
  const calls = [];
  let store = { theme: "default", themeSource: null, claudeSkin: true, ...start };
  const subs = new Set();
  const events = new Map();
  const invoke = async (cmd, args) => {
    calls.push([cmd, args]);
    const a = answers[cmd];
    if (a instanceof Error) throw a;
    if (typeof a === "function") return a(args);
    return a ?? (cmd === "claude_skin_enable" ? { installed: true, enabled: args.on } : { installed: true });
  };
  const listen = (name, fn) => events.set(name, fn);
  const api = initClaudeSkin(
    { invoke, listen },
    { settings: () => store, onSettingsChange: (fn) => (subs.add(fn), () => subs.delete(fn)) },
  );
  const set = (patch) => {
    store = { ...store, ...patch };
    for (const fn of subs) fn(patch, store);
  };
  const emit = (name, payload) => events.get(name)?.({ payload });
  return { calls, set, emit, api, names: () => calls.map(([c, a]) => (a.conn ? `${c}@${a.conn.host}` : c)) };
}

const saved = { window: globalThis.window, document: globalThis.document };
afterEach(() => {
  globalThis.window = saved.window;
  globalThis.document = saved.document;
});

test("the payload is the committed theme's source and its painted accent", () => {
  expect(skinPayload({ theme: "default" })).toEqual({ source: DEFAULT_SOURCE, accent: DEFAULT_SOURCE.accent });
  const p = skinPayload({ theme: DRACULA.id, themeSource: DRACULA });
  expect(p.source).toEqual(DRACULA);
  expect(p.accent).toBe("#bd93f9");
});

test("boot writes the theme and switches Claude to it", async () => {
  const r = rig();
  await tick();
  expect(r.names()).toEqual(["claude_skin_apply", "claude_skin_enable"]);
  expect(r.calls[0][1]).toEqual(skinPayload({ theme: "default" }));
  expect(r.calls[1][1]).toEqual({ on: true });
  expect(claudeSkinStatus()).toEqual({ installed: true, enabled: true });
});

test("off at boot writes nothing and puts Claude's theme back", async () => {
  const r = rig({ claudeSkin: false });
  await tick();
  expect(r.calls).toEqual([["claude_skin_enable", { on: false }]]);
});

test("a committed pick rewrites the theme; the picker's hover preview doesn't", async () => {
  const r = rig();
  await tick();
  r.calls.length = 0;
  // The hover preview: applyTheme paints and fires theme-changed, nothing is stored.
  const win = new EventTarget();
  globalThis.window = win;
  globalThis.document = { documentElement: { style: { setProperty() {} }, dataset: {} }, querySelector: () => null };
  let heard = 0;
  win.addEventListener("theme-changed", () => heard++);
  applyTheme(fromSource(DRACULA));
  await tick();
  expect(heard).toBe(1);
  expect(r.calls).toEqual([]);
  // The click that keeps it.
  r.set({ theme: DRACULA.id, themeSource: DRACULA });
  await tick();
  expect(r.calls).toEqual([["claude_skin_apply", { source: DRACULA, accent: "#bd93f9" }]]);
});

test("a pick while the switch is off touches nothing", async () => {
  const r = rig({ claudeSkin: false });
  await tick();
  r.calls.length = 0;
  r.set({ theme: DRACULA.id, themeSource: DRACULA });
  await tick();
  expect(r.calls).toEqual([]);
});

test("the switch: on writes then selects, off only restores", async () => {
  const r = rig({ claudeSkin: false });
  await tick();
  r.calls.length = 0;
  r.set({ claudeSkin: true });
  await tick();
  expect(r.names()).toEqual(["claude_skin_apply", "claude_skin_enable"]);
  expect(r.calls[1][1]).toEqual({ on: true });
  r.calls.length = 0;
  r.set({ claudeSkin: false });
  await tick();
  expect(r.calls).toEqual([["claude_skin_enable", { on: false }]]);
});

test("each SSH host syncs as it connects, and follows later picks", async () => {
  const r = rig();
  await tick();
  r.calls.length = 0;
  const conn = { host: "devbox", user: null, port: null };
  r.emit("remote://state", { conn, state: "connecting" });
  await tick();
  expect(r.calls).toEqual([]);
  r.emit("remote://state", { conn, state: "connected" });
  await tick();
  expect(r.names()).toEqual(["claude_skin_apply@devbox", "claude_skin_enable@devbox"]);
  // Still connected (a repeat state): no second sync.
  r.emit("remote://state", { conn, state: "connected" });
  await tick();
  expect(r.calls.length).toBe(2);
  r.calls.length = 0;
  r.set({ theme: DRACULA.id, themeSource: DRACULA });
  await tick();
  expect(r.names()).toEqual(["claude_skin_apply", "claude_skin_apply@devbox"]);
  // Gone: no longer sent to.
  r.emit("remote://state", { conn, state: "disconnected" });
  r.calls.length = 0;
  r.set({ claudeSkin: false });
  await tick();
  expect(r.names()).toEqual(["claude_skin_enable"]);
});

test("a host whose server predates the skin is left alone; this machine's failure is reported", async () => {
  const conn = { host: "old", user: null, port: null };
  const r = rig({}, {
    claude_skin_apply: (a) => {
      if (a.conn) throw new Error("unknown command: claude_skin_apply");
      throw new Error("refusing to modify Claude Code's settings.json: not valid JSON");
    },
  });
  await tick();
  expect(claudeSkinStatus().error).toContain("refusing");
  r.emit("remote://state", { conn, state: "connected" });
  await tick();
  expect(claudeSkinStatus().error).toContain("refusing");
});

test("not installed is reported as such", async () => {
  rig({}, { claude_skin_enable: { installed: false, enabled: false } });
  await tick();
  expect(claudeSkinStatus()).toEqual({ installed: false, enabled: false });
});
