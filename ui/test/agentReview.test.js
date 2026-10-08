// Pins the agent change review's pure half (ui/src/agentReview.js): hunks
// with their line numbers, per-line turn attribution through a chain of
// local-history versions, which versions to read, grouping by turn, the
// reviewed state and its list rows, and which of git's hunks Stage applies.
import { test, expect } from "bun:test";
import {
  diffHunks, lineProvenance, hunkTurn, planChain, turnsOf, groupByTurn, turnLabel, hunkExcerpt,
  hunkKey, fnv, reviewState, decide, noteUndone, fileStatus, listRows, progress, pruneState,
  newRange, overlappingGitHunks, stepTo, hunkStat, NO_TURN, MAX_CHAIN, UNATTRIBUTED, attribution,
} from "../src/agentReview.js";
import { revertHunk } from "../src/localHistory.js";
import { parseUnifiedDiff, buildHunkPatch } from "../src/gitHunks.js";

const lines = (n, f = (i) => `line ${i + 1}`) => Array.from({ length: n }, (_, i) => f(i)).join("\n") + "\n";

test("diffHunks numbers both sides and reverts through localHistory's revertHunk", () => {
  const old = lines(20);
  const mod = old.replace("line 3\n", "line three\n").replace("line 18\n", "");
  const hunks = diffHunks(old, mod);
  expect(hunks.map((h) => h.header)).toEqual(["@@ -1,6 +1,6 @@", "@@ -15,6 +15,5 @@"]);
  const [h] = hunks;
  expect(h.lines).toContain("-line 3");
  expect(h.lines).toContain("+line three");
  const del = h.rows.find((r) => r.kind === "del");
  const add = h.rows.find((r) => r.kind === "add");
  expect([del.o, del.n, add.o, add.n]).toEqual([2, null, null, 2]);
  expect(hunkStat(h)).toEqual({ added: 1, deleted: 1 });
  // Undo is the hunk's reverse: the second change stays, the first goes.
  expect(revertHunk(mod, h)).toBe(old.replace("line 18\n", ""));
});

test("diffHunks: a new file is one all-add hunk, a deleted one all-delete, equal is none", () => {
  expect(diffHunks("", "a\nb\n").map((h) => h.header)).toEqual(["@@ -0,0 +1,2 @@"]);
  expect(diffHunks("a\nb\n", "").map((h) => h.header)).toEqual(["@@ -1,2 +0,0 @@"]);
  expect(diffHunks("same\n", "same\n")).toEqual([]);
  // The hunk text is a patch git can parse back.
  const [file] = parseUnifiedDiff(["--- a/x", "+++ b/x", ...diffHunks("a\n", "b\n").flatMap((h) => [h.header, ...h.lines])].join("\n"));
  expect(file.hunks[0].lines).toEqual(["-a", "+b"]);
});

test("lineProvenance traces each line to the step that added or removed it", () => {
  const prov = lineProvenance([
    { text: "a\nb\nc\n" },
    { text: "a\nB\nc\n", tag: 1 }, // turn 1 rewrites b
    { text: "a\nB\nc\nd\n", tag: 2 }, // turn 2 appends d
    { text: "a\nB\nd\n", tag: null }, // someone else drops c
  ]);
  expect(prov.born).toEqual([undefined, 1, 2]);
  expect(prov.removed).toEqual([undefined, 1, null]);
});

test("hunkTurn: the latest turn among a hunk's changed lines; none credited is NO_TURN", () => {
  const base = lines(30);
  const v1 = base.replace("line 2\n", "two\n");
  const v2 = v1.replace("line 4\n", "four\n").replace("line 25\n", "twenty-five\n");
  const now = v2.replace("line 28\n", "twenty-eight\n"); // after the last recorded version
  const prov = lineProvenance([{ text: base }, { text: v1, tag: 1 }, { text: v2, tag: 3 }, { text: now, tag: null }]);
  const hunks = diffHunks(base, now);
  expect(hunks.length).toBe(2);
  expect(hunkTurn(hunks[0], prov)).toBe(3); // lines 2 (turn 1) and 4 (turn 3) share a hunk
  expect(hunkTurn(hunks[1], prov)).toBe(3); // 25 is turn 3's; 28 is nobody's
  const lone = lineProvenance([{ text: base }, { text: base.replace("line 28\n", "x\n"), tag: null }]);
  expect(hunkTurn(diffHunks(base, base.replace("line 28\n", "x\n"))[0], lone)).toBe(NO_TURN);
});

