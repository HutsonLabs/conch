// The terminal.backend setting reaches the backend (panes.rs
// terminal_backend) before the first spawn and on every change, as the
// Shell integration setting does.
import { test, expect } from "bun:test";
import { syncTerminalBackend, BACKENDS } from "../src/terminalBackend.js";
import { DEFAULTS } from "../src/settings.js";
import { fileSettings } from "../src/configFile.js";

function source(initial) {
  const src = { value: initial, subs: new Set(), calls: [] };
  src.set = (v) => {
    src.value = v;
    for (const fn of src.subs) fn();
  };
  src.fx = {
    invoke: async (cmd, args) => void src.calls.push([cmd, args]),
    backend: () => src.value,
    onChange: (fn) => {
      src.subs.add(fn);
      return () => src.subs.delete(fn);
    },
  };
  return src;
}

test("holders are the default (#50)", () => {
  expect(DEFAULTS["terminal.backend"]).toBe("holder");
  expect(BACKENDS).toEqual(["tmux", "holder"]);
});

test("config.toml may set it", () => {
  const report = {
    exists: true,
    entries: [{ key: "terminal.backend", value: "holder", line: 1 }],
    errors: [],
  };
  expect(fileSettings(report, DEFAULTS).values).toEqual({ "terminal.backend": "holder" });
});

test("the setting reaches the backend up front, and the first push can be awaited", async () => {
  const src = source("holder");
  await syncTerminalBackend(src.fx).ready;
  expect(src.calls).toEqual([["terminal_backend", { backend: "holder" }]]);
});

test("a change is sent again; an unchanged value is not sent twice", () => {
  const src = source("tmux");
  syncTerminalBackend(src.fx);
  src.set("tmux");
  src.set("holder");
  expect(src.calls).toEqual([
    ["terminal_backend", { backend: "tmux" }],
    ["terminal_backend", { backend: "holder" }],
  ]);
});

test("anything unknown is the default, holders", () => {
  const src = source("screen");
  syncTerminalBackend(src.fx);
  expect(src.calls).toEqual([["terminal_backend", { backend: "holder" }]]);
});

test("a backend without the command is not an error, and stop unsubscribes", async () => {
  const src = source("tmux");
  src.fx.invoke = async () => {
    throw new Error("unknown command");
  };
  const sync = syncTerminalBackend(src.fx);
  await sync.ready;
  sync.stop();
  expect(src.subs.size).toBe(0);
});
