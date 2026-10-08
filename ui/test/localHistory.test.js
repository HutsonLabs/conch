// Pins the file timeline's pure half (ui/src/localHistory.js): the line diff
// and its unified text (which gitHunks.js must parse back), putting one hunk
// of an older version back, and how entries read in the list.
import { test, expect } from "bun:test";
import {
  splitLines, joinLines, diffLines, unifiedDiff, revertHunk,
  dayLabel, groupByDay, entryTitle, entryMeta, badge, firstPick, megabytes, restoreLanded,
} from "../src/localHistory.js";
import { parseUnifiedDiff } from "../src/gitHunks.js";

/// Apply ops to rebuild both sides — any correct script round-trips.
function sides(ops) {
  return {
    a: ops.filter((o) => o.op !== "add").map((o) => o.line),
    b: ops.filter((o) => o.op !== "del").map((o) => o.line),
  };
}

test("splitLines / joinLines keep the final newline", () => {
  expect(splitLines("a\nb\n")).toEqual({ lines: ["a", "b"], eol: true });
  expect(splitLines("a\nb")).toEqual({ lines: ["a", "b"], eol: false });
  expect(splitLines("")).toEqual({ lines: [], eol: false });
  expect(joinLines(["a", "b"], true)).toBe("a\nb\n");
  expect(joinLines([], true)).toBe("");
});

test("diffLines is a minimal, round-tripping script", () => {
  const a = ["a", "b", "c", "a", "b", "b", "a"];
  const b = ["c", "b", "a", "b", "a", "c"];
  const ops = diffLines(a, b);
  expect(sides(ops)).toEqual({ a, b });
  // Myers' classic example: D = 5.
  expect(ops.filter((o) => o.op !== "eq").length).toBe(5);
  expect(diffLines([], ["x"])).toEqual([{ op: "add", line: "x" }]);
  expect(diffLines(["x"], [])).toEqual([{ op: "del", line: "x" }]);
  expect(diffLines(["x"], ["x"])).toEqual([{ op: "eq", line: "x" }]);
});

test("diffLines survives random edits", () => {
  let seed = 7;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
  for (let round = 0; round < 50; round++) {
    const a = Array.from({ length: rnd(40) }, () => "l" + rnd(6));
    const b = a.slice();
    for (let k = rnd(8); k > 0; k--) {
      if (rnd(2) && b.length) b.splice(rnd(b.length), 1);
      else b.splice(rnd(b.length + 1), 0, "n" + rnd(4));
    }
    expect(sides(diffLines(a, b))).toEqual({ a, b });
  }
});

test("unifiedDiff writes hunks gitHunks parses back", () => {
  const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const mod = old.replace("line 3\n", "line three\n").replace("line 18\n", "");
  const text = unifiedDiff(old, mod, { name: "a.js" });
  expect(text.startsWith("--- a/a.js\n+++ b/a.js\n")).toBe(true);
  const [file] = parseUnifiedDiff(text);
  expect(file.hunks.map((h) => h.header)).toEqual(["@@ -1,6 +1,6 @@", "@@ -15,6 +15,5 @@"]);
  expect(file.hunks[0].lines).toContain("-line 3");
  expect(file.hunks[0].lines).toContain("+line three");
  expect(unifiedDiff(old, old)).toBe("");
  // Close changes share a hunk.
  const near = old.replace("line 5\n", "five\n").replace("line 9\n", "nine\n");
  expect(parseUnifiedDiff(unifiedDiff(old, near))[0].hunks.length).toBe(1);
  // From nothing.
  expect(unifiedDiff("", "x\n")).toContain("@@ -0,0 +1,1 @@\n+x");
});

test("revertHunk puts the old side of one hunk back", () => {
  const old = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const cur = old.replace("line 3\n", "line three\n").replace("line 18\n", "");
  const [file] = parseUnifiedDiff(unifiedDiff(old, cur));
  const first = revertHunk(cur, file.hunks[0]);
  expect(first).toBe(old.replace("line 18\n", ""));
  const second = revertHunk(cur, file.hunks[1]);
  expect(second).toBe(old.replace("line 3\n", "line three\n"));
  // The text moved on (lines added above): found nearby all the same.
  const shifted = "new top\n" + cur;
  expect(revertHunk(shifted, file.hunks[1])).toBe("new top\n" + second);
  // The hunk's lines are gone: nothing to put back onto.
  expect(revertHunk("unrelated\n", file.hunks[0])).toBeNull();
  expect(revertHunk(cur, { header: "nope", lines: [] })).toBeNull();
});

