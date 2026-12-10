// Minimal notifications (Settings ▸ Notifications, `notify.minimal`, on by
// default): only what needs fixing is said — an error, or a message with a
// labelled action. Confirmations and progress go to a screen reader only,
// and errors the app already shows on screen (a connection note, a remote
// workspace lost or not answering, an incident's symptoms) are dropped from
// the popup and the bell both. Off, notify() behaves as it always did.
//
// The rule is pure (notifyLog.js worthNotifying); toast.js's notify() runs
// it through the filter notifyUi.js installs (setNotifyFilter). bun has no
// DOM: the stub below is just enough for a popup. toast.js and a11y.js cache
// their host elements from whichever suite's stub came first, so popups are
// counted as the toast elements created here, and what a screen reader hears
// as a11y.js announce's requestAnimationFrame calls.
import { test, expect, beforeAll, afterAll, beforeEach, setSystemTime } from "bun:test";
import { worthNotifying } from "../src/notifyLog.js";

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.className = "";
    this.textContent = "";
    this.title = "";
    this.attrs = {};
    this.isConnected = true;
    const cls = new Set();
    this.classList = { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c) };
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  appendChild(n) { n.parentNode = this; this.children.push(n); return n; }
  append(...ns) { ns.forEach((n) => this.appendChild(n)); }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
    this.parentNode = null;
  }
  addEventListener() {}
  matches() { return false; }
  querySelectorAll(sel) { return sel.startsWith(".toast") ? this.children.filter((c) => c.className.startsWith("toast")) : []; }
}

let saved;
let toastMod;
let made = [];
let heard = 0;
beforeAll(async () => {
  saved = { document: globalThis.document, raf: globalThis.requestAnimationFrame };
  const body = new El("body");
  globalThis.document = { body, createElement: (t) => { const e = new El(t); made.push(e); return e; } };
  globalThis.requestAnimationFrame = (fn) => { heard++; fn(); };
  toastMod = await import("../src/toast.js");
  toastMod.onNotifyLog(() => {});
});
afterAll(() => {
  globalThis.document = saved.document;
  globalThis.requestAnimationFrame = saved.raf;
  toastMod.setNotifyFilter(null);
  toastMod.setNotifyCovered(null);
  setSystemTime();
});

let minimal = true;
// One popup per category per RATE_MS: each test starts well past the last.
let clock = Date.now();
beforeEach(async () => {
  clock += 60_000;
  setSystemTime(new Date(clock));
  const { emptyLog } = await import("../src/notifyLog.js");
  toastMod.setNotifyLog(emptyLog());
  toastMod.dropToasts();
  toastMod.setNotifyQuiet(false);
  toastMod.setNotifyPopups(() => true);
  toastMod.setNotifyCovered(null);
  // What notifyUi.js installs, with the setting stubbed.
  toastMod.setNotifyFilter((n) => !minimal || worthNotifying(n));
  minimal = true;
  made = [];
  heard = 0;
});

const messages = () => toastMod.notifyLog().entries.map((e) => e.message);
const popups = () => made.filter((e) => /^toast (ok|info|err)/.test(e.className)).length;

// ---- the rule ---------------------------------------------------------------

test("errors and labelled actions are worth saying; confirmations and progress aren't", () => {
  expect(worthNotifying({ cat: "error", kind: "err" })).toBe(true);
  expect(worthNotifying({ cat: "info", kind: "info", action: { label: "Discard", run() {} } })).toBe(true);
  expect(worthNotifying({ cat: "done", kind: "ok" })).toBe(false);
  expect(worthNotifying({ cat: "info", kind: "info" })).toBe(false);
  // A bare click handler isn't a call to action; a label without a run isn't either.
  expect(worthNotifying({ cat: "info", kind: "info", action: () => {} })).toBe(false);
  expect(worthNotifying({ cat: "info", kind: "info", action: { label: "Open" } })).toBe(false);
});

test("what the app already shows is not worth saying, error or not", () => {
  expect(worthNotifying({ cat: "connection", kind: "err" })).toBe(false);
  expect(worthNotifying({ cat: "connection", kind: "info" })).toBe(false);
  expect(worthNotifying({ cat: "error", kind: "err", onScreen: true })).toBe(false);
  expect(worthNotifying({ cat: "error", kind: "err", covered: true })).toBe(false);
});

