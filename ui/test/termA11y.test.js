// The terminal's accessibility options (ui/src/termA11y.js): screen-reader
// mode following VoiceOver, and a minimum contrast ratio that Increase
// contrast raises.
import { test, expect, beforeEach } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import {
  termA11yOptions, initTermA11y, currentTermA11y, _resetForTest, MORE_CONTRAST_MIN, CONTRAST_STEPS, SCREEN_READER_MODES,
} from "../src/termA11y.js";

beforeEach(() => _resetForTest());

test("screen reader: auto follows VoiceOver, on and off are switches", () => {
  expect(termA11yOptions({ termScreenReader: "auto" }, { voiceOver: false }).screenReaderMode).toBe(false);
  expect(termA11yOptions({ termScreenReader: "auto" }, { voiceOver: true }).screenReaderMode).toBe(true);
  expect(termA11yOptions({ termScreenReader: "on" }, { voiceOver: false }).screenReaderMode).toBe(true);
  expect(termA11yOptions({ termScreenReader: "off" }, { voiceOver: true }).screenReaderMode).toBe(false);
  expect(SCREEN_READER_MODES).toEqual(["auto", "on", "off"]);
});

test("contrast: the setting, clamped to xterm's 1–21, and Increase contrast raises it to 7", () => {
  expect(termA11yOptions({ termMinContrast: 4.5 }).minimumContrastRatio).toBe(4.5);
  expect(termA11yOptions({ termMinContrast: 1 }).minimumContrastRatio).toBe(1);
  expect(termA11yOptions({ termMinContrast: 0 }).minimumContrastRatio).toBe(1);
  expect(termA11yOptions({ termMinContrast: "junk" }).minimumContrastRatio).toBe(1);
  expect(termA11yOptions({ termMinContrast: 99 }).minimumContrastRatio).toBe(21);
  expect(termA11yOptions({ termMinContrast: 1 }, { moreContrast: true }).minimumContrastRatio).toBe(MORE_CONTRAST_MIN);
  // A higher choice than Increase contrast's floor stands.
  expect(termA11yOptions({ termMinContrast: 10 }, { moreContrast: true }).minimumContrastRatio).toBe(10);
  expect(CONTRAST_STEPS).toContain(4.5);
});

test("defaults: auto and 4.5 (WCAG AA)", async () => {
  const { DEFAULTS } = await import("../src/settings.js");
  expect(DEFAULTS.termScreenReader).toBe("auto");
  expect(DEFAULTS.termMinContrast).toBe(4.5);
  expect(termA11yOptions(DEFAULTS)).toEqual({ screenReaderMode: false, minimumContrastRatio: 4.5 });
});

function harness({ voiceOver = false, more = false, invokeFails = false } = {}) {
  let values = { termScreenReader: "auto", termMinContrast: 4.5 };
  const applied = [];
  const settingsSubs = [];
  const mqSubs = [];
  const focusSubs = [];
  const mq = { matches: more, addEventListener: (_t, fn) => mqSubs.push(fn) };
  let vo = voiceOver;
  initTermA11y({
    settings: () => values,
    onSettingsChange: (fn) => settingsSubs.push(fn),
    apply: (o) => applied.push(o),
    invoke: async (cmd) => {
      expect(cmd).toBe("os_voiceover");
      if (invokeFails) throw new Error("unknown command");
      return vo;
    },
    matchMedia: () => mq,
    onFocus: (fn) => focusSubs.push(fn),
  });
  return {
    applied,
    set(patch) {
      values = { ...values, ...patch };
      for (const fn of settingsSubs) fn(patch);
    },
    contrast(on) {
      for (const fn of mqSubs) fn({ matches: on });
    },
    async voiceOver(on) {
      vo = on;
      for (const fn of focusSubs) fn();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

test("init: applies at once, then on VoiceOver, Increase contrast and setting changes only", async () => {
  const h = harness();
  await new Promise((r) => setTimeout(r, 0));
  expect(h.applied).toEqual([{ screenReaderMode: false, minimumContrastRatio: 4.5 }]);
  await h.voiceOver(true); // the window comes back to the front with VoiceOver on
  expect(h.applied.at(-1)).toEqual({ screenReaderMode: true, minimumContrastRatio: 4.5 });
  expect(currentTermA11y().screenReaderMode).toBe(true); // what a new terminal gets
  await h.voiceOver(true); // nothing changed: nothing applied
  expect(h.applied.length).toBe(2);
  h.contrast(true);
  expect(h.applied.at(-1).minimumContrastRatio).toBe(7);
  h.set({ termScreenReader: "off" });
  expect(h.applied.at(-1).screenReaderMode).toBe(false);
  h.set({ termCursorBlink: false }); // not ours
  expect(h.applied.length).toBe(4);
});

test("init: where VoiceOver can't be asked, auto stays off", async () => {
  const h = harness({ voiceOver: true, invokeFails: true });
  await new Promise((r) => setTimeout(r, 0));
  expect(h.applied.every((o) => o.screenReaderMode === false)).toBe(true);
});

test("terminals.js gives every new xterm the options, and the settings pane offers both", () => {
  const term = readFileSync(join(import.meta.dir, "../src/terminals.js"), "utf8");
  const ctor = term.slice(term.indexOf("const term = new Terminal({"), term.indexOf("const fit = new FitAddon();"));
  expect(ctor).toContain("...currentTermA11y()");
  const modal = readFileSync(join(import.meta.dir, "../src/settingsModal.js"), "utf8");
  expect(modal).toMatch(/key: "termScreenReader"/);
  expect(modal).toMatch(/key: "termMinContrast", type: "select", numeric: true/);
});

test("index.html honours prefers-contrast: more", () => {
  const html = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
  const block = html.slice(html.indexOf("@media (prefers-contrast: more)"));
  expect(block).toMatch(/--border: var\(--ctp-overlay0\) !important/);
  expect(block).toMatch(/--subtext: var\(--ctp-text\) !important/);
});
