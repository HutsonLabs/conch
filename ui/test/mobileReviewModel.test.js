// The iPhone's Review summary and file list, pure (ui/src/mobileReviewModel.js;
// design/iphone/review.html A, A′). Pinned: the summary (state, time, what the
// agent said with its last sentence apart, runtime · branch · server · turns,
// the totals and their five-block bar), the file rows (letter, turn, +/−, the
// one VoiceOver sentence), the files' order, the commits and their filter,
// and the "not this agent's" group that is never counted in the totals.
import { test, expect, describe } from "bun:test";
import {
  STAT_BLOCKS, statBlocks, letterOf, splitPath, compactAgo, agoText, saidParts, parseDiffStat,
  ownerOf, startOf, fileRow, fileLabel, commitRow, reviewModel, filterFiles, routeTitle,
} from "../src/mobileReviewModel.js";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 18, 9, 41);

// Review A's files, as the loader hands them over (mockup order is the
// commits' order, oldest first; then size).
const FILES = [
  { path: "docs/mobile.md", status: "modified", added: 3, deleted: 1, turn: 3, commits: ["0c91e5a"], mine: true },
  { path: "ui/test/mobileTyping.test.js", status: "added", added: 58, deleted: 0, turn: 3, commits: ["7be20d4"], mine: true },
  { path: "ui/src/mobileUi.js", status: "modified", added: 4, deleted: 2, turn: 1, commits: ["a1f3c9e"], mine: true },
  { path: "ui/mobile.css", status: "modified", added: 7, deleted: 2, turn: 2, commits: ["a1f3c9e"], mine: true },
  { path: "ui/src/mobileTyping.js", status: "modified", added: 17, deleted: 3, turn: 2, commits: ["a1f3c9e"], mine: true },
  { path: "ui/src/keyRow.js", status: "modified", added: 2, deleted: 2, turn: 0, commits: [], uncommitted: true, mine: false,
    who: "you, in the editor", at: "09:40" },
];
const COMMITS = [
  { hash: "a1f3c9e00", shortHash: "a1f3c9e", subject: "fix(mobile): key row holds its place when the keyboard docks", dateMs: NOW - 22 * MIN,
    files: ["ui/src/mobileTyping.js", "ui/mobile.css", "ui/src/mobileUi.js"] },
  { hash: "7be20d400", shortHash: "7be20d4", subject: "test(mobile): dock and undock in two steps", dateMs: NOW - 19 * MIN,
    files: ["ui/test/mobileTyping.test.js"] },
  { hash: "0c91e5a00", shortHash: "0c91e5a", subject: "docs(mobile): note the two-step dock", dateMs: NOW - 18 * MIN,
    files: ["docs/mobile.md"] },
];
for (const f of FILES) f.commits = f.commits.map((s) => COMMITS.find((c) => c.shortHash === s).hash);

const INPUT = {
  agent: {
    runtime: "claude", project: "term.hut", server: "studio", branch: "keyrow-dock", status: "done",
    mtimeMs: NOW - 18 * MIN, turns: 3, headline: "The key row holds its place when the keyboard docks",
  },
  said: "iOS docks the keyboard in two steps, so the row now waits for the visual viewport's scroll before it moves. Added 6 tests; all 214 pass.",
  files: FILES,
  commits: COMMITS,
  ahead: { n: 3, of: "main" },
  nowMs: NOW,
};

describe("the summary", () => {
  const m = reviewModel(INPUT);

  test("the nav title: Review, and runtime · project under it", () => {
    expect(m.title).toBe("Review");
    expect(m.subtitle).toBe("claude · term.hut");
  });

  test("state as shape and word, then how long ago", () => {
    expect(m.summary.state.word).toBe("Done");
    expect(m.summary.state.glyph).toBe("done");
    expect(m.summary.time).toBe("18m ago");
  });

  test("the headline, then what it said, its last sentence apart (drawn bold)", () => {
    expect(m.summary.headline).toBe("The key row holds its place when the keyboard docks");
    expect(m.summary.said).toEqual({
      lead: "iOS docks the keyboard in two steps, so the row now waits for the visual viewport's scroll before it moves.",
      last: "Added 6 tests; all 214 pass.",
    });
  });

  test("runtime · branch · server · turns", () => {
    expect(m.summary.meta).toEqual([
      { text: "claude" }, { text: "keyrow-dock", branch: true }, { text: "studio" }, { text: "3 turns" },
    ]);
  });

  test("the totals count only the agent's files: 5 files +89 −8, and a five-block bar", () => {
    expect(m.summary.totals).toEqual({ files: "5 files", added: "+89", deleted: "−8", label: "5 files, 89 lines added, 8 removed" });
    expect(m.summary.stat).toEqual(["a", "a", "a", "a", "d"]);
  });
});