const E = (ts, origin, extra = {}) => ({ ts, origin, hash: `h${ts}`, ...extra });

test("planChain: the version before the agent's first is the base; steps per turn run", () => {
  const entries = [
    E(1, "saved"),
    E(5, "agent", { agent: "ag", turn: 1 }),
    E(6, "agent", { agent: "ag", turn: 1 }),
    E(7, "saved"),
    E(8, "agent", { agent: "ag", turn: 2 }),
  ].reverse(); // history_list answers newest first
  const p = planChain(entries, "ag", 0);
  expect(p.mine).toBe(true);
  expect(p.base).toEqual({ hash: "h1" });
  expect(p.steps).toEqual([{ hash: "h6", turn: 1 }, { hash: "h7", turn: null }, { hash: "h8", turn: 2 }]);
  // The agent's first version with nothing before it: HEAD stands in.
  expect(planChain([E(5, "agent", { agent: "ag", turn: 1 })], "ag").base).toBeNull();
});

test("planChain: without the agent's versions, a later save or another agent makes it foreign", () => {
  expect(planChain([], "ag", 100)).toEqual({ mine: false, foreign: false, base: null, steps: [] });
  expect(planChain([E(50, "saved")], "ag", 100).foreign).toBe(false); // before the agent started
  expect(planChain([E(150, "saved")], "ag", 100).foreign).toBe(true);
  expect(planChain([E(150, "agent", { agent: "other", turn: 1 })], "ag", 100).foreign).toBe(true);
  // An uncredited change on disk may be the agent's own, made unwatched.
  expect(planChain([E(150, "external")], "ag", 100).foreign).toBe(false);
});

test("planChain caps the chain, folding the oldest steps into one", () => {
  const entries = Array.from({ length: MAX_CHAIN + 10 }, (_, i) => E(i + 1, "agent", { agent: "ag", turn: i + 1 }));
  const p = planChain(entries, "ag");
  expect(p.steps.length).toBe(MAX_CHAIN);
  expect(p.steps.at(-1)).toEqual({ hash: `h${MAX_CHAIN + 10}`, turn: MAX_CHAIN + 10 });
  expect(p.steps[0]).toEqual({ hash: "h11", turn: 11 });
});

test("turnsOf: each turn's first time and latest words, across files", () => {
  const t = turnsOf([
    [E(10, "agent", { agent: "ag", turn: 1, summary: "read the code" }), E(30, "agent", { agent: "ag", turn: 2, summary: "first" })],
    [E(40, "agent", { agent: "ag", turn: 2, summary: "clamp split ratios" }), E(5, "agent", { agent: "x", turn: 9 })],
  ], "ag");
  expect([...t.keys()].sort()).toEqual([1, 2]);
  expect(t.get(2)).toMatchObject({ ts: 30, summary: "clamp split ratios" });
  expect(turnLabel(2, t.get(2))).toMatch(/^Turn 2 · \d\d:\d\d · “clamp split ratios”$/);
  expect(turnLabel(NO_TURN)).toBe("No recorded turn");
});

const H = (turn, key) => ({ turn, key, rows: [{ kind: "add" }], lines: ["+x"] });

test("groupByTurn: newest turn first, no-turn last, a file under each turn it spans", () => {
  const g = groupByTurn([
    { path: "a.js", hunks: [H(1, "a1"), H(3, "a3")] },
    { path: "b.js", hunks: [H(NO_TURN, "b0")] },
    { path: "c.js", hunks: [H(3, "c3")] },
  ]);
  expect(g.map((x) => x.turn)).toEqual([3, 1, NO_TURN]);
  expect(g[0].files.map((f) => [f.path, f.hunks.map((h) => h.key)])).toEqual([["a.js", ["a3"]], ["c.js", ["c3"]]]);
  expect(g[1].files.map((f) => f.path)).toEqual(["a.js"]);
});

