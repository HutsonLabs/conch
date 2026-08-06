// Pins the pure rewind logic (ui/src/rewindProto.js) against the
// checkpoints/rewind wire contract (docs/claude-2.1.223-protocol-notes.md §5):
// the dry-run summary the confirm card shows, the client-side transcript cut
// for fork-and-rewind, and the echo→bubble matcher that turns a rendered user
// row into a rewind target.
import { test, expect } from "bun:test";
import {
  rewindSummary,
  fileList,
  messageExcerpt,
  truncateIndex,
  matchEcho,
  parseCommandEcho,
} from "../src/rewindProto.js";

// --- dry-run summary ---------------------------------------------------------

test("summary reads 'N lines will be removed and M added across K files'", () => {
  const s = rewindSummary({
    canRewind: true,
    filesChanged: ["a.js", "b.js", "c.js"],
    insertions: 12,
    deletions: 34,
  });
  expect(s.ok).toBe(true);
  expect(s.text).toBe("34 lines will be removed and 12 added across 3 files");
});

test("singulars, and skipped symlinks get a parenthetical", () => {
  const s = rewindSummary({
    canRewind: true,
    filesChanged: ["a.js"],
    insertions: 0,
    deletions: 1,
    skippedLinks: ["ln"],
  });
  expect(s.text).toBe("1 line will be removed and 0 added across 1 file (1 symlink skipped)");
});

test("canRewind:false without an error is the nothing-to-rewind state", () => {
  const s = rewindSummary({ canRewind: false });
  expect(s.ok).toBe(false);
  expect(s.text).toContain("Nothing to rewind");
});

test("canRewind:false with an error surfaces it", () => {
  const s = rewindSummary({ canRewind: false, error: "no checkpoint for message" });
  expect(s.ok).toBe(false);
  expect(s.text).toBe("Cannot rewind — no checkpoint for message");
});

test("a missing/garbled response is treated as not rewindable, never a throw", () => {
  expect(rewindSummary(null).ok).toBe(false);
  expect(rewindSummary({}).ok).toBe(false);
});

test("canRewind with zero changes still confirms (fork-only rewinds)", () => {
  const s = rewindSummary({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 });
  expect(s.ok).toBe(true);
  expect(s.text).toContain("No tracked file changes");
});

test("fileList normalizes both bare paths and {path} objects", () => {
  expect(fileList({ filesChanged: ["a.js", { path: "b.js" }, { file_path: "c.js" }] }))
    .toEqual(["a.js", "b.js", "c.js"]);
  expect(fileList({})).toEqual([]);
});

// --- sys-line excerpt --------------------------------------------------------

test("messageExcerpt collapses whitespace and ellipsizes", () => {
  expect(messageExcerpt("fix the   login\n\nbug")).toBe("fix the login bug");
  const long = "x".repeat(80);
  expect(messageExcerpt(long).endsWith("…")).toBe(true);
  expect(messageExcerpt(long).length).toBeLessThanOrEqual(49);
});

// --- fork-and-rewind transcript cut ------------------------------------------

const recs = [
  { role: "user", content: "one", uuid: "u1" },
  { role: "assistant", content: [], uuid: "a1" },
  { role: "user", content: "two", uuid: "u2" },
  { role: "assistant", content: [], uuid: "a2" },
];

test("truncateIndex finds the rewound-to record (display stops before it)", () => {
  expect(truncateIndex(recs, "u2")).toBe(2);
});

test("truncateIndex is -1 when the tail cap lost the target (render everything)", () => {
  expect(truncateIndex(recs, "u9")).toBe(-1);
  expect(truncateIndex(recs, null)).toBe(-1);
  expect(truncateIndex(null, "u1")).toBe(-1);
});

// --- echo → bubble matching --------------------------------------------------

// The matcher runs on {el, text} rows; a bare object stands in for the DOM
// element (isConnected undefined reads as still-attached).
const row = (text, connected = true) => ({ el: { isConnected: connected, text }, text });

