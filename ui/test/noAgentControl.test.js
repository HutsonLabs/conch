// Agent control is out of the UI (owner decision 2026-09-26; see "Agent
// control leaves the UI" in docs/plans/remote-server.md's Coordinator log).
// The ⌘⇧A fleet palette is a read-only list that opens (↵) or opens and
// anchors (⌘↵) an agent; it no longer answers a stalled permission prompt
// (⌥A allow once, ⌥D deny), stops an agent (⌥⌫) or deletes one (⇧⌥⌫, behind
// a confirm). New agents still launch from ⌘⇧N and the ⌘⇧P command list.
//
// The backend commands only those keys (and, before them, the Fleet
// dashboard, the sessions drawer and the diff inbox) called are deleted
// everywhere; src-tauri/tests/no_agent_control.rs pins the Rust side. This
// file pins the UI: no module invokes one of them, and the palette's source
// has no key handling, confirm or answer row left for them. Its behaviour —
// the keys do nothing, the hint promises nothing — is pinned in
// fleetPalette.test.js.
import { test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { REPO, modules, module, imports, split } from "./support/scan.js";

/// Every command deleted with agent control and the removed surfaces. The
/// earlier removals (agent_answer_text, claude_agents_registry, usage_fetch,
/// the housekeep_* sweep) are listed too, so none of them can come back
/// through the palette.
const GONE_COMMANDS = [
  "agent_answer_permission",
  "agent_answer_text",
  "agent_stop",
  "agent_forget",
  "agents_stop_all",
  "agents_clear_all",
  "sessions_list",
  "sessions_clear",
  "session_delete",
  "session_transcript",
  "claude_processes",
  "claude_agents_registry",
  "git_changed_files",
  "usage_fetch",
];

/// Every string literal in `code` (quotes of any kind), with its line.
function literals(code) {
  const out = [];
  code.split("\n").forEach((text, n) => {
    for (const m of text.matchAll(/["'`]([^"'`\n]*)["'`]/g)) out.push({ line: n + 1, value: m[1] });
  });
  return out;
}

test("no module invokes a deleted command", () => {
  const found = [];
  for (const { file, code } of modules()) {
    for (const { line, value } of literals(code)) {
      if (GONE_COMMANDS.includes(value) || /^housekeep_/.test(value)) found.push(`${file}:${line}: "${value}"`);
    }
  }
  expect(found).toEqual([]);
});

test("the literal scan sees an invoke", () => {
  // Guards the scan above against passing vacuously.
  const { code } = split('invoke("agent_stop", { agentId }); // "agent_forget"');
  expect(literals(code).map((l) => l.value)).toEqual(["agent_stop"]);
  // …and the palette still invokes what it keeps.
  expect(literals(module("fleetPalette.js").code).map((l) => l.value)).toContain("fleet_list");
});

test("the palette has no ⌥A / ⌥D / ⌥⌫ key handling", () => {
  const { code } = module("fleetPalette.js");
  // ⌥A / ⌥D were read by physical key; ⌥⌫ / ⇧⌥⌫ by key name and ⌥.
  for (const pat of [/\bKeyA\b/, /\bKeyD\b/, /["'`]Backspace["'`]/, /\baltKey\b/, /\bshiftKey\b/]) {
    expect([String(pat), pat.test(code)]).toEqual([String(pat), false]);
  }
  // ↵, ⌘↵, ↑/↓ and esc are still its keys.
  for (const kept of ['"Enter"', '"Escape"', '"ArrowDown"', '"ArrowUp"', "metaKey"]) {
    expect([kept, code.includes(kept)]).toEqual([kept, true]);
  }
});

test("the palette renders no answer row and asks no confirm", () => {
  const { code } = module("fleetPalette.js");
  for (const gone of ["answer-row", "answer-btn", "answer-allow", "answer-deny", "confirmDialog",
    "WAIT_HINT_OPEN", "answerable", "requestId", "capabilities", "lifecycleCall", "answerPermission",
    "allow once", "⌥A", "⌥D", "⌥⌫", "⇧⌥⌫"]) {
    expect([gone, code.includes(gone)]).toEqual([gone, false]);
  }
  expect(imports(code).filter((s) => s.endsWith("toast.js"))).toEqual(["./toast.js"]);
});

test("no comment in the palette describes answering, stopping or deleting as its job", () => {
  const { comments } = module("fleetPalette.js");
  const found = comments
    .split("\n")
    .map((line, n) => [n + 1, line])
    .filter(([, line]) => /⌥A|⌥D|⌥⌫|agent_answer_permission|agent_stop|agent_forget|allows the pending/.test(line));
  expect(found).toEqual([]);
});

/// The KEYMAP table's source, by bracket depth (noFleetNotify.test.js's way).
function keymapSource() {
  const { code } = module("keys.js");
  const start = code.indexOf("export const KEYMAP = [");
  expect(start).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = code.indexOf("[", start); i < code.length; i++) {
    if (code[i] === "[") depth++;
    else if (code[i] === "]" && --depth === 0) return code.slice(start, i + 1);
  }
  throw new Error("KEYMAP never closes");
}

test("a new agent is still ⌘⇧N, and a ⌘⇧P command; the palette is still ⌘⇧A", () => {
  const km = keymapSource();
  const rows = km.split(/\n\s*\{\s*keys:/).slice(1);
  const launch = rows.find((r) => /^\s*"⌘⇧N"/.test(r));
  expect(launch).toBeDefined();
  expect(launch).toMatch(/label:\s*["'`][^"'`]*new agent/i);
  expect(launch).toMatch(/\brun:/); // a run is what makes it a ⌘⇧P command
  expect(km).toContain("⌘⇧A");
  expect(km).toContain("openFleetPalette()");
});

test("the README offers no answer, stop or delete keys", () => {
  const readme = readFileSync(join(REPO, "README.md"), "utf8");
  const found = [];
  readme.split("\n").forEach((line, n) => {
    const hit = ["⌥A", "⌥D", "⌥⌫"].find((p) => line.includes(p));
    if (hit) found.push(`README.md:${n + 1}: [${hit}] ${line.trim()}`);
  });
  expect(found).toEqual([]);
  expect(readme).toContain("⌘⇧A");
});