test("groupByTurn / listRows: the unattributed group comes after no-turn, labelled read-only", () => {
  const g = groupByTurn([
    { path: "u.js", hunks: [H(UNATTRIBUTED, "u")] },
    { path: "b.js", hunks: [H(NO_TURN, "b0")] },
    { path: "a.js", hunks: [H(2, "a2")] },
  ]);
  expect(g.map((x) => x.turn)).toEqual([2, NO_TURN, UNATTRIBUTED]);
  expect(g[2].label).toBe("Not attributed to this agent · read-only");
  const state = noteUndone(reviewState(null), "gone.js", 1);
  expect(listRows(g, state).map((x) => x.turn)).toEqual([2, 1, NO_TURN, UNATTRIBUTED]);
});

test("attribution: the agent's own versions, else positive evidence, never a guess", () => {
  const started = 10_000;
  const mine = { mine: true, base: { hash: "pre" } };
  const notMine = { mine: false, base: null };
  // The agent's versions: its file, from the version before its first.
  expect(attribution([], mine, { startedMs: started })).toEqual({ attributed: true, baseHash: "pre" });
  // No history, nothing dates the change after the agent started: not its.
  expect(attribution([], notMine, { startedMs: started, status: "modified", mtime: 5_000 }).attributed).toBe(false);
  expect(attribution([], notMine, { startedMs: started, status: "modified" }).attributed).toBe(false);
  // No start time: nothing is attributed on mtime alone.
  expect(attribution([], notMine, { status: "modified", mtime: 50_000 }).attributed).toBe(false);
  // Changed since the start, HEAD the base.
  expect(attribution([], notMine, { startedMs: started, status: "modified", mtime: 20_000 }))
    .toEqual({ attributed: true, baseHash: null });
  // An untracked file born before the agent (the user's), touched since: not its.
  expect(attribution([], notMine, { startedMs: started, status: "untracked", mtime: 20_000, btime: 1_000 }).attributed)
    .toBe(false);
  // …born after: its creation.
  expect(attribution([], notMine, { startedMs: started, status: "untracked", mtime: 20_000, btime: 12_000 }).attributed)
    .toBe(true);
  // A version from before the start is the base, so the user's earlier
  // edits stay out of the diff; a change seen since is the evidence.
  const entries = [
    { ts: 2_000, hash: "old", origin: "saved" },
    { ts: 4_000, hash: "pre", origin: "saved" },
    { ts: 15_000, hash: "now", origin: "external" },
  ];
  expect(attribution(entries, notMine, { startedMs: started, status: "untracked" }))
    .toEqual({ attributed: true, baseHash: "pre" });
  // Only older versions, nothing since: not its, but diffed from the latest.
  expect(attribution(entries.slice(0, 2), notMine, { startedMs: started, status: "modified", mtime: 4_000 }))
    .toEqual({ attributed: false, baseHash: "pre" });
});

test("hunkExcerpt: one read-only excerpt, +/− line classes, word marks on paired lines", () => {
  const [h] = diffHunks("const x = round(a);\n", "const x = round(clamp(a));\n");
  const ex = hunkExcerpt(h, { hunk: h });
  expect(ex.text).toBe("const x = round(a);\nconst x = round(clamp(a));");
  expect(ex.readOnly).toBe(true);
  expect(ex.lineClasses).toEqual([{ line: 0, class: "cm-rv-del" }, { line: 1, class: "cm-rv-add" }]);
  const added = ex.marks.filter((m) => m.class === "cm-rv-wadd").map((m) => ex.text.slice(m.from, m.to));
  expect(added.join("")).toContain("clamp");
});

