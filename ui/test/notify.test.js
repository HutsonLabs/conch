// The notification half of ui/src/notify.js after phase 4: the OS banner and
// the announce://event subscription, with nothing conversation-shaped left in
// the module. What is pinned is that the banner still fires from a surface
// that never opened a panel (terminals.js's long-command notice is the real
// caller), that the opt-out gate covers the bell path and NOT the raw one, and
// that every announced agent reaches the bell now that there are no "own"
// conversations to filter against.
//
// notify.js imports titlebar.js, whose graph is far too heavy for bun — so it
// arrives through bun's module mock, which is also how the bell entries are
// observed. tauri.js and settings.js are likewise mocked: the point of these
// tests is what notify.js does with the answers, not how they travel.
//
// mock.module is process-wide and the suite shares one module registry, so
// these three stubs outlive this file. That is safe only because nothing that
// runs after it imports any of them — check that before adding a fourth.
import { test, expect, beforeAll, mock } from "bun:test";

const bell = []; // [title, body, hasClick, hasRow]
const banners = []; // [title, body] the Tauri notification API was handed
let footer = null; // the builder titlebar.js was handed
let announce = null; // the announce://event handler notify.js registered
let settings = { agentNotify: true, expNotifications: true };

beforeAll(async () => {
  globalThis.document = {
    head: {
      appendChild: (el) => el,
    },
    createElement: () => ({ set textContent(v) {} }),
  };
  globalThis.window = {
    __TAURI__: {
      notification: {
        isPermissionGranted: async () => true,
        requestPermission: async () => "granted",
        sendNotification: ({ title, body }) => banners.push([title, body]),
      },
    },
  };
  mock.module("../src/titlebar.js", () => ({
    notifyBell: (title, body, onClick, row) => bell.push([title, body, !!onClick, !!row]),
    setBellFooter: (fn) => (footer = fn),
  }));
  mock.module("../src/tauri.js", () => ({
    listen: (name, fn) => {
      if (name === "announce://event") announce = fn;
      return Promise.resolve(() => {});
    },
    invoke: async () => null,
  }));
  mock.module("../src/settings.js", () => ({
    getSetting: (k) => settings[k],
    // Notifications are an experiment now (Settings ▸ Experiments). The suite
    // runs with it ON, because what these tests are about is the feed's
    // behavior once it is switched on; the switch itself is pinned separately
    // below, on the one path that can be re-entered after beforeAll.
    expEnabled: (name) => settings[`exp${name}`] === true,
  }));
  const mod = await import("../src/notify.js");
  globalThis.notify = mod;
  await mod.initNotifications();
});

const FINISHED = {
  kind: "finished",
  agentId: "ag_nightly1",
  label: "nightly triage",
  cwd: "/Users/x/work/term.hut",
  startedBy: "cron",
  startedAt: 1000,
  finishedAt: 2320,
  summary: "3 findings",
  isError: false,
  durationSecs: 1320,
};

test("init subscribes to the announce feed and installs the popover footer", () => {
  expect(typeof announce).toBe("function");
  expect(typeof footer).toBe("function");
});

test("the notifications experiment gates even the raw banner", () => {
  banners.length = 0;
  bell.length = 0;
  settings.expNotifications = false;
  // terminals.js's long-command notice goes through sendOsNotification without
  // touching the agentNotify opt-out, so if the experiment did not cover this
  // path a switched-off feature would still be raising banners.
  notify.sendOsNotification("Command finished", "build — 2m");
  expect(banners).toEqual([]);
  settings.expNotifications = true;
});

test("the raw OS banner fires for a caller that owns no panel and no bell", () => {
  banners.length = 0;
  bell.length = 0;
  notify.sendOsNotification("Command finished", "build — 2m");
  expect(banners).toEqual([["Command finished", "build — 2m"]]);
  // Deliberately not a bell entry: terminals.js's notice is about a shell the
  // user is standing in, not about an agent the bell tracks.
  expect(bell).toEqual([]);
});

test("the opt-out silences the banner but never the bell", () => {
  banners.length = 0;
  bell.length = 0;
  settings.agentNotify = false;
  announce({ payload: FINISHED });
  expect(banners).toEqual([]);
  expect(bell.length).toBe(1);
  expect(bell[0][0]).toBe("nightly triage finished");
  settings.agentNotify = true;
});

test("an announced agent reaches the bell with a click and a rich row", () => {
  banners.length = 0;
  bell.length = 0;
  announce({ payload: FINISHED });
  expect(banners.length).toBe(1);
  expect(bell.length).toBe(1);
  const [title, body, hasClick, hasRow] = bell[0];
  expect(title).toBe("nightly triage finished");
  expect(body).toContain("3 findings");
  expect(hasClick).toBe(true);
  expect(hasRow).toBe(true);
});

test("an event the feed has no vocabulary for is dropped, not half-rendered", () => {
  banners.length = 0;
  bell.length = 0;
  announce({ payload: { kind: "elvis", agentId: "ag_x" } });
  announce({ payload: null });
  expect(banners).toEqual([]);
  expect(bell).toEqual([]);
});