test("days and groups", () => {
  const now = new Date(2026, 9, 7, 12, 0).getTime();
  expect(dayLabel(new Date(2026, 9, 7, 0, 1).getTime(), now)).toBe("Today");
  expect(dayLabel(new Date(2026, 9, 6, 23, 59).getTime(), now)).toBe("Yesterday");
  expect(dayLabel(new Date(2026, 9, 5, 9, 0).getTime(), now)).toBe("Mon 5 Oct");
  expect(dayLabel(new Date(2025, 11, 31, 9, 0).getTime(), now)).toBe("Wed 31 Dec 2025");
  const es = [
    { ts: new Date(2026, 9, 7, 9, 31).getTime() },
    { ts: new Date(2026, 9, 7, 8, 52).getTime() },
    { ts: new Date(2026, 9, 6, 17, 14).getTime() },
  ];
  expect(groupByDay(es, now).map((g) => [g.label, g.entries.length])).toEqual([["Today", 2], ["Yesterday", 1]]);
});

test("entry labels", () => {
  const ts = new Date(2026, 9, 7, 9, 31).getTime();
  const from = new Date(2026, 9, 7, 8, 52).getTime();
  const agent = { ts, origin: "agent", agent: "ag_m1kv38q2h4", turn: 4, summary: "inline the resize observer", added: 12, deleted: 30 };
  expect(entryTitle(agent)).toBe("agent · turn 4 “inline the resize observer”");
  expect(entryMeta(agent)).toBe("09:31 · ag_m1kv38q2h4 · +12 −30");
  expect(badge(agent)).toBe("agent turn 4 · 09:31");
  const saved = { ts: from, origin: "saved", hash: "h1", added: 1, deleted: 1 };
  expect(entryTitle(saved)).toBe("you · saved");
  expect(entryMeta(saved)).toBe("08:52 · +1 −1");
  expect(badge(saved)).toBe("you · 08:52");
  expect(entryTitle({ ts, origin: "external" })).toBe("external change");
  expect(entryMeta({ ts, origin: "external", added: 0, deleted: 0 })).toBe("09:31");
  const all = [saved];
  expect(entryTitle({ ts, origin: "restore", from, hash: "h1" }, all)).toBe("restored the 08:52 version");
  expect(entryTitle({ ts, origin: "restore", from, hash: "h2" }, all)).toBe("restored part of 08:52");
  expect(badge(null)).toBe("current");
});

test("firstPick skips the version the buffer already holds", () => {
  const es = [{ hash: "now" }, { hash: "before" }];
  expect(firstPick(es, true)).toBe(1);
  expect(firstPick(es, false)).toBe(0);
  expect(firstPick([{ hash: "now" }], true)).toBe(0);
  expect(firstPick([], true)).toBe(-1);
});

test("megabytes", () => {
  expect(megabytes(214 * 1024 * 1024)).toBe("214 MB");
  expect(megabytes(1.5 * 1024 * 1024)).toBe("1.5 MB");
  expect(megabytes(0)).toBe("0.0 MB");
});

test("restoreLanded: the re-read list starts with the announced restore", () => {
  const h = "a".repeat(64);
  const restore = { ts: 9, hash: h, origin: "restore", from: 5 };
  expect(restoreLanded([restore, { ts: 1, hash: "b", origin: "saved" }], { pending: true, hash: h }, 5)).toBe(true);
  // The save never landed (a conflict, a held remote save): no entry for it.
  expect(restoreLanded([{ ts: 1, hash: "b", origin: "saved" }], { pending: true, hash: h }, 5)).toBe(false);
  expect(restoreLanded([], { pending: true, hash: h }, 5)).toBe(false);
  // A save of the same text that wasn't the restore, or another restore.
  expect(restoreLanded([{ ...restore, origin: "saved" }], { hash: h }, 5)).toBe(false);
  expect(restoreLanded([{ ...restore, from: 4 }], { hash: h }, 5)).toBe(false);
  // Nothing announced (history off): nothing to check.
  expect(restoreLanded([], null, 5)).toBe(true);
});
