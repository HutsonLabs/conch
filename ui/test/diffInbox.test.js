// Pins the session diff inbox's pure half (ui/src/diffInbox.js): the edit-set
// model, the reviewed store, paging, and — hardest — the revert planner, which
// is the only thing in this app that can destroy a user's work by being subtly
// wrong. Every refusal it can make has a test here, and so does every way a
// file can move under a diff.
import { test, expect } from "bun:test";
import { parseUnifiedDiff } from "../src/gitHunks.js";
import {
  editKey,
  hunkId,
  createEditSet,
  editSetSummary,
  pageSlice,
  capNote,
  isReviewed,
  withReviewed,
  reviewProgress,
  isNewFile,
  isDeletedFile,
  hunkRange,
  hunkNewLine,
  hunksAsDiff,
  revertBlocker,
  planHunkRevert,
  planFileRevert,
  INBOX_FILE_CAP,
} from "../src/diffInbox.js";

// --- Identity ---------------------------------------------------------------

test("a file is keyed by host AND path, so two machines never collide", () => {
  expect(editKey("local", "/srv/app/main.rs")).not.toBe(
    editKey("me@box:22", "/srv/app/main.rs")
  );
  expect(editKey(null, "/a")).toBe(editKey("local", "/a"));
});

test("a hunk's id follows its changed lines, not its line numbers", () => {
  const a = { header: "@@ -1,3 +1,3 @@", lines: [" ctx", "-old", "+new"] };
  const b = { header: "@@ -90,3 +90,3 @@", lines: [" other", "-old", "+new"] };
  expect(hunkId(a)).toBe(hunkId(b)); // moved down the file, still the same hunk
  const c = { header: "@@ -1,3 +1,3 @@", lines: [" ctx", "-old", "+other"] };
  expect(hunkId(a)).not.toBe(hunkId(c));
});

// --- The edit set -----------------------------------------------------------

const edit = (path, over = {}) => ({
  path,
  root: "/repo",
  conn: null,
  hostKey: "local",
  tool: "Edit",
  at: 1000,
  ...over,
});

test("edits fold into one record per file, newest file first", () => {
  const set = createEditSet();
  set.note(edit("/repo/a.js"));
  set.note(edit("/repo/b.js", { tool: "Write", at: 2000 }));
  set.note(edit("/repo/a.js", { tool: "MultiEdit", at: 3000 }));
  const files = set.files();
  expect(files.map((f) => f.path)).toEqual(["/repo/a.js", "/repo/b.js"]);
  expect(files[0].edits).toBe(2);
  expect(files[0].tools).toEqual(["Edit", "MultiEdit"]);
  expect(files[0].first).toBe(1000);
  expect(files[0].last).toBe(3000);
  expect(set.size).toBe(2);
});

test("the same path on two hosts stays two records", () => {
  const set = createEditSet();
  set.note(edit("/srv/x", { hostKey: "local" }));
  set.note(edit("/srv/x", { hostKey: "me@box:22", conn: { host: "box" } }));
  expect(set.size).toBe(2);
  expect(set.files().map((f) => f.hostKey)).toEqual(["me@box:22", "local"]);
});

test("the cap sheds the oldest files and counts what it shed", () => {
  const set = createEditSet({ cap: 2 });
  set.note(edit("/a"));
  set.note(edit("/b"));
  set.note(edit("/c"));
  expect(set.files().map((f) => f.path)).toEqual(["/c", "/b"]);
  expect(set.dropped).toBe(1);
  // Re-touching a file rescues it from the front of the eviction order.
  set.note(edit("/b", { at: 9000 }));
  set.note(edit("/d"));
  expect(set.files().map((f) => f.path)).toEqual(["/d", "/b"]);
  expect(set.dropped).toBe(2);
});

test("a path-less edit is ignored rather than filed under nothing", () => {
  const set = createEditSet();
  expect(set.note({})).toBeNull();
  expect(set.note(null)).toBeNull();
  expect(set.size).toBe(0);
});

test("the summary counts files and edits, singular where it should", () => {
  expect(editSetSummary([])).toBe("");
  expect(editSetSummary([{ edits: 1 }])).toBe("1 file · 1 edit");
  expect(editSetSummary([{ edits: 2 }, { edits: 3 }])).toBe("2 files · 5 edits");
});

// --- Paging -----------------------------------------------------------------

