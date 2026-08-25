// The titlebar's "N devices found" pill (ui/src/pairingChip.js).
//
// What is pinned here is the thing the pane could never do: say that a device
// is out there without anyone opening settings to look. The pill has to appear
// only when there is something to pair with, disappear the moment there isn't
// (a device pairing, or being dismissed, both count), and it must never claim
// a count it hasn't been told.
//
// bun has no DOM and no Tauri. The module touches `document` only through
// getElementById, and reaches the backend through tauri.js's webview branch —
// which is taken because `window.__TAURI__` is installed before the import.
import { test, expect, beforeAll, beforeEach } from "bun:test";

let found = []; // what peer_discovered answers
let asks = 0; // how many times the backend was actually consulted
const listeners = new Map(); // event name -> handler
let opened = []; // panes the click asked settingsModal for

function fakeBtn() {
  return {
    hidden: true,
    attrs: {},
    handlers: {},
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    addEventListener(name, fn) {
      this.handlers[name] = fn;
    },
    click() {
      return this.handlers.click?.();
    },
  };
}

let btn, label, mod, settingsMod;

beforeAll(async () => {
  // settings.js reads localStorage; the chip is experiment-gated and every
  // test below is about what it does once switched ON.
  globalThis.localStorage ??= (() => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => m.set(k, String(v)),
      removeItem: (k) => m.delete(k),
    };
  })();
  globalThis.window ??= {};
  globalThis.window.__TAURI__ = {
    core: {
      invoke: (cmd) => {
        if (cmd === "peer_discovered") asks++;
        return Promise.resolve(cmd === "peer_discovered" ? found : null);
      },
    },
    event: {
      listen: (name, fn) => {
        listeners.set(name, fn);
        return Promise.resolve(() => {});
      },
    },
  };
  globalThis.document = {
    getElementById: (id) =>
      id === "pairing-btn" ? btn : id === "pairing-btn-text" ? label : null,
  };
  settingsMod = await import("../src/settings.js");
  mod = await import("../src/pairingChip.js");
});

beforeEach(() => {
  settingsMod.setSettings({ expPairing: true });
  btn = fakeBtn();
  label = { textContent: "" };
  found = [];
  asks = 0;
  listeners.clear();
  opened = [];
});

/// Long enough to clear the module's event-coalescing debounce (COALESCE_MS)
/// and then let the invoke's promise resolve.
const settle = () => new Promise((r) => setTimeout(r, 450));

test("nothing on the network, nothing in the titlebar", async () => {
  mod.initPairingChip();
  await settle();
  expect(btn.hidden).toBe(true);
});

test("a device that turns up announces itself, in its own number", async () => {
  found = [{ name: "studio", host: "192.168.1.31", fingerprint: "AA" }];
  mod.initPairingChip();
  await settle();
  expect(btn.hidden).toBe(false);
  expect(label.textContent).toBe("1 device found");

  found = [
    { name: "studio", host: "192.168.1.31", fingerprint: "AA" },
    { name: "mini", host: "192.168.1.32", fingerprint: "BB" },
  ];
  await listeners.get("workspace://peers")();
  await settle();
  expect(label.textContent).toBe("2 devices found");
});

test("pairing or dismissing the last device takes the pill away", async () => {
  found = [{ name: "studio", host: "192.168.1.31", fingerprint: "AA" }];
  mod.initPairingChip();
  await settle();
  expect(btn.hidden).toBe(false);
  // peer://changed is what a pair or a dismiss fires; peer_discovered filters
  // both out of its answer, so the pill has to follow that event too or it
  // would keep advertising a device that is no longer offerable.
  found = [];
  await listeners.get("peer://changed")();
  await settle();
  expect(btn.hidden).toBe(true);
});

test("a backend that cannot answer is silence, not a pill with no number", async () => {
  found = null;
  mod.initPairingChip();
  await settle();
  expect(btn.hidden).toBe(true);
  expect(label.textContent).toBe("");
});

test("the pill is a button with an action and a label a screen reader can use", async () => {
  found = [{ name: "studio", host: "192.168.1.31", fingerprint: "AA" }];
  mod.initPairingChip();
  await settle();
  expect(typeof btn.handlers.click).toBe("function");
  expect(btn.attrs["aria-label"]).toContain("found on this network");
  // Not clicked here on purpose: the handler imports the settings modal for
  // real, and bun's module registry is shared across the whole suite — mocking
  // settingsModal.js to observe the call would leave that stub in place for
  // every file that runs after this one. Which pane the id "peers" opens is
  // settingsModal.test.js's job.
});

test("a burst of discovery events costs one backend call, not one per event", async () => {
  // mDNS answers arrive in clusters, and every event answered separately is an
  // IPC round trip plus a pairing-store read on the other side — for an answer
  // that would have been identical. This is the regression guard for that:
  // before the debounce, ten arrivals meant ten calls.
  found = [{ name: "studio", host: "192.168.1.31", fingerprint: "AA" }];
  mod.initPairingChip();
  await settle();
  const atBoot = asks;
  const fire = listeners.get("workspace://peers");
  for (let i = 0; i < 10; i++) fire();
  await settle();
  expect(asks - atBoot).toBe(1);
});

test("with the pairing experiment off the pill wires nothing at all", async () => {
  // The point of the switch is not an empty pill — it is that nothing
  // subscribes and nothing polls. The daemon does not browse when pairing is
  // off, so a chip that still asked would be asking about a subsystem that is
  // deliberately standing still.
  settingsMod.setSettings({ expPairing: false });
  mod.initPairingChip();
  await settle();
  expect(asks).toBe(0);
  expect(listeners.size).toBe(0);
  expect(btn.hidden).toBe(true);
  expect(btn.handlers.click).toBeUndefined();
});