test("an echo binds the first pending row with the same text, consuming it", () => {
  const pending = [row("hello"), row("world")];
  expect(matchEcho(pending, "hello").text).toBe("hello");
  expect(pending.length).toBe(1);
  expect(matchEcho(pending, "world").text).toBe("world");
  expect(pending.length).toBe(0);
});

test("CLI-minted user frames (skill injections, interrupts) steal no bubble", () => {
  const pending = [row("do the thing")];
  expect(matchEcho(pending, "[Request interrupted by user]")).toBeNull();
  expect(matchEcho(pending, "Base directory for this skill: …")).toBeNull();
  expect(pending.length).toBe(1); // the real echo can still bind later
});

test("cancelled/cleared rows (left the DOM) are skipped, stale earlier rows dropped", () => {
  const pending = [row("gone", false), row("kept")];
  expect(matchEcho(pending, "kept").text).toBe("kept");
  expect(pending.length).toBe(0);
});

test("duplicate texts bind FIFO — echoes arrive in delivery order", () => {
  const a = row("same");
  const b = row("same");
  const pending = [a, b];
  expect(matchEcho(pending, "same")).toBe(a.el);
  expect(matchEcho(pending, "same")).toBe(b.el);
});

test("whitespace-normalized comparison, and empty echoes never match", () => {
  const pending = [row("  hi  ")];
  expect(matchEcho(pending, "hi").text).toBe("  hi  ");
  expect(matchEcho([row("")], "")).toBeNull();
});

// --- slash-command pills ------------------------------------------------------
// A typed slash command echoes back as wire tags, never as the typed text —
// matchEcho must normalize through parseCommandEcho or pills never become
// rewind targets.

const cmdEcho = (name, args = "") =>
  `<command-name>${name}</command-name><command-args>${args}</command-args>`;

test("parseCommandEcho reduces the wire tags to '<name> <args>'", () => {
  expect(parseCommandEcho(cmdEcho("/context"))).toBe("/context");
  expect(parseCommandEcho(cmdEcho("/review", "123"))).toBe("/review 123");
  expect(parseCommandEcho(cmdEcho(" /compact \n", " keep notes "))).toBe("/compact keep notes");
  expect(parseCommandEcho("plain prompt")).toBeNull();
  expect(parseCommandEcho(null)).toBeNull();
});

test("a command echo binds the typed pill", () => {
  const pending = [row("/context")];
  expect(matchEcho(pending, cmdEcho("/context")).text).toBe("/context");
  expect(pending.length).toBe(0);
});

test("args match with whitespace collapsed (the CLI retrims them)", () => {
  const pending = [row("/review   123")];
  expect(matchEcho(pending, cmdEcho("/review", "123")).text).toBe("/review   123");
});

test("FIFO order holds with mixed prompts and pills", () => {
  const prompt = row("fix the bug");
  const pill = row("/compact");
  const pending = [prompt, pill];
  expect(matchEcho(pending, "fix the bug")).toBe(prompt.el);
  expect(matchEcho(pending, cmdEcho("/compact"))).toBe(pill.el);
  expect(pending.length).toBe(0);
});

test("a CLI-minted command frame steals no binding", () => {
  // A skill injection the user never typed: nothing pending matches it, and
  // the real prompt's row stays bindable.
  const pending = [row("do the thing")];
  expect(matchEcho(pending, cmdEcho("/some-skill", "auto-invoked"))).toBeNull();
  expect(pending.length).toBe(1);
});

test("a command echo never binds a prose row, or vice versa", () => {
  // "/context" typed as prose can't exist (the composer pills anything
  // slash-led), but a prose row must not satisfy a differently-shaped echo.
  const pending = [row("context")];
  expect(matchEcho(pending, cmdEcho("/context"))).toBeNull();
  expect(matchEcho(pending, "context")).not.toBeNull();
});
