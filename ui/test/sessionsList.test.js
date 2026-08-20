// Pins the sessions-drawer logic (ui/src/sessionsList.js): the filter is a
// case-insensitive substring over title/cwd/id and never a regex, grouping is
// by cwd with most-recent-first ordering at both levels, and the keyboard
// highlight clamps at the list's ends instead of wrapping.
import { test, expect } from "bun:test";
import {
  matchesFilter,
  filterSessions,
  filterAgents,
  groupSessions,
  projectName,
  moveHighlight,
  externalSessions,
  filterExternal,
  externalStateMeta,
} from "../src/sessionsList.js";

const S = (id, title, cwd, mtime) => ({ id, title, cwd, mtime });

// --- matchesFilter ---------------------------------------------------------

test("empty or whitespace query matches everything", () => {
  expect(matchesFilter("", ["a"])).toBe(true);
  expect(matchesFilter("   ", ["a"])).toBe(true);
  expect(matchesFilter(null, ["a"])).toBe(true);
  expect(matchesFilter(undefined, [])).toBe(true);
});

test("substring match is case-insensitive across all fields", () => {
  expect(matchesFilter("REPO", ["Fix the bug", "/Users/x/repos/term.hut"])).toBe(true);
  expect(matchesFilter("fix", ["Fix the bug", "/tmp"])).toBe(true);
  expect(matchesFilter("zzz", ["Fix the bug", "/tmp"])).toBe(false);
});

test("null fields are skipped, not matched or thrown on", () => {
  expect(matchesFilter("x", [null, undefined, "axb"])).toBe(true);
  expect(matchesFilter("x", [null, undefined])).toBe(false);
});

test("query is a literal substring, not a regex", () => {
  expect(matchesFilter("a.c", ["abc"])).toBe(false);
  expect(matchesFilter("a.c", ["xa.cy"])).toBe(true);
});

// --- filterSessions / filterAgents ----------------------------------------

test("filterSessions matches title, cwd, and id", () => {
  const list = [
    S("abc-123", "Fix parser", "/home/u/proj-one", 10),
    S("def-456", "Write docs", "/home/u/proj-two", 20),
  ];
  expect(filterSessions(list, "parser").map((s) => s.id)).toEqual(["abc-123"]);
  expect(filterSessions(list, "proj-two").map((s) => s.id)).toEqual(["def-456"]);
  expect(filterSessions(list, "def-4").map((s) => s.id)).toEqual(["def-456"]);
  expect(filterSessions(list, "").length).toBe(2);
  expect(filterSessions(list, "nope").length).toBe(0);
});

test("filterAgents matches label, cwd, agent id, and session id", () => {
  const agents = [
    { id: "ag_1", meta: { label: "release build", cwd: "/r/one", session_id: "s-11" } },
    { id: "ag_2", meta: { cwd: "/r/two" } },
    { id: "ag_3" }, // no meta at all — must not throw
  ];
  expect(filterAgents(agents, "release").map((a) => a.id)).toEqual(["ag_1"]);
  expect(filterAgents(agents, "/r/two").map((a) => a.id)).toEqual(["ag_2"]);
  expect(filterAgents(agents, "s-11").map((a) => a.id)).toEqual(["ag_1"]);
  expect(filterAgents(agents, "ag_3").map((a) => a.id)).toEqual(["ag_3"]);
  expect(filterAgents(agents, "").length).toBe(3);
});

// --- groupSessions ---------------------------------------------------------

test("groups by cwd, most-recent group first, newest session first inside", () => {
  const groups = groupSessions([
    S("a", "t", "/u/alpha", 5),
    S("b", "t", "/u/beta", 30),
    S("c", "t", "/u/alpha", 50),
    S("d", "t", "/u/beta", 10),
  ]);
  expect(groups.map((g) => g.cwd)).toEqual(["/u/alpha", "/u/beta"]);
  expect(groups[0].mtime).toBe(50);
  expect(groups[0].sessions.map((s) => s.id)).toEqual(["c", "a"]);
  expect(groups[1].sessions.map((s) => s.id)).toEqual(["b", "d"]);
});

test("group name is the cwd basename; missing cwd lands under ?", () => {
  const groups = groupSessions([
    S("a", "t", "/Users/x/repos/term.hut", 2),
    S("b", "t", null, 1),
  ]);
  expect(groups[0].name).toBe("term.hut");
  expect(groups[1].cwd).toBe("");
  expect(groups[1].name).toBe("?");
});

test("projectName handles trailing slashes and empties", () => {
  expect(projectName("/a/b/c")).toBe("c");
  expect(projectName("/a/b/c/")).toBe("c");
  expect(projectName("")).toBe("?");
  expect(projectName(null)).toBe("?");
});

test("groupSessions of an empty list is an empty list", () => {
  expect(groupSessions([])).toEqual([]);
});

test("sessions missing mtime sort last within their group", () => {
  const groups = groupSessions([S("a", "t", "/p", undefined), S("b", "t", "/p", 7)]);
  expect(groups[0].sessions.map((s) => s.id)).toEqual(["b", "a"]);
});

// --- moveHighlight ---------------------------------------------------------

test("first press lands on an end: down → first row, up → last row", () => {
  expect(moveHighlight(-1, 1, 5)).toBe(0);
  expect(moveHighlight(-1, -1, 5)).toBe(4);
});

test("movement clamps at both ends instead of wrapping", () => {
  expect(moveHighlight(0, -1, 5)).toBe(0);
  expect(moveHighlight(4, 1, 5)).toBe(4);
  expect(moveHighlight(2, 1, 5)).toBe(3);
  expect(moveHighlight(2, -1, 5)).toBe(1);
});

test("no rows means no highlight, and a stale index clamps into range", () => {
  expect(moveHighlight(3, 1, 0)).toBe(-1);
  expect(moveHighlight(9, 1, 4)).toBe(3); // list shrank under the filter
});

// --- externalSessions / filterExternal --------------------------------------
// Registry merge for the "other sessions on this host" group: rows the CLI's
// agents registry reports that term.hut doesn't already own.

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

test("filterExternal matches name, cwd and session id, case-insensitively", () => {
  const rows = [R(1, "s-abc", "Fix login", 0, "/Users/x/repos/app")];
  expect(filterExternal(rows, "LOGIN")).toHaveLength(1);
  expect(filterExternal(rows, "repos/app")).toHaveLength(1);
  expect(filterExternal(rows, "s-abc")).toHaveLength(1);
  expect(filterExternal(rows, "zzz")).toHaveLength(0);
  expect(filterExternal(rows, "")).toHaveLength(1);
});

// --- externalStateMeta -------------------------------------------------------
// The 2.1.237 registry's optional status/state fields, mapped to the drawer
// row's badge and status word. Absence must reproduce the pre-status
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
