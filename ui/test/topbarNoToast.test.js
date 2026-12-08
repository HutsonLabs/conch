// Pinning, unpinning or hiding the top bar raises no toast, and neither does
// toggling the sidebar: the chrome moving is the feedback, and a notification
// on top of it was noise (owner request 2026-12-08).
//
// keys.js pulls in most of the app's module graph (editor, tree, terminals),
// and bun shares one module registry across test files, so a mocked toast.js
// would leak into every later file. This scans the code instead (comments
// blanked, support/scan.js), the way the removal suites do.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { SRC, split, modules } from "./support/scan.js";

const code = (file) => split(readFileSync(join(SRC, file), "utf8")).code;

/// The body of `export function name()` in `src`, up to the next top-level `}`.
function body(src, name) {
  const at = src.indexOf(`export function ${name}(`);
  expect(at).toBeGreaterThanOrEqual(0);
  const end = src.indexOf("\n}\n", at);
  return src.slice(at, end);
}

test("⌥⌘B, the up chevron and the down chevron change the pin without a toast", () => {
  const keys = code("keys.js");
  for (const fn of ["toggleTopbar", "pinTopbar"]) {
    const b = body(keys, fn);
    expect(b).toContain("setSettings({ topbarPinned");
    expect(b).not.toMatch(/\b(toast|notify)\(/);
  }
});

test("no top bar or sidebar toggle message is left anywhere in the UI", () => {
  for (const { file, code: src } of modules()) {
    expect({ file, hit: /Top bar (hidden|pinned|shown)|Sidebar (hidden|shown|closed|opened)/.test(src) }).toEqual({
      file,
      hit: false,
    });
  }
});
