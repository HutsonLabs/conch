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
  hunkHead, diffRows, hunkModel, fileDiffModel, pagerModel, toggleFold, foldAll, MAX_FOLDS, gutter, withTokens,
  lineRef, lineMenu, PRESS_MS, PRESS_SLOP, pressCanStart, pressMoved,
} from "../src/mobileReviewModel.js";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 18, 9, 41);

// Review A's files, as the loader hands them over (the files read in the
// order the work was done: the oldest commit's first, then size). The
// commits are newest first (the mockup's note; git log's order).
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
  { hash: "0c91e5a00", shortHash: "0c91e5a", subject: "docs(mobile): note the two-step dock", dateMs: NOW - 18 * MIN,
    files: ["docs/mobile.md"] },
  { hash: "7be20d400", shortHash: "7be20d4", subject: "test(mobile): dock and undock in two steps", dateMs: NOW - 19 * MIN,
    files: ["ui/test/mobileTyping.test.js"] },
  { hash: "a1f3c9e00", shortHash: "a1f3c9e", subject: "fix(mobile): key row holds its place when the keyboard docks", dateMs: NOW - 22 * MIN,
    files: ["ui/src/mobileTyping.js", "ui/mobile.css", "ui/src/mobileUi.js"] },
];for (const f of FILES) f.commits = f.commits.map((s) => COMMITS.find((c) => c.shortHash === s).hash);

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

  test("in the order the work was done (the oldest commit's first), then by size; the other's file is not among them", () => {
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

  test("newest first, each with its short hash, its files and when; the foot says where the branch stands", () => {
    expect(m.commits.title).toBe("Commits");
    expect(m.commits.count).toBe(3);
    expect(m.commits.rows.map((r) => [r.subject, r.meta])).toEqual([
      ["docs(mobile): note the two-step dock", ["0c91e5a", "1 file", "18m"]],
      ["test(mobile): dock and undock in two steps", ["7be20d4", "1 file", "19m"]],
      ["fix(mobile): key row holds its place when the keyboard docks", ["a1f3c9e", "3 files", "22m"]],
    ]);
    expect(m.commits.rows[2].label).toBe(
      "fix(mobile): key row holds its place when the keyboard docks, commit a1f3c9e, 3 files, 22 minutes ago",
    );
    expect(m.commits.rows.every((r) => r.pressed === false)).toBe(true);
    expect(m.commits.foot).toEqual({ branch: "keyrow-dock", text: ", 3 ahead of main. Nothing uncommitted." });
  });

  test("a commit narrows the files to its own; the totals stay the agent's", () => {
    const f = reviewModel({ ...INPUT, filter: COMMITS[2].hash });
    expect(f.files.rows.map((r) => r.name)).toEqual(["mobileTyping.js", "mobile.css", "mobileUi.js"]);
    expect(f.files.count).toBe(3);
    expect(f.files.filter).toEqual({ id: COMMITS[2].hash, text: "In a1f3c9e" });
    expect(f.commits.rows.map((r) => r.pressed)).toEqual([false, false, true]);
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

// --- the diff (review B, C, D; accessibility C, D) ---------------------------

// mobileTyping.js as git show prints it for a1f3c9e: three hunks, the first
// (imports) the one the mockup draws folded.
const TYPING = [
  "diff --git a/ui/src/mobileTyping.js b/ui/src/mobileTyping.js",
  "index 1111111..2222222 100644",
  "--- a/ui/src/mobileTyping.js",
  "+++ b/ui/src/mobileTyping.js",
  "@@ -12,0 +12,7 @@ imports",
  ...Array.from({ length: 7 }, (_, i) => `+import { x${i} } from "./x${i}.js";`),
  "@@ -84,6 +91,12 @@ placeRow(kb)",
  " function placeRow(kb) {",
  "-  const h = window.innerHeight - kb.height;",
  "-  row.style.bottom = `${h}px`;",
  "+  // iOS docks the keyboard in two steps: the visual viewport resizes, then scrolls. Read both, so the row lands once.",
  "+  const vv = window.visualViewport;",
  "+  const bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);",
  "+  if (bottom === lastBottom) return;",
  "+  lastBottom = bottom;",
  '+  root.style.setProperty("--m-kb", `${bottom}px`);',
  "   row.hidden = false;",
  " }",
  "@@ -140,3 +154,4 @@ mountTyping(host)",
  "   const place = () => placeRow(kb);",
  '-  window.addEventListener("resize", place);',
  '+  window.visualViewport.addEventListener("resize", queue(place));',
  '+  window.visualViewport.addEventListener("scroll", queue(place));',
  "   return () => {",
  "",
].join("\n");
const TYPING_FILE = FILES.find((f) => f.path === "ui/src/mobileTyping.js");
const PATHS = ["ui/src/mobileTyping.js", "ui/mobile.css", "ui/src/mobileUi.js", "ui/test/mobileTyping.test.js", "docs/mobile.md"];
const diffOf = (folds = {}, more = {}) => fileDiffModel({
  path: "ui/src/mobileTyping.js",
  parts: [{ text: TYPING, source: { id: "a1f3c9e00", short: "a1f3c9e" } }],
  file: TYPING_FILE,
  agent: INPUT.agent,
  folds,
  paths: PATHS,
  ...more,
});

describe("hunk heads (Q3): −84 +91 · fn, the raw @@ kept for VoiceOver and Copy as patch", () => {
  test("old and new start with real minus signs, and the function git names", () => {
    expect(hunkHead("@@ -84,6 +91,12 @@ placeRow(kb)")).toEqual({
      oldStart: 84, oldLen: 6, newStart: 91, newLen: 12, at: "−84 +91", fn: "placeRow(kb)", raw: "@@ -84,6 +91,12 @@ placeRow(kb)",
    });
  });

  test("a one-line side has no length; no function is an empty name", () => {
    expect(hunkHead("@@ -3 +3 @@")).toMatchObject({ oldStart: 3, oldLen: 1, newStart: 3, newLen: 1, at: "−3 +3", fn: "" });
  });

  test("not a hunk header: null", () => {
    expect(hunkHead("diff --git a/x b/x")).toBeNull();
  });
});

describe("a hunk's lines", () => {
  const h = { header: "@@ -84,6 +91,12 @@ placeRow(kb)", lines: TYPING.split("\n").slice(13, 24) };

  test("each line: its kind, its sign, the new file's number (a removed line has none), what VoiceOver reads first", () => {
    const rows = diffRows(h);
    expect(rows.map((r) => [r.kind, r.sign, r.ln])).toEqual([
      ["ctx", " ", 91], ["del", "−", null], ["del", "−", null],
      ["add", "+", 92], ["add", "+", 93], ["add", "+", 94], ["add", "+", 95], ["add", "+", 96], ["add", "+", 97],
      ["ctx", " ", 98], ["ctx", " ", 99],
    ]);
    // The number is read even where the gutter is hidden (AX sizes); a
    // removed line is read with the line it was.
    expect(rows[0].spoken).toBe("Line 91: ");
    expect(rows[1].spoken).toBe("Removed, was line 85: ");
    expect(rows[3].spoken).toBe("Added, line 92: ");
  });

  test("the text without its sign; a line with no pair is one unchanged part", () => {
    const rows = diffRows(h);
    expect(rows[0].text).toBe("function placeRow(kb) {");
    expect(rows[6].parts).toEqual([{ text: "  if (bottom === lastBottom) return;", changed: false }]);
  });

  test("word-level parts on a removed line and the added line it pairs with", () => {
    const w = { header: "@@ -515,2 +515,2 @@ .m-kacc", lines: [
      "-  bottom: calc(var(--m-kb) + 4px); gap: 4px; }",
      "+  bottom: calc(var(--m-kb, 0px) + 4px); gap: 4px;",
    ] };
    const [del, add] = diffRows(w);
    expect(del.parts.filter((p) => p.changed).map((p) => p.text.trim())).toEqual(["}"]);
    expect(add.parts.filter((p) => p.changed).map((p) => p.text)).toEqual([", 0px"]);
    expect(add.parts.map((p) => p.text).join("")).toBe("  bottom: calc(var(--m-kb, 0px) + 4px); gap: 4px;");
  });

  test("a line rewritten, most of it new, is changed whole: no boxes (review B's placeRow)", () => {
    const rows = diffRows(h);
    expect(rows.every((r) => r.parts.length === 1 && !r.parts[0].changed)).toBe(true);
  });

  test("git's \\ No newline marker isn't a line", () => {
    const rows = diffRows({ header: "@@ -1 +1 @@", lines: ["-a", "+b", "\\ No newline at end of file"] });
    expect(rows.map((r) => r.kind)).toEqual(["del", "add"]);
  });
});

describe("a hunk (Q3, Q4)", () => {
  const h = { header: "@@ -84,6 +91,12 @@ placeRow(kb)", lines: TYPING.split("\n").slice(13, 24) };

  test("its head: range, function, counts; its label and the raw @@ as the hint", () => {
    const m = hunkModel("ui/src/mobileTyping.js", h, { index: 1, total: 3, source: { id: "a1f3c9e00", short: "a1f3c9e" }, turn: 2 });
    expect(m).toMatchObject({ at: "−84 +91", fn: "placeRow(kb)", added: "+6", deleted: "−2", folded: false, hidden: null, source: "a1f3c9e", turn: 2 });
    expect(m.label).toBe("Change 2 of 3, placeRow(kb), at line 91, 6 added, 2 removed");
    expect(m.hint).toBe("@@ -84,6 +91,12 @@ placeRow(kb)");
    expect(m.key).toMatch(/^ui\/src\/mobileTyping\.js#[0-9a-f]{8}$/);
    expect(m.lines).toHaveLength(11);
  });

  test("folded: it says how much it hides, and its lines are still there to unfold", () => {
    const key = hunkModel("p", h, { index: 0, total: 1 }).key;
    const m = hunkModel("p", h, { index: 0, total: 1, folds: { [key]: true } });
    expect(m.folded).toBe(true);
    expect(m.hidden).toBe("11 lines folded · tap to show");
    const one = { header: "@@ -1 +1 @@", lines: ["+a"] };
    const k1 = hunkModel("p", one, { index: 0, total: 1 }).key;
    expect(hunkModel("p", one, { index: 0, total: 1, folds: { [k1]: true } }).hidden).toBe("1 line folded · tap to show");
  });

  test("no function: the label leaves it out; an add-only hunk has no − count", () => {
    const m = hunkModel("p", { header: "@@ -3,0 +4,2 @@", lines: ["+a", "+b"] }, { index: 0, total: 1 });
    expect(m).toMatchObject({ fn: "", added: "+2", deleted: null });
    expect(m.label).toBe("Change 1 of 1, at line 4, 2 added");
  });
});

describe("fold state (Q4): view state on this device, per hunk", () => {
  test("toggleFold folds and unfolds one hunk, a new object each time", () => {
    const a = {};
    const b = toggleFold(a, "p#1");
    expect(a).toEqual({});
    expect(b).toEqual({ "p#1": true });
    expect(toggleFold(b, "p#1")).toEqual({});
  });

  test("folding keeps the newest MAX_FOLDS, dropping the oldest", () => {
    let f = {};
    for (let i = 0; i < MAX_FOLDS + 3; i++) f = toggleFold(f, `k${i}`);
    expect(Object.keys(f)).toHaveLength(MAX_FOLDS);
    expect(f.k0).toBeUndefined();
    expect(f[`k${MAX_FOLDS + 2}`]).toBe(true);
  });

  test("foldAll folds every hunk of a file; again, unfolds them", () => {
    const m = diffOf();
    const keys = m.hunks.map((h) => h.key);
    const all = foldAll({}, keys, true);
    expect(diffOf(all).hunks.every((h) => h.folded)).toBe(true);
    expect(foldAll(all, keys, false)).toEqual({});
    expect(m.allFolded).toBe(false);
    expect(diffOf(all).allFolded).toBe(true);
  });

  test("a file you come back to opens as you left it", () => {
    const first = diffOf().hunks[0].key;
    const m = diffOf({ [first]: true });
    expect(m.hunks.map((h) => h.folded)).toEqual([true, false, false]);
    expect(m.hunks[0].hidden).toBe("7 lines folded · tap to show");
  });
});

describe("a file's diff (review B)", () => {
  const m = diffOf();

  test("the nav title: its name, and turn · changes under it", () => {
    expect(m.title).toBe("mobileTyping.js");
    expect(m.subtitle).toBe("turn 2 · 3 changes");
  });

  test("its head: the letter, the path, +/−, then changes · turn · the commit", () => {
    expect(m.head).toMatchObject({ letter: "M", dir: "ui/src", name: "mobileTyping.js", added: "+17", deleted: "−3" });
    expect(m.head.meta).toEqual([
      { text: "3 changes", kind: "changes" }, { text: "turn 2", kind: "turn" }, { text: "a1f3c9e", kind: "commit", mono: true },
    ]);
    expect(m.head.label).toBe("mobileTyping.js in ui/src, modified, 17 lines added, 3 removed, 3 changes, turn 2, commit a1f3c9e");
  });

  test("its hunks in order, each its head", () => {
    expect(m.hunks.map((h) => [h.at, h.fn, h.added, h.deleted])).toEqual([
      ["−12 +12", "imports", "+7", null], ["−84 +91", "placeRow(kb)", "+6", "−2"], ["−140 +154", "mountTyping(host)", "+2", "−1"],
    ]);
    expect(m.hunks.map((h) => h.source)).toEqual(["a1f3c9e", "a1f3c9e", "a1f3c9e"]);
  });

  test("Copy as patch: the diff as git wrote it, raw @@ and all", () => {
    expect(m.patch).toBe(TYPING);
    expect(m.patch).toContain("@@ -84,6 +91,12 @@ placeRow(kb)");
  });

  test("commits then the work tree: each hunk says where it came from; the head says both", () => {
    const wt = "diff --git a/ui/src/mobileTyping.js b/ui/src/mobileTyping.js\n--- a/ui/src/mobileTyping.js\n+++ b/ui/src/mobileTyping.js\n@@ -1 +1 @@\n-a\n+b\n";
    const both = diffOf({}, {
      parts: [{ text: TYPING, source: { id: "a1f3c9e00", short: "a1f3c9e" } }, { text: wt, source: { id: "uncommitted", short: "uncommitted" } }],
      file: { ...TYPING_FILE, uncommitted: true },
    });
    expect(both.hunks.map((h) => h.source)).toEqual(["a1f3c9e", "a1f3c9e", "a1f3c9e", "uncommitted"]);
    expect(both.head.meta.map((x) => x.text)).toEqual(["4 changes", "turn 2", "a1f3c9e", "uncommitted"]);
    expect(both.patch).toBe(`${TYPING}\n${wt}`);
  });

  test("two commits: counted, not listed", () => {
    const two = diffOf({}, { parts: [
      { text: TYPING, source: { id: "a", short: "aaaaaaa" } }, { text: TYPING, source: { id: "b", short: "bbbbbbb" } },
    ] });
    expect(two.head.meta.map((x) => x.text)).toEqual(["6 changes", "turn 2", "2 commits"]);
  });

  test("someone else's file: who and when instead of the turn", () => {
    const f = FILES.at(-1);
    const o = fileDiffModel({ path: f.path, parts: [], file: f, agent: INPUT.agent, paths: PATHS });
    expect(o.head.meta.map((x) => x.text)).toEqual(["you, in the editor", "09:40"]);
    expect(o.subtitle).toBe("you, in the editor");
    expect(o.empty).toBe("No changes to show");
  });

  test("nothing to show: the empty line, no hunks", () => {
    const e = diffOf({}, { parts: [] });
    expect(e.hunks).toEqual([]);
    expect(e.empty).toBe("No changes to show");
    expect(e.subtitle).toBe("turn 2");
  });
});

describe("the pager: previous and next file in the thumb zone", () => {
  test("the first file: Previous dimmed and unnamed, the count, what's next", () => {
    expect(pagerModel(PATHS, PATHS[0])).toEqual({
      index: 0, total: 5, count: "1 of 5", label: "File 1 of 5. Show all files",
      prev: null, prevLabel: "Previous file",
      next: { path: "ui/mobile.css", name: "mobile.css" }, nextLabel: "Next file: mobile.css", nextText: "mobile.css next",
    });
  });

  test("the second: both named (review D)", () => {
    const p = pagerModel(PATHS, PATHS[1]);
    expect(p).toMatchObject({ count: "2 of 5", prevLabel: "Previous file: mobileTyping.js", nextLabel: "Next file: mobileUi.js", nextText: "mobileUi.js next" });
  });

  test("the last: Next dimmed, nothing named under the count", () => {
    const p = pagerModel(PATHS, PATHS[4]);
    expect(p).toMatchObject({ count: "5 of 5", next: null, nextLabel: "Next file", nextText: "" });
  });

  test("a file not in the list (someone else's): no count, nowhere to page", () => {
    expect(pagerModel(PATHS, "ui/src/keyRow.js")).toMatchObject({ index: -1, count: "", label: "Show all files", prev: null, next: null });
  });

  test("the diff's pager is over the files as the list shows them", () => {
    expect(diffOf().pager.next.path).toBe("ui/mobile.css");
  });
});

describe("the AX gutter rule (accessibility C, D)", () => {
  test("at default sizes: the line number, the sign, the text", () => {
    expect(gutter(null)).toEqual({ numbers: true, columns: "34px 18px 1fr" });
    expect(gutter("XXXL")).toEqual({ numbers: true, columns: "34px 18px 1fr" });
  });

  test("at an accessibility size the numbers give their width to the code; the sign stays", () => {
    for (const ax of ["AX1", "AX3", "AX5"]) expect(gutter(ax)).toEqual({ numbers: false, columns: "0 26px 1fr" });
  });
});

describe("syntax colour inside word parts", () => {
  test("token ranges split across the changed parts, the parts kept whole", () => {
    const parts = [{ text: "const a = ", changed: false }, { text: "foo", changed: true }, { text: ";", changed: false }];
    const out = withTokens(parts, [{ from: 0, to: 5, cls: "hl-kw" }, { from: 10, to: 13, cls: "hl-fn" }]);
    expect(out).toEqual([
      { text: "const a = ", changed: false, tokens: [{ text: "const", cls: "hl-kw" }, { text: " a = ", cls: null }] },
      { text: "foo", changed: true, tokens: [{ text: "foo", cls: "hl-fn" }] },
      { text: ";", changed: false, tokens: [{ text: ";", cls: null }] },
    ]);
  });

  test("a range across a part's edge is cut there", () => {
    const out = withTokens([{ text: "ab", changed: false }, { text: "cd", changed: true }], [{ from: 1, to: 3, cls: "hl-str" }]);
    expect(out.map((p) => p.tokens)).toEqual([
      [{ text: "a", cls: null }, { text: "b", cls: "hl-str" }],
      [{ text: "c", cls: "hl-str" }, { text: "d", cls: null }],
    ]);
  });
});

// --- review E: a long press on a line --------------------------------------------

describe("review E: a line's menu and its quote", () => {
  // review E's hunk of ui/mobile.css: 515 context, a removed line, 516–521 added.
  const hunk = {
    header: "@@ -515,3 +515,8 @@ .m-kacc",
    lines: [
      " html.mobile body[data-mtyping][data-mshort] .m-kacc {",
      "-  bottom: calc(var(--m-kb) + 4px); gap: 4px; }",
      "+  bottom: calc(var(--m-kb, 0px) + 4px); gap: 4px;",
      "+  transition: bottom .25s cubic-bezier(.2, .8, .2, 1);",
      "+}",
      " :is(html.mobile, html.ipad) .m-compose {",
    ],
  };
  const rows = diffRows(hunk);
  const PATH = "ui/mobile.css";

  test("an added line quotes the file as it is now: \"path:line \", the caption the mockup prints", () => {
    const r = lineRef(PATH, [rows[3]]);
    expect(r.ref).toBe("ui/mobile.css:517");
    expect(r.quote).toBe("ui/mobile.css:517 ");
    expect(r.caption).toBe("mobile.css · line 517 · added");
    expect(r.text).toBe("  transition: bottom .25s cubic-bezier(.2, .8, .2, 1);");
    expect(r.at).toBe(517);
  });

  test("an unchanged line quotes its number; its caption says so", () => {
    const r = lineRef(PATH, [rows[0]]);
    expect(r.quote).toBe("ui/mobile.css:515 ");
    expect(r.caption).toBe("mobile.css · line 515 · unchanged");
  });

  test("a removed line has no number now: it quotes the number it had, marked removed", () => {
    const r = lineRef(PATH, [rows[1]], { near: 516 });
    expect(r.ref).toBe("ui/mobile.css:516 (removed)");
    expect(r.quote).toBe("ui/mobile.css:516 (removed) ");
    expect(r.caption).toBe("mobile.css · was line 516 · removed");
    // Opening the file goes where it was: the line that took its place.
    expect(r.at).toBe(516);
  });

  test("a range quotes \"path:a-b \" in the new file's numbers; a removed line inside it adds none", () => {
    const r = lineRef(PATH, rows.slice(1, 5));
    expect(r.quote).toBe("ui/mobile.css:516-518 ");
    expect(r.caption).toBe("mobile.css · lines 516–518");
    expect(r.text.split("\n")).toHaveLength(4);
    expect(lineRef(PATH, rows.slice(2, 3)).quote).toBe("ui/mobile.css:516 ");
  });

  test("a range of removed lines alone quotes their old numbers, marked", () => {
    const del = diffRows({ header: "@@ -10,3 +10,1 @@", lines: ["-a", "-b", " c"] });
    expect(lineRef("x.js", del.slice(0, 2)).quote).toBe("x.js:10-11 (removed) ");
  });

  test("the menu: Quote in session first, then Copy line, Copy path:line, Open the file here — nothing that approves, keeps or undoes", () => {
    const m = lineMenu(PATH, [rows[3]]);
    expect(m.caption).toBe("mobile.css · line 517 · added");
    expect(m.label).toBe("Line 517 of mobile.css");
    expect(m.entries.map((e) => e.id)).toEqual(["quote", "copy", "copyRef", "open"]);
    expect(m.entries.map((e) => e.label)).toEqual(["Quote in session", "Copy line", "Copy path:line", "Open the file here"]);
    expect(m.entries.map((e) => e.icon)).toEqual(["bubble", "doc", "copy", "chevron-right"]);
    expect(m.entries.some((e) => /approve|keep|undo|stage|stop|delete|accept|reject/i.test(e.label))).toBe(false);
  });

  test("the menu drops what it can't do: no session, no Quote; no project here, no Open; a range copies lines", () => {
    expect(lineMenu(PATH, [rows[3]], { canQuote: false }).entries.map((e) => e.id)).toEqual(["copy", "copyRef", "open"]);
    expect(lineMenu(PATH, [rows[3]], { canOpen: false }).entries.map((e) => e.id)).toEqual(["quote", "copy", "copyRef"]);
    const range = lineMenu(PATH, rows.slice(2, 5));
    expect(range.entries.find((e) => e.id === "copy").label).toBe("Copy lines");
    expect(range.label).toBe("Lines 516 to 518 of mobile.css");
    expect(lineMenu(PATH, [rows[1]], { near: 516 }).label).toBe("Removed line, was 516, of mobile.css");
  });

  test("press and hold: half a second, cancelled by 10pt of movement (a scroll), never from the back-swipe edge", () => {
    expect(PRESS_MS).toBe(500);
    expect(PRESS_SLOP).toBe(10);
    expect(pressMoved(3, 4)).toBe(false);
    expect(pressMoved(0, 11)).toBe(true);
    expect(pressMoved(8, 8)).toBe(true);
    expect(pressCanStart(10)).toBe(false); // mobileNav.js EDGE: Back's swipe owns it
    expect(pressCanStart(24)).toBe(false);
    expect(pressCanStart(60)).toBe(true);
  });
});
