// The Shell integration setting reaches the backend (shells.rs
// shell_integration) before the first spawn and on every change, the way
// remote_settings carries the server directory.
import { test, expect } from "bun:test";
import { syncShellIntegration } from "../src/shellIntegration.js";
import { DEFAULTS } from "../src/settings.js";

function source(initial) {
  const src = { value: initial, subs: new Set(), calls: [] };
  src.set = (v) => {
    src.value = v;
    for (const fn of src.subs) fn();
  };
  src.fx = {
    invoke: async (cmd, args) => void src.calls.push([cmd, args]),
    enabled: () => src.value,
    onChange: (fn) => {
      src.subs.add(fn);
      return () => src.subs.delete(fn);
    },
  };
  return src;
}

test("shell integration ships on", () => {
  expect(DEFAULTS.shellIntegration).toBe(true);
});

test("the setting reaches the backend up front, and the first push can be awaited", async () => {
  const src = source(false);
  await syncShellIntegration(src.fx).ready;
  expect(src.calls).toEqual([["shell_integration", { enabled: false }]]);
});

test("a change is sent again; an unchanged value is not sent twice", () => {
  const src = source(true);
  syncShellIntegration(src.fx);
  src.set(true);
  src.set(false);
  src.set(true);
  expect(src.calls).toEqual([
    ["shell_integration", { enabled: true }],
    ["shell_integration", { enabled: false }],
    ["shell_integration", { enabled: true }],
  ]);
});

test("anything but an explicit false is on", () => {
  const src = source(undefined);
  syncShellIntegration(src.fx);
  expect(src.calls).toEqual([["shell_integration", { enabled: true }]]);
});

test("a backend without the command is not an error, and stop unsubscribes", async () => {
  const src = source(true);
  src.fx.invoke = async () => {
    throw new Error("unknown command");
  };
  const sync = syncShellIntegration(src.fx);
  await sync.ready;
  sync.stop();
  expect(src.subs.size).toBe(0);
});