describe("the file rows", () => {
  const m = reviewModel(INPUT);

  test("in the commits' order (oldest first), then by size; the other's file is not among them", () => {
    expect(m.files.rows.map((r) => r.name)).toEqual([
      "mobileTyping.js", "mobile.css", "mobileUi.js", "mobileTyping.test.js", "mobile.md",
    ]);
    expect(m.files.count).toBe(5);
    expect(m.files.title).toBe("Files");
  });

  test("a modified file: M, its folder and turn, both counts with their signs", () => {
    const r = m.files.rows[0];
    expect(r).toMatchObject({
      path: "ui/src/mobileTyping.js", name: "mobileTyping.js", dir: "ui/src", letter: "M", kind: "m",
      meta: ["ui/src", "turn 2"], added: "+17", deleted: "−3",
    });
    expect(r.label).toBe("mobileTyping.js in ui/src, modified, 17 lines added, 3 removed");
  });

  test("a new file: A, \"new file\" before the turn, no − count", () => {
    const r = m.files.rows[3];
    expect(r).toMatchObject({ letter: "A", kind: "a", meta: ["ui/test", "new file", "turn 3"], added: "+58", deleted: null });
    expect(r.label).toBe("mobileTyping.test.js in ui/test, new file, 58 lines added");
  });

  test("the first file is where Read the changes starts", () => {
    expect(m.first).toBe("ui/src/mobileTyping.js");
  });
});

describe("fileRow and fileLabel", () => {
  test("a deleted file reads D and only what it removed", () => {
    const f = { path: "a/b.js", status: "deleted", added: 0, deleted: 12, turn: 1, mine: true };
    expect(fileRow(f)).toMatchObject({ letter: "D", kind: "d", meta: ["a", "deleted", "turn 1"], added: null, deleted: "−12" });
    expect(fileLabel(f)).toBe("b.js in a, deleted, 12 lines removed");
  });

  test("one line is singular; a file at the root has no folder", () => {
    const f = { path: "README.md", status: "modified", added: 1, deleted: 1, turn: 0, mine: true };
    expect(fileLabel(f)).toBe("README.md, modified, 1 line added, 1 removed");
    expect(fileRow(f).meta).toEqual([]);
  });

  test("not the agent's: who and when, and the sentence says so", () => {
    const f = FILES.at(-1);
    expect(fileRow(f, { runtime: "claude" })).toMatchObject({ letter: "M", meta: ["ui/src", "you, in the editor", "09:40"], added: "+2", deleted: "−2" });
    expect(fileLabel(f, { runtime: "claude" })).toBe(
      "keyRow.js in ui/src, changed by you in the editor, not by claude. 2 added, 2 removed",
    );
  });
});

describe("the commits and their filter", () => {
  const m = reviewModel(INPUT);

  test("each with its short hash, its files and when; the foot says where the branch stands", () => {
    expect(m.commits.title).toBe("Commits");
    expect(m.commits.count).toBe(3);
    expect(m.commits.rows.map((r) => [r.subject, r.meta])).toEqual([
      ["fix(mobile): key row holds its place when the keyboard docks", ["a1f3c9e", "3 files", "22m"]],
      ["test(mobile): dock and undock in two steps", ["7be20d4", "1 file", "19m"]],
      ["docs(mobile): note the two-step dock", ["0c91e5a", "1 file", "18m"]],
    ]);
    expect(m.commits.rows[0].label).toBe(
      "fix(mobile): key row holds its place when the keyboard docks, commit a1f3c9e, 3 files, 22 minutes ago",
    );
    expect(m.commits.rows.every((r) => r.pressed === false)).toBe(true);
    expect(m.commits.foot).toEqual({ branch: "keyrow-dock", text: ", 3 ahead of main. Nothing uncommitted." });
  });

  test("a commit narrows the files to its own; the totals stay the agent's", () => {
    const f = reviewModel({ ...INPUT, filter: COMMITS[0].hash });
    expect(f.files.rows.map((r) => r.name)).toEqual(["mobileTyping.js", "mobile.css", "mobileUi.js"]);
    expect(f.files.count).toBe(3);
    expect(f.files.filter).toEqual({ id: COMMITS[0].hash, text: "In a1f3c9e" });
    expect(f.commits.rows.map((r) => r.pressed)).toEqual([true, false, false]);
    expect(f.summary.totals.files).toBe("5 files");
    expect(f.first).toBe("ui/src/mobileTyping.js");
  });

  test("uncommitted work is its own row at the top, and a filter of its own", () => {
    const files = [...FILES, { path: "ui/src/dock.js", status: "untracked", added: 9, deleted: 0, turn: 3, commits: [], uncommitted: true, mine: true }];
    const m2 = reviewModel({ ...INPUT, files });
    expect(m2.commits.rows[0]).toMatchObject({ id: "uncommitted", subject: "Uncommitted changes", meta: ["1 file"] });
    expect(m2.commits.count).toBe(4);
    expect(m2.commits.foot.text).toBe(", 3 ahead of main. 1 file uncommitted.");
    expect(m2.summary.totals.files).toBe("6 files");
    expect(m2.files.rows.at(-1).name).toBe("dock.js");
    const only = reviewModel({ ...INPUT, files, filter: "uncommitted" });
    expect(only.files.rows.map((r) => r.name)).toEqual(["dock.js"]);
    expect(only.files.filter.text).toBe("Uncommitted");
  });

  test("a filter that no longer matches anything is dropped", () => {
    expect(reviewModel({ ...INPUT, filter: "gone" }).files.filter).toBeNull();
    expect(filterFiles(FILES, null)).toBe(FILES);
  });

  test("no commits: no section", () => {
    expect(reviewModel({ ...INPUT, commits: [], ahead: null }).commits).toBeNull();
  });
});