test("paging is cumulative — page 2 shows pages 1 and 2", () => {
  const items = Array.from({ length: 7 }, (_, i) => i);
  expect(pageSlice(items, 1, 3)).toMatchObject({ shown: 3, more: 4, pages: 3 });
  expect(pageSlice(items, 2, 3).items).toEqual([0, 1, 2, 3, 4, 5]);
  // Past the end clamps rather than throwing or emptying.
  expect(pageSlice(items, 99, 3)).toMatchObject({ shown: 7, more: 0, page: 3 });
  expect(pageSlice([], 1, 3)).toMatchObject({ shown: 0, more: 0, pages: 1 });
});

test("the cap note says how many and why, or nothing at all", () => {
  expect(capNote("file", 0)).toBe("");
  expect(capNote("file", 1)).toBe(`1 file not shown (inbox cap ${INBOX_FILE_CAP})`);
  expect(capNote("file", 4)).toBe(`4 files not shown (inbox cap ${INBOX_FILE_CAP})`);
});

// --- Reviewed state ---------------------------------------------------------

test("reviewed marks nest conv → file → hunk and prune themselves away", () => {
  let store = {};
  store = withReviewed(store, "conv1", "local /a", "h1", true);
  store = withReviewed(store, "conv1", "local /a", "h2", true);
  expect(isReviewed(store, "conv1", "local /a", "h1")).toBe(true);
  expect(isReviewed(store, "conv1", "local /b", "h1")).toBe(false);
  expect(isReviewed(store, "conv2", "local /a", "h1")).toBe(false);
  store = withReviewed(store, "conv1", "local /a", "h1", false);
  store = withReviewed(store, "conv1", "local /a", "h2", false);
  expect(store).toEqual({}); // emptied branches are pruned, not left hollow
});

test("a missing conversation key leaves the store untouched", () => {
  const store = { conv1: { "local /a": { h1: true } } };
  expect(withReviewed(store, "", "local /a", "h1", true)).toBe(store);
  expect(withReviewed(store, "conv1", "local /a", "", true)).toBe(store);
  expect(isReviewed(undefined, "conv1", "local /a", "h1")).toBe(false);
  expect(isReviewed({ conv1: "junk" }, "conv1", "local /a", "h1")).toBe(false);
});

test("per-file review progress counts hunks by id", () => {
  const h1 = { header: "@@ -1 +1 @@", lines: ["-a", "+b"] };
  const h2 = { header: "@@ -9 +9 @@", lines: ["-c", "+d"] };
  let store = withReviewed({}, "c", "f", hunkId(h1), true);
  expect(reviewProgress(store, "c", "f", [h1, h2])).toEqual({
    total: 2, reviewed: 1, done: false,
  });
  store = withReviewed(store, "c", "f", hunkId(h2), true);
  expect(reviewProgress(store, "c", "f", [h1, h2]).done).toBe(true);
  expect(reviewProgress(store, "c", "f", []).done).toBe(false);
});

// --- Diff shape -------------------------------------------------------------

const DIFF = `diff --git a/a.txt b/a.txt
index 111..222 100644
--- a/a.txt
+++ b/a.txt
@@ -1,5 +1,5 @@
 one
 two
-three
+THREE
 four
 five
@@ -10,4 +10,5 @@
 ten
 eleven
+ELEVEN AND A HALF
 twelve
 thirteen
`;

const parsed = () => parseUnifiedDiff(DIFF)[0];

test("new/deleted files are recognised from their headers", () => {
  expect(isNewFile({ header: ["--- /dev/null", "+++ b/x"] })).toBe(true);
  expect(isNewFile({ header: ["new file mode 100644"] })).toBe(true);
  expect(isNewFile(parsed())).toBe(false);
  expect(isDeletedFile({ header: ["+++ /dev/null"] })).toBe(true);
  expect(isDeletedFile({ header: ["deleted file mode 100644"] })).toBe(true);
  expect(isDeletedFile(parsed())).toBe(false);
});

test("hunk headers parse, with git's omitted counts defaulting to 1", () => {
  expect(hunkRange({ header: "@@ -1,5 +1,5 @@" })).toEqual({
    oldStart: 1, oldCount: 5, newStart: 1, newCount: 5,
  });
  expect(hunkRange({ header: "@@ -7 +9 @@ fn main" })).toEqual({
    oldStart: 7, oldCount: 1, newStart: 9, newCount: 1,
  });
  expect(hunkRange({ header: "not a hunk" })).toBeNull();
});

