// Settings › Claude mods (claudeMods.js): the status line, the rows and the
// note, from the state claude_mods_list / claude_mods_set answer
// (src-tauri/src/claude_mods.rs, and the demo backend's design/app/demo.ts).
import { describe, expect, test } from "bun:test";
import { RELOAD_NOTE, claudeLine, footer, modRows } from "../src/claudeMods.js";

const mods = [
  { name: "conch-status-bridge", title: "Status bridge", description: "Claude's turn drives the tab",
    defaultEnabled: true, enabled: true, installed: true },
  { name: "conch-kit-guard", title: "kit-in-a-mod", description: "kit's guard in-process",
    defaultEnabled: false, enabled: false, installed: false },
];
const state = (extra = {}) => ({
  claude: { installed: true, path: "/usr/local/bin/claude", version: "2.1.353" },
  dir: "/Users/u/.conch/claude-mods",
  bundled: true,
  reload: false,
  mods,
  error: null,
  ...extra,
});

describe("claudeLine", () => {
  test("says it is checking before the state lands", () => {
    expect(claudeLine(null)).toEqual({ text: "Checking Claude Code…", tone: null });
  });
  test("names the version and where the mods live", () => {
    expect(claudeLine(state())).toEqual({
      text: "Claude Code 2.1.353 · the mods are in /Users/u/.conch/claude-mods", tone: null,
    });
  });
  test("is a clear warning when Claude Code isn't installed", () => {
    const line = claudeLine(state({ claude: { installed: false, path: null, version: null } }));
    expect(line.tone).toBe("warn");
    expect(line.text).toContain("Claude Code isn't installed");
  });
  test("warns when the build ships no mods", () => {
    expect(claudeLine(state({ bundled: false, mods: [] })).tone).toBe("warn");
  });
});

describe("modRows", () => {
  test("a row per mod: title, description, its switch", () => {
    expect(modRows(state())).toEqual([
      { name: "conch-status-bridge", title: "Status bridge", description: "Claude's turn drives the tab",
        checked: true, disabled: false, defaultEnabled: true },
      { name: "conch-kit-guard", title: "kit-in-a-mod", description: "kit's guard in-process",
        checked: false, disabled: false, defaultEnabled: false },
    ]);
  });
  test("a title falls back to the name", () => {
    expect(modRows(state({ mods: [{ ...mods[0], title: "" }] }))[0].title).toBe("conch-status-bridge");
  });
  test("a switch in flight shows where it's going, and holds every switch", () => {
    const rows = modRows(state(), { name: "conch-kit-guard", enabled: true });
    expect(rows[1]).toMatchObject({ checked: true, description: "Turning on…", disabled: true });
    expect(rows[0]).toMatchObject({ checked: true, disabled: true, description: "Claude's turn drives the tab" });
    expect(modRows(state(), { name: "conch-status-bridge", enabled: false })[0])
      .toMatchObject({ checked: false, description: "Turning off…" });
  });
  test("without Claude Code every switch is off and disabled", () => {
    const rows = modRows(state({ claude: { installed: false } }));
    expect(rows.every((r) => !r.checked && r.disabled)).toBe(true);
  });
  test("no state, no rows", () => {
    expect(modRows(null)).toEqual([]);
  });
});

describe("footer", () => {
  test("is the reload note, louder after a change", () => {
    expect(RELOAD_NOTE).toBe("Running Claude sessions pick this up after /reload-plugins or a restart.");
    expect(footer(state())).toEqual({ text: RELOAD_NOTE, tone: null });
    expect(footer(state({ reload: true }))).toEqual({ text: RELOAD_NOTE, tone: "accent" });
  });
  test("is gone without Claude Code", () => {
    expect(footer(state({ claude: { installed: false } }))).toBe(null);
    expect(footer(null)).toBe(null);
  });
});