test("ports speak only when switched on to, so they stay", () => {
  expect(worthNotifying({ cat: "ports", kind: "info", action: () => {} })).toBe(true);
});

// ---- notify() with Minimal notifications on ----------------------------------

test("a confirmation or a progress line: no popup, no bell entry, but a screen reader hears it", () => {
  toastMod.toast("Pushed main", "ok");
  toastMod.toast("Reconnecting — box…");
  expect(heard).toBe(2);
  expect(messages()).toEqual([]);
  expect(popups()).toBe(0);
});

test("an error is kept and pops up", () => {
  toastMod.toast("Push rejected", "err");
  expect(messages()).toEqual(["Push rejected"]);
  expect(popups()).toBe(1);
});

test("a message with a labelled action is kept", () => {
  toastMod.notify({ cat: "info", key: "orphan:x", text: "a.txt is gone", action: { label: "Discard", run() {} } });
  expect(messages()).toEqual(["a.txt is gone"]);
  expect(popups()).toBe(1);
});

test("connection notes, on-screen remote state and covered symptoms are dropped entirely", () => {
  toastMod.notify({ cat: "connection", key: "remote:timeout:box", kind: "info", text: "Still waiting on box" });
  toastMod.notify({ cat: "connection", key: "remote:restarted:box", text: "Server restarted on box" });
  toastMod.notify({ cat: "error", key: "remote:reconnect:box", onScreen: true, text: "Couldn't reconnect — box" });
  toastMod.notify({ cat: "error", key: "remote:lost:box", onScreen: true, action: () => {}, text: "Lost connection to box" });
  toastMod.setNotifyCovered((n) => n.cat === "error" && !n.key.startsWith("remote:"));
  toastMod.toast("Couldn't read a.txt", "err");
  expect(messages()).toEqual([]);
  expect(popups()).toBe(0);
  // Still heard.
  expect(heard).toBe(5);
});

test("an error kept by the filter still respects Do not disturb and the popup switches", () => {
  toastMod.setNotifyQuiet(true);
  toastMod.toast("Push rejected", "err");
  toastMod.setNotifyQuiet(false);
  toastMod.setNotifyPopups((cat) => cat !== "error");
  toastMod.toast("Save failed", "err");
  expect(messages()).toEqual(["Save failed", "Push rejected"]);
  expect(popups()).toBe(0);
});

// ---- Minimal notifications off: as before -----------------------------------

test("off, every message goes to the bell and covered ones are held from the popup only", () => {
  minimal = false;
  toastMod.toast("Pushed main", "ok");
  toastMod.toast("Reconnecting — box…", "info");
  toastMod.notify({ cat: "connection", key: "remote:timeout:box", kind: "info", text: "Still waiting on box" });
  toastMod.notify({ cat: "error", key: "remote:reconnect:box", onScreen: true, text: "Couldn't reconnect — box" });
  expect(messages()).toEqual(["Couldn't reconnect — box", "Still waiting on box", "Reconnecting — box…", "Pushed main"]);
  // As before, those popped up (connection's switch is on in this test).
  expect(popups()).toBe(4);
  made = [];
  toastMod.setNotifyCovered(() => true);
  toastMod.toast("Couldn't read a.txt", "err");
  expect(messages()[0]).toBe("Couldn't read a.txt");
  expect(popups()).toBe(0);
});

test("the setting defaults on, with a switch at the top of Settings ▸ Notifications", async () => {
  const { readFileSync } = await import("fs");
  const settings = readFileSync(new URL("../src/settings.js", import.meta.url), "utf8");
  expect(settings).toMatch(/"notify\.minimal": true/);
  const modal = readFileSync(new URL("../src/settingsModal.js", import.meta.url), "utf8");
  const section = modal.slice(modal.indexOf('id: "notifications"'));
  expect(section.indexOf('"notify.minimal"')).toBeGreaterThan(0);
  expect(section.indexOf('"notify.minimal"')).toBeLessThan(section.indexOf('"notify.error"'));
});