test("the editor jump lands on a hunk's first added line", () => {
  const f = parsed();
  expect(hunkNewLine(f.hunks[0])).toBe(3); // "+THREE" is new-file line 3
  expect(hunkNewLine(f.hunks[1])).toBe(12); // after two context lines from 10
  // A pure deletion has no added line; the top of the hunk is the honest answer.
  expect(hunkNewLine({ header: "@@ -4,2 +4,1 @@", lines: [" keep", "-gone"] })).toBe(4);
  expect(hunkNewLine({ header: "junk", lines: [] })).toBeNull();
});

test("a hunk subset re-serializes into diff text that parses back", () => {
  const f = parsed();
  const text = hunksAsDiff(f, f.hunks.slice(0, 1));
  const back = parseUnifiedDiff(text);
  expect(back).toHaveLength(1);
  expect(back[0].hunks).toHaveLength(1);
  expect(back[0].hunks[0].header).toBe(f.hunks[0].header);
  expect(back[0].header).toEqual(f.header);
});

// --- Revert planning: refusals ----------------------------------------------

const FILE_NOW = "one\ntwo\nTHREE\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\nELEVEN AND A HALF\ntwelve\nthirteen\n";

test("a file Claude created is never hunk-reverted", () => {
  const f = { header: ["--- /dev/null", "+++ b/new.txt"], hunks: [] };
  const h = { header: "@@ -0,0 +1,2 @@", lines: ["+a", "+b"] };
  expect(revertBlocker(f, h)).toMatch(/created this file/);
  expect(planHunkRevert("a\nb\n", f, h)).toMatchObject({ ok: false });
});

test("a deleted file is refused too", () => {
  const f = { header: ["--- a/x", "+++ /dev/null"], hunks: [] };
  const h = { header: "@@ -1,2 +0,0 @@", lines: ["-a", "-b"] };
  expect(revertBlocker(f, h)).toMatch(/deleted/);
});

test("a no-newline marker refuses rather than guessing the final byte", () => {
  const f = parsed();
  const h = {
    header: "@@ -1,2 +1,2 @@",
    lines: [" one", "-two", "\\ No newline at end of file", "+TWO"],
  };
  expect(revertBlocker(f, h)).toMatch(/no trailing newline/);
  expect(planHunkRevert("one\ntwo", f, h).ok).toBe(false);
});

test("a hunk with nothing changed, or an unreadable header, is refused", () => {
  const f = parsed();
  expect(revertBlocker(f, { header: "@@ -1,1 +1,1 @@", lines: [" one"] }))
    .toMatch(/changes nothing/);
  expect(revertBlocker(f, { header: "???", lines: ["-a", "+b"] }))
    .toMatch(/unreadable/);
});

test("a pure deletion with no context has nothing to anchor to", () => {
  const f = parsed();
  const h = { header: "@@ -1,2 +0,0 @@", lines: ["-one", "-two"] };
  expect(revertBlocker(f, h)).toMatch(/no context/);
  expect(planHunkRevert("three\n", f, h).ok).toBe(false);
});

// --- Revert planning: the happy paths ---------------------------------------

test("reverting one hunk restores exactly its lines and touches nothing else", () => {
  const f = parsed();
  const plan = planHunkRevert(FILE_NOW, f, f.hunks[0]);
  expect(plan.ok).toBe(true);
  expect(plan.shifted).toBe(false);
  expect(plan.at).toBe(0);
  expect(plan.removed).toBe(1);
  expect(plan.added).toBe(1);
  expect(plan.text).toBe(FILE_NOW.replace("THREE", "three"));
  // The second hunk's change is untouched by the first hunk's revert.
  expect(plan.text).toContain("ELEVEN AND A HALF");
});

test("a trailing newline survives the round trip, and so does its absence", () => {
  const f = parsed();
  expect(planHunkRevert(FILE_NOW, f, f.hunks[0]).text.endsWith("\n")).toBe(true);
  const noNl = FILE_NOW.slice(0, -1);
  expect(planHunkRevert(noNl, f, f.hunks[0]).text.endsWith("\n")).toBe(false);
});

test("CRLF line endings are matched and preserved verbatim", () => {
  const f = {
    header: ["--- a/x", "+++ b/x"],
    hunks: [{ header: "@@ -1,3 +1,3 @@", lines: [" a\r", "-b\r", "+B\r", " c\r"] }],
  };
  const plan = planHunkRevert("a\r\nB\r\nc\r\n", f, f.hunks[0]);
  expect(plan.ok).toBe(true);
  expect(plan.text).toBe("a\r\nb\r\nc\r\n");
});

