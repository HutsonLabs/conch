// Pins ui/src/sessionsList.js: which rows of the CLI's own agents registry the
// fleet shows as sessions it only watches, and how one of them reads.
import { test, expect } from "bun:test";
import { externalSessions, externalStateMeta } from "../src/sessionsList.js";

// --- externalSessions --------------------------------------------------------
// Registry merge: rows the CLI's agents registry reports that term.hut doesn't
// already own.

const R = (pid, sessionId, name, startedAt = 0, cwd = "/w") => ({
  pid, cwd, kind: "interactive", startedAt, sessionId, name,
});

test("non-array registry (Err from an old CLI) yields no external rows", () => {
  expect(externalSessions(null, { sessionIds: [], pids: [] })).toEqual([]);
  expect(externalSessions(undefined, {})).toEqual([]);
  expect(externalSessions("boom", {})).toEqual([]);
  expect(externalSessions([], {})).toEqual([]);
});

test("rows matching a known sessionId or a known pid are ours, not external", () => {
  const reg = [R(11, "s-mine", "mine"), R(22, "s-other", "other"), R(33, "s-agent", "agent")];
  const out = externalSessions(reg, { sessionIds: ["s-mine"], pids: [33] });
  expect(out.map((r) => r.sessionId)).toEqual(["s-other"]);
});

test("null/undefined known ids never match anything, and junk rows drop", () => {
  const reg = [R(1, "s1", "a"), null, "x", R(2, "s2", "b")];
  const out = externalSessions(reg, { sessionIds: [null, undefined], pids: [undefined] });
  expect(out.map((r) => r.sessionId)).toEqual(["s1", "s2"]);
});

test("rows without a sessionId are kept (unmatchable, better shown than hidden)", () => {
  const reg = [R(1, null, "anon")];
  const out = externalSessions(reg, { sessionIds: ["s-x"], pids: [] });
  expect(out).toHaveLength(1);
});

test("external rows sort newest-started first", () => {
  const out = externalSessions([R(1, "a", "a", 100), R(2, "b", "b", 300), R(3, "c", "c")], {});
  expect(out.map((r) => r.sessionId)).toEqual(["b", "a", "c"]);
});

// --- externalStateMeta -------------------------------------------------------
// The 2.1.237 registry's optional status/state fields, mapped to the row's
// badge and status word. Absence must reproduce the pre-status
// rendering exactly (green dot, no word) — that's what an old CLI's rows
// looked like, and it is still all we know about them.

test("a busy row gets the working badge and its state as the word", () => {
  expect(externalStateMeta({ status: "busy", state: "working" }))
    .toEqual({ cls: "abadge-working", word: "working" });
  expect(externalStateMeta({ status: "busy" }))
    .toEqual({ cls: "abadge-working", word: "busy" });
});

test("an idle row gets the idle badge; state never overrides idleness", () => {
  expect(externalStateMeta({ status: "idle", state: "working" }))
    .toEqual({ cls: "abadge-idle", word: "idle" });
});

test("no status (pre-2.1.237 registry) keeps the old green-dot-no-word look", () => {
  expect(externalStateMeta({})).toEqual({ cls: "abadge-working", word: "" });
  expect(externalStateMeta(null)).toEqual({ cls: "abadge-working", word: "" });
  expect(externalStateMeta({ status: 7, state: ["x"] }))
    .toEqual({ cls: "abadge-working", word: "" });
});

// --- dead rows ---------------------------------------------------------------
// claude_agents_registry stamps `live` from the row's pid. The registry keeps
// a row for any session that didn't shut down cleanly, and these rows are
// watch-only — no agent dir, no verbs — so a crashed session used to sit in
// the fleet reading `working` with no way to clear it.

test("a row the backend probed and found dead is pruned", () => {
  const reg = [{ ...R(1, "s1", "alive"), live: true }, { ...R(2, "s2", "gone"), live: false }];
  expect(externalSessions(reg, {}).map((r) => r.sessionId)).toEqual(["s1"]);
});

test("only an explicit false prunes — an unstamped row is not evidence of death", () => {
  // A CLI too old to report a pid gets no stamp at all; silence must not read
  // as "dead" and hide a live session from its own dashboard.
  const reg = [R(1, "s1", "unstamped"), { ...R(2, "s2", "null"), live: null }];
  expect(externalSessions(reg, {}).map((r) => r.sessionId)).toEqual(["s1", "s2"]);
});
