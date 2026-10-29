// The config file's UI half (ui/src/configFile.js and settings.js's file
// layer): ~/.config/term.hut/config.toml, parsed by the backend (config.rs),
// sorted here into settings and keybind lines, then layered over the stored
// settings — file > stored > defaults — and re-applied live when the file is
// saved.
import { test, expect, afterEach } from "bun:test";
import { fileSettings, layered, CONFIG_NAME } from "../src/configFile.js";
import {
  DEFAULTS, settings, getSetting, setSettings, onSettingsChange, adoptFileSettings, setFileWriter, fileKeys,
} from "../src/settings.js";

const report = (entries, errors = []) => ({
  path: "/home/u/.config/term.hut/config.toml",
  exists: true,
  entries: entries.map(([key, value], i) => ({ key, value, line: i + 1 })),
  errors,
});

// ---- fileSettings ------------------------------------------------------

test("known keys become settings; keybind lines are kept in order", () => {
  const out = fileSettings(
    report([["termFontSize", 15], ["keybind", "cmd+j=clear"], ["theme", "gogh:dracula"], ["keybind", "cmd+k=unbind"]]),
    DEFAULTS,
  );
  expect(out.values).toEqual({ termFontSize: 15, theme: "gogh:dracula" });
  expect(out.keybinds).toEqual(["cmd+j=clear", "cmd+k=unbind"]);
  expect(out.warnings).toEqual([]);
});

test("unknown keys are ignored with a warning naming the line", () => {
  const out = fileSettings(report([["termFontSize", 15], ["fontSzie", 3]]), DEFAULTS);
  expect(out.values).toEqual({ termFontSize: 15 });
  expect(out.warnings).toEqual([`${CONFIG_NAME}:2: unknown key "fontSzie" ignored`]);
});

test("a value of the wrong type is ignored with a warning", () => {
  const out = fileSettings(report([["termFontSize", "big"], ["termCursorBlink", 1], ["themeSource", { a: 1 }]]), DEFAULTS);
  // themeSource defaults to null: anything goes.
  expect(out.values).toEqual({ themeSource: { a: 1 } });
  expect(out.warnings).toEqual([
    `${CONFIG_NAME}:1: termFontSize wants a number, not "big"`,
    `${CONFIG_NAME}:2: termCursorBlink wants true or false, not 1`,
  ]);
});

test("the backend's parse errors come through with their line numbers", () => {
  const out = fileSettings(report([["uiScale", 110]], [{ line: 7, message: "theme: unterminated string" }]), DEFAULTS);
  expect(out.values).toEqual({ uiScale: 110 });
  expect(out.warnings).toEqual([`${CONFIG_NAME}:7: theme: unterminated string`]);
});

test("no file (or no backend answer) is an empty layer", () => {
  for (const r of [null, undefined, { exists: false, entries: [], errors: [] }]) {
    expect(fileSettings(r, DEFAULTS)).toEqual({ values: {}, keybinds: [], warnings: [] });
  }
});

// ---- precedence --------------------------------------------------------

test("layered: file > stored > defaults", () => {
  const d = { a: 1, b: 2, c: 3 };
  expect(layered(d, { b: 20, c: 30 }, { c: 300 })).toEqual({ a: 1, b: 20, c: 300 });
  expect(layered(d, null, null)).toEqual(d);
});

// ---- settings.js: the live file layer ------------------------------------

let unsub = null;
afterEach(() => {
  unsub?.();
  unsub = null;
  setFileWriter(null);
  adoptFileSettings({});
  setSettings({ termFontSize: DEFAULTS.termFontSize, termScrollback: DEFAULTS.termScrollback });
});

test("a file value wins over the stored one, and subscribers hear it", () => {
  setSettings({ termScrollback: 5000 });
  const heard = [];
  unsub = onSettingsChange((changed) => heard.push(changed));
  adoptFileSettings({ termScrollback: 777 });
  expect(getSetting("termScrollback")).toBe(777);
  expect(heard).toEqual([{ termScrollback: 777 }]);
  expect(fileKeys()).toEqual(["termScrollback"]);
});

test("hot reload: a changed file re-applies only what moved; a removed key falls back to stored", () => {
  setSettings({ termScrollback: 5000 });
  adoptFileSettings({ termScrollback: 777, termFontSize: 20 });
  const heard = [];
  unsub = onSettingsChange((changed) => heard.push(changed));
  adoptFileSettings({ termFontSize: 21 }); // scrollback line deleted, font size edited
  expect(heard).toEqual([{ termScrollback: 5000, termFontSize: 21 }]);
  expect(settings().termScrollback).toBe(5000);
  adoptFileSettings({ termFontSize: 21 }); // the same file again: nothing to say
  expect(heard.length).toBe(1);
});

test("the modal writes back to the file only the keys the file has", () => {
  const wrote = [];
  setFileWriter((sets) => wrote.push(sets));
  adoptFileSettings({ termFontSize: 20 });
  setSettings({ termFontSize: 16, termScrollback: 4000 });
  expect(wrote).toEqual([{ termFontSize: 16 }]);
  expect(getSetting("termFontSize")).toBe(16);
  expect(getSetting("termScrollback")).toBe(4000);
  setSettings({ termScrollback: 3000 });
  expect(wrote.length).toBe(1);
});