test("a hunk that moved down the file is found and reverted, and says it moved", () => {
  const f = parsed();
  // Someone inserted two lines above the first hunk since the diff was taken.
  const moved = "header\nheader2\n" + FILE_NOW;
  const plan = planHunkRevert(moved, f, f.hunks[0]);
  expect(plan.ok).toBe(true);
  expect(plan.shifted).toBe(true);
  expect(plan.at).toBe(2);
  expect(plan.text).toBe(moved.replace("THREE", "three"));
});

test("a file that no longer contains the hunk is refused, not force-applied", () => {
  const f = parsed();
  const gone = FILE_NOW.replace("THREE", "something else entirely");
  const plan = planHunkRevert(gone, f, f.hunks[0]);
  expect(plan.ok).toBe(false);
  expect(plan.reason).toMatch(/changed since this diff/);
});

test("an ambiguous relocation is refused rather than picking one", () => {
  const f = {
    header: ["--- a/x", "+++ b/x"],
    hunks: [{ header: "@@ -100,3 +100,3 @@", lines: [" a", "-b", "+B", " c"] }],
  };
  // Two identical candidate regions and neither at the claimed offset.
  const text = "a\nB\nc\nzz\na\nB\nc\n";
  const plan = planHunkRevert(text, f, f.hunks[0]);
  expect(plan.ok).toBe(false);
  expect(plan.reason).toMatch(/more than once/);
});

test("the claimed offset wins even when the same block occurs elsewhere", () => {
  const f = {
    header: ["--- a/x", "+++ b/x"],
    hunks: [{ header: "@@ -5,3 +5,3 @@", lines: [" a", "-b", "+B", " c"] }],
  };
  const text = "a\nB\nc\nzz\na\nB\nc\n"; // new-side line 5 is index 4
  const plan = planHunkRevert(text, f, f.hunks[0]);
  expect(plan.ok).toBe(true);
  expect(plan.at).toBe(4);
  expect(plan.shifted).toBe(false);
  expect(plan.text).toBe("a\nB\nc\nzz\na\nb\nc\n");
});

test("empty context lines (a blank line in the file) match as blanks", () => {
  const f = {
    header: ["--- a/x", "+++ b/x"],
    // parseUnifiedDiff keeps a blank context line as "" rather than " ".
    hunks: [{ header: "@@ -1,3 +1,3 @@", lines: ["", "-b", "+B", " c"] }],
  };
  const plan = planHunkRevert("\nB\nc\n", f, f.hunks[0]);
  expect(plan.ok).toBe(true);
  expect(plan.text).toBe("\nb\nc\n");
});

// --- Revert planning: whole file --------------------------------------------

test("a file revert undoes every hunk, bottom-up, in one text", () => {
  const f = parsed();
  const plan = planFileRevert(FILE_NOW, f);
  expect(plan.ok).toBe(true);
  expect(plan.hunks).toBe(2);
  expect(plan.text).toBe(
    "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\ntwelve\nthirteen\n"
  );
});

test("one unplannable hunk refuses the whole file, naming it", () => {
  const f = parsed();
  const drifted = FILE_NOW.replace("ELEVEN AND A HALF", "someone else's line");
  const plan = planFileRevert(drifted, f);
  expect(plan.ok).toBe(false);
  expect(plan.hunk).toBe(1);
  expect(plan.header).toBe(f.hunks[1].header);
  expect(plan.reason).toMatch(/changed since this diff/);
});

test("a file revert of overlapping-looking hunks stays positionally correct", () => {
  // Three identical edits at three places: each hunk's own context disambiguates
  // it, and bottom-up application keeps every later offset valid.
  const body = ["x", "A", "y", "x", "A", "y", "x", "A", "y", ""].join("\n");
  const mk = (newStart) => ({
    header: `@@ -${newStart},3 +${newStart},3 @@`,
    lines: [" x", "-a", "+A", " y"],
  });
  const f = { header: ["--- a/x", "+++ b/x"], hunks: [mk(1), mk(4), mk(7)] };
  const plan = planFileRevert(body, f);
  expect(plan.ok).toBe(true);
  expect(plan.text).toBe(["x", "a", "y", "x", "a", "y", "x", "a", "y", ""].join("\n"));
});

test("a file with no hunks has nothing to revert", () => {
  expect(planFileRevert("x", { header: [], hunks: [] })).toMatchObject({ ok: false });
  expect(planFileRevert("x", null).ok).toBe(false);
});

test("planning never mutates its inputs", () => {
  const f = parsed();
  const before = JSON.stringify(f);
  planFileRevert(FILE_NOW, f);
  planHunkRevert(FILE_NOW, f, f.hunks[0]);
  expect(JSON.stringify(f)).toBe(before);
});