describe("not this agent's", () => {
  test("listed apart, read-only, with why; not counted above", () => {
    const m = reviewModel(INPUT);
    expect(m.notMine.title).toBe("Not this agent's");
    expect(m.notMine.count).toBe(1);
    expect(m.notMine.rows[0]).toMatchObject({ name: "keyRow.js", meta: ["ui/src", "you, in the editor", "09:40"] });
    expect(m.notMine.foot).toBe("Changed in this tree while claude ran, but not by it. Listed so nothing is hidden; it isn't counted above.");
  });

  test("none: no group", () => {
    expect(reviewModel({ ...INPUT, files: FILES.filter((f) => f.mine) }).notMine).toBeNull();
  });
});

describe("empty and partial", () => {
  test("nothing changed: an empty list, no first file, totals at zero", () => {
    const m = reviewModel({ ...INPUT, files: [], commits: [], ahead: null });
    expect(m.files.rows).toEqual([]);
    expect(m.first).toBeNull();
    expect(m.empty).toBe("claude hasn't changed any files here");
    expect(m.summary.totals.files).toBe("0 files");
    expect(m.summary.stat).toEqual(["", "", "", "", ""]);
  });

  test("no headline: the said text's first sentence stands in", () => {
    const m = reviewModel({ ...INPUT, agent: { ...INPUT.agent, headline: null } });
    expect(m.summary.headline).toBe("iOS docks the keyboard in two steps, so the row now waits for the visual viewport's scroll before it moves.");
    expect(m.summary.said).toEqual({ lead: "", last: "Added 6 tests; all 214 pass." });
  });

  test("one turn is singular; an unknown count is left out", () => {
    expect(reviewModel({ ...INPUT, agent: { ...INPUT.agent, turns: 1 } }).summary.meta.at(-1)).toEqual({ text: "1 turn" });
    expect(reviewModel({ ...INPUT, agent: { ...INPUT.agent, turns: 0 } }).summary.meta).toHaveLength(3);
  });
});

