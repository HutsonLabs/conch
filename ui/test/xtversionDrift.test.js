// Drift guard for XTVERSION_NAME.
//
// We answer XTVERSION with the *emulator's* name and version, because that's
// what a TUI adapts its rendering to — Claude Code keys its xterm.js
// compatibility path off exactly this string (docs/claude-2.1.228-protocol-
// notes.md §2). The vendored UMD build exposes no version constant, so the
// number is hand-copied into terminals.js, and re-vendoring xterm without
// bumping it makes us lie about which emulator we are.
//
// Two independent declarations of one fact — the vendor README's version table
// (which the documented update procedure has you bump) and the constant — are
// pinned to each other here. Nothing else in the suite would notice them
// disagreeing.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

const declaredVersion = () => {
  //   @xterm/xterm            6.0.0   -> xterm.js, xterm.css
  const m = read("../vendor/xterm/README.md").match(/@xterm\/xterm\s+(\d+\.\d+\.\d+)/);
  if (!m) throw new Error("no @xterm/xterm version row in ui/vendor/xterm/README.md");
  return m[1];
};

const constantName = () => {
  const m = read("../src/terminals.js").match(/const XTVERSION_NAME = "([^"]+)"/);
  if (!m) throw new Error("no XTVERSION_NAME in ui/src/terminals.js");
  return m[1];
};

test("XTVERSION_NAME carries the vendored xterm.js version", () => {
  expect(constantName()).toBe(`xterm.js(${declaredVersion()})`);
});

test("the name keeps the prefix Claude Code matches on", () => {
  // `kA()` in the CLI is TERM_PROGRAM==="vscode" || xtversionName.startsWith("xterm.js").
  // Renaming this to something term.hut-branded silently drops us back to
  // "unknown terminal" and costs the wheel-flood + VS Code compatibility paths.
  expect(constantName().startsWith("xterm.js(")).toBe(true);
});