test("hunk keys follow content, not position", () => {
  const [a] = diffHunks("x\n", "y\n");
  const [b] = diffHunks("pad\npad\npad\npad\npad\npad\npad\nx\n", "pad\npad\npad\npad\npad\npad\npad\ny\n");
  expect(fnv("abc")).toMatch(/^[0-9a-f]{8}$/);
  expect(hunkKey("f", a)).not.toBe(hunkKey("g", a));
  expect(hunkKey("f", a)).toBe(hunkKey("f", { ...a, header: "@@ -9,1 +9,1 @@" }));
  expect(hunkKey("f", a)).not.toBe(hunkKey("f", b)); // different context is a different hunk
});

test("the reviewed state: verdicts, undone files, list rows and progress", () => {
  const st = reviewState(null);
  const groups = [
    { turn: 2, label: "Turn 2", files: [{ path: "a.js", hunks: [H(2, "a1"), H(2, "a2")] }, { path: "b.js", hunks: [H(2, "b1")] }] },
    { turn: 1, label: "Turn 1", files: [{ path: "c.js", hunks: [H(1, "c1")] }] },
  ];
  expect(progress(listRows(groups, st)).text).toBe("0 of 3 reviewed");
  decide(st, ["a1"], "kept");
  expect(fileStatus(st, "a.js", ["a1", "a2"], 2)).toBe("partial");
  decide(st, ["a2"], "staged");
  expect(fileStatus(st, "a.js", ["a1", "a2"], 2)).toBe("reviewed");
  decide(st, ["b1"], "kept");
  expect(fileStatus(st, "b.js", ["b1"], 2)).toBe("kept");
  // c.js was undone outright: it leaves the diff but stays in the list.
  // a.js had something undone under turn 1 — not its turn 2 row.
  noteUndone(st, "c.js", 1);
  noteUndone(st, "gone.md", 1);
  noteUndone(st, "a.js", 1);
  const rows = listRows([groups[0]], st);
  expect(rows.map((g) => [g.turn, g.files.map((f) => `${f.path}:${f.status}`)])).toEqual([
    [2, ["a.js:reviewed", "b.js:kept"]],
    [1, ["c.js:undone", "gone.md:undone", "a.js:undone"]],
  ]);
  expect(progress(rows).text).toBe("5 of 5 reviewed");
  // Survives a round trip through JSON (localStorage).
  const back = reviewState(JSON.parse(JSON.stringify(st)));
  expect(back).toEqual(st);
  pruneState(back, ["a1"]);
  expect(Object.keys(back.hunks)).toEqual(["a1"]);
});

test("Stage applies git's hunks that overlap ours on the work tree side", () => {
  const index = lines(40);
  const work = index.replace("line 5\n", "five\n").replace("line 30\n", "thirty\n");
  // Our base is older than the index: it also lacks line 6's earlier edit.
  const ours = diffHunks(index.replace("line 6\n", "six-old\n"), work);
  const gitText = ["diff --git a/f b/f", "--- a/f", "+++ b/f", ...diffHunks(index, work).flatMap((h) => [h.header, ...h.lines])].join("\n");
  const gitFile = parseUnifiedDiff(gitText)[0];
  expect(gitFile.hunks.length).toBe(2);
  const hit = overlappingGitHunks(ours[0], gitFile);
  expect(hit.map((h) => h.header)).toEqual([gitFile.hunks[0].header]);
  expect(buildHunkPatch(gitFile, hit[0])).toContain("+five");
  expect(overlappingGitHunks(ours[1], gitFile).map((h) => h.header)).toEqual([gitFile.hunks[1].header]);
  expect(overlappingGitHunks(ours[0], null)).toEqual([]);
  expect(newRange("@@ -3,2 +4,0 @@")).toEqual({ from: 4, to: 4 });
  expect(newRange("@@ -3 +4 @@")).toEqual({ from: 4, to: 4 });
  expect(newRange("nope")).toBeNull();
});

test("stepTo walks hunk starts and wraps", () => {
  const s = [0, 10, 20];
  expect(stepTo(s, 0, 1)).toBe(10);
  expect(stepTo(s, 15, 1)).toBe(20);
  expect(stepTo(s, 20, 1)).toBe(0);
  expect(stepTo(s, 15, -1)).toBe(10);
  expect(stepTo(s, 0, -1)).toBe(20);
  expect(stepTo([], 0, 1)).toBe(-1);
});