describe("helpers", () => {
  test("statBlocks: five, each side gets one when it has any", () => {
    expect(STAT_BLOCKS).toBe(5);
    expect(statBlocks(89, 8)).toEqual(["a", "a", "a", "a", "d"]);
    expect(statBlocks(10, 0)).toEqual(["a", "a", "a", "a", "a"]);
    expect(statBlocks(0, 3)).toEqual(["d", "d", "d", "d", "d"]);
    expect(statBlocks(1, 1)).toEqual(["a", "a", "a", "d", "d"]);
    expect(statBlocks(1, 50)).toEqual(["a", "d", "d", "d", "d"]);
  });

  test("letterOf", () => {
    expect(["modified", "added", "untracked", "deleted", "weird"].map(letterOf)).toEqual(["M", "A", "A", "D", "M"]);
  });

  test("splitPath", () => {
    expect(splitPath("ui/src/a.js")).toEqual({ dir: "ui/src", name: "a.js" });
    expect(splitPath("a.js")).toEqual({ dir: "", name: "a.js" });
  });

  test("compactAgo and agoText", () => {
    expect(compactAgo(NOW - 20_000, NOW)).toBe("now");
    expect(compactAgo(NOW - 22 * MIN, NOW)).toBe("22m");
    expect(compactAgo(NOW - 125 * MIN, NOW)).toBe("2h");
    expect(compactAgo(NOW - 50 * 60 * MIN, NOW)).toBe("2d");
    expect(compactAgo(null, NOW)).toBe("");
    expect(agoText(NOW - 18 * MIN, NOW)).toBe("18m ago");
    expect(agoText(NOW, NOW)).toBe("just now");
    expect(agoText(null, NOW)).toBe("");
  });

  test("saidParts", () => {
    expect(saidParts("One thing.")).toEqual({ lead: "", last: "One thing." });
    expect(saidParts("")).toEqual({ lead: "", last: "" });
    expect(saidParts("A. B? C!")).toEqual({ lead: "A. B?", last: "C!" });
  });

  test("parseDiffStat: per file, its status and counts", () => {
    const diff = [
      "diff --git a/ui/a.js b/ui/a.js", "index 1..2 100644", "--- a/ui/a.js", "+++ b/ui/a.js",
      "@@ -1,3 +1,3 @@", " x", "-y", "+z", "+w",
      "diff --git a/new.txt b/new.txt", "new file mode 100644", "--- /dev/null", "+++ b/new.txt",
      "@@ -0,0 +1,2 @@", "+1", "+2",
      "diff --git a/old.txt b/old.txt", "deleted file mode 100644", "--- a/old.txt", "+++ /dev/null",
      "@@ -1 +0,0 @@", "-gone",
      "",
    ].join("\n");
    expect(parseDiffStat(diff)).toEqual([
      { path: "ui/a.js", status: "modified", added: 2, deleted: 1 },
      { path: "new.txt", status: "added", added: 2, deleted: 0 },
      { path: "old.txt", status: "deleted", added: 0, deleted: 1 },
    ]);
    expect(parseDiffStat("")).toEqual([]);
  });

  test("startOf: the agent's own start, else its first recorded version", () => {
    expect(startOf({ started_at: 100 }, [], "x")).toBe(100_000);
    const e = [[{ ts: 50, origin: "agent", agent: "x", turn: 1 }, { ts: 10, origin: "saved" }], [{ ts: 40, origin: "agent", agent: "x", turn: 1 }]];
    expect(startOf({}, e, "x")).toBe(40);
    expect(startOf({}, [], "x")).toBe(Infinity);
  });

  test("ownerOf: the agent's versions make it its, with its latest turn", () => {
    const entries = [
      { ts: 100, origin: "agent", agent: "ag", turn: 1, hash: "a" },
      { ts: 200, origin: "agent", agent: "ag", turn: 2, hash: "b" },
    ];
    expect(ownerOf({ entries, agentId: "ag", startedMs: 100 })).toEqual({ mine: true, turn: 2, who: null, at: null });
  });

  test("ownerOf: a save in the editor since the agent started is yours, not the agent's", () => {
    const at = new Date(2026, 11, 18, 9, 40).getTime();
    const entries = [{ ts: at, origin: "saved", hash: "s" }];
    expect(ownerOf({ entries, agentId: "ag", startedMs: at - MIN })).toEqual({ mine: false, turn: 0, who: "you, in the editor", at: "09:40" });
    const other = [{ ts: at, origin: "agent", agent: "other", turn: 1, hash: "o" }];
    expect(ownerOf({ entries: other, agentId: "ag", startedMs: at - MIN }).who).toBe("another agent");
  });

  test("ownerOf: no history — a commit on the agent's branch is its; an uncommitted file needs evidence", () => {
    expect(ownerOf({ entries: [], agentId: "ag", startedMs: 100, committed: true })).toEqual({ mine: true, turn: 0, who: null, at: null });
    expect(ownerOf({ entries: [], agentId: "ag", startedMs: 100, status: "modified", mtime: 200 }).mine).toBe(true);
    expect(ownerOf({ entries: [], agentId: "ag", startedMs: 100, status: "modified", mtime: 50 })).toEqual({
      mine: false, turn: 0, who: "no record of who", at: null,
    });
  });

  test("routeTitle: Review, or the file's name", () => {
    expect(routeTitle({ view: "review", target: "t" })).toBe("Review");
    expect(routeTitle({ view: "review", target: "t", file: "ui/src/a.js" })).toBe("a.js");
  });

  test("commitRow", () => {
    expect(commitRow(COMMITS[1], { nowMs: NOW })).toMatchObject({ id: COMMITS[1].hash, meta: ["7be20d4", "1 file", "19m"] });
  });
});
