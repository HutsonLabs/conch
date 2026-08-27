// The pure half of the command history palette (#9) and of sending a
// command's output to an editor tab (#10).
//
// Everything a human sees in the palette is decided here: which entries
// survive deduplication, what a query matches, and how a run is labelled. The
// DOM half is terminals.js/cmdPalette.js.
import { test, expect } from "bun:test";
import {
  mergeHistory, filterHistory, exitLabel, whenLabel, outputName,
} from "../src/cmdHistory.js";

const entry = (id, command, over = {}) => ({
  id, command, exit: 0, durationMs: 100, startedAt: 1000, ...over,
});

// --- Merging across panes --------------------------------------------------

test("histories from several panes merge newest-first, each keeping its pane", () => {
  const merged = mergeHistory([
    { pane: "zsh", termId: "t1", entries: [entry(2, "b", { startedAt: 2000 })] },
    { pane: "server", termId: "t2", entries: [entry(1, "a", { startedAt: 3000 })] },
  ]);
  expect(merged.map((e) => e.command)).toEqual(["a", "b"]);
  expect(merged[0].pane).toBe("server");
  expect(merged[0].termId).toBe("t2");
});

test("the same command run twice is listed once, at its most recent run", () => {
  // A history that is 40 copies of `make test` is not a history.
  const merged = mergeHistory([
    { pane: "zsh", termId: "t1", entries: [
      entry(3, "make test", { startedAt: 3000, exit: 0 }),
      entry(2, "ls", { startedAt: 2000 }),
      entry(1, "make test", { startedAt: 1000, exit: 1 }),
    ] },
  ]);
  expect(merged.map((e) => e.command)).toEqual(["make test", "ls"]);
  // The kept one is the newest run, so its exit code is the current truth.
  expect(merged[0].exit).toBe(0);
  expect(merged[0].startedAt).toBe(3000);
});

test("identical commands in different panes are still one entry", () => {
  const merged = mergeHistory([
    { pane: "one", termId: "t1", entries: [entry(1, "git status", { startedAt: 1000 })] },
    { pane: "two", termId: "t2", entries: [entry(2, "git status", { startedAt: 5000 })] },
  ]);
  expect(merged).toHaveLength(1);
  expect(merged[0].pane).toBe("two"); // the newer run wins, pane and all
});

test("merging nothing is not an error", () => {
  expect(mergeHistory([])).toEqual([]);
  expect(mergeHistory([{ pane: "x", termId: "t", entries: [] }])).toEqual([]);
});

// --- Filtering -------------------------------------------------------------

const list = [
  entry(1, "git status"),
  entry(2, "git commit -m 'wip'"),
  entry(3, "make test"),
  entry(4, "cargo check"),
];

test("an empty query keeps the whole list in order", () => {
  expect(filterHistory(list, "").map((e) => e.id)).toEqual([1, 2, 3, 4]);
  expect(filterHistory(list, "   ").map((e) => e.id)).toEqual([1, 2, 3, 4]);
});

test("a query matches anywhere in the command, case-insensitively", () => {
  expect(filterHistory(list, "git").map((e) => e.id)).toEqual([1, 2]);
  expect(filterHistory(list, "GIT").map((e) => e.id)).toEqual([1, 2]);
  expect(filterHistory(list, "commit").map((e) => e.id)).toEqual([2]);
});

test("a query's words can be in any order", () => {
  // "test make" should still find "make test" — you remember the words, not
  // the order you typed them in six hours ago.
  expect(filterHistory(list, "test make").map((e) => e.id)).toEqual([3]);
  expect(filterHistory(list, "check cargo").map((e) => e.id)).toEqual([4]);
});

test("a query that matches nothing returns nothing", () => {
  expect(filterHistory(list, "kubernetes")).toEqual([]);
});

// --- Labels ----------------------------------------------------------------

test("exit codes read as words where words exist", () => {
  expect(exitLabel(0)).toBe("");
  expect(exitLabel(1)).toBe("exit 1");
  expect(exitLabel(127)).toBe("not found");
  expect(exitLabel(130)).toBe("interrupted");
  expect(exitLabel(null)).toBe("");
});

test("run times read as ages, not timestamps", () => {
  const now = 1_000_000;
  expect(whenLabel(now - 5_000, now)).toBe("just now");
  expect(whenLabel(now - 50_000, now)).toBe("1m ago");
  expect(whenLabel(now - 120_000, now)).toBe("2m ago");
  expect(whenLabel(now - 7_200_000, now)).toBe("2h ago");
  expect(whenLabel(null, now)).toBe("");
});

// --- Naming the output tab (#10) -------------------------------------------

test("a command's output is named after the command, with a matching extension", () => {
  // The extension is what makes the editor highlight the tab, so it's chosen
  // from what the command actually emits.
  expect(outputName("git diff")).toEqual({ title: "git diff", ext: "diff" });
  expect(outputName("git show HEAD")).toEqual({ title: "git show HEAD", ext: "diff" });
  expect(outputName("git log -p")).toEqual({ title: "git log -p", ext: "diff" });
  expect(outputName("cat pkg.json | jq .")).toEqual({ title: "cat pkg.json | jq .", ext: "json" });
  expect(outputName("kubectl get pods -o yaml")).toEqual({
    title: "kubectl get pods -o yaml", ext: "yaml",
  });
  expect(outputName("ls -la")).toEqual({ title: "ls -la", ext: "txt" });
});

test("json is recognised from the flag as well as from jq", () => {
  expect(outputName("cargo metadata --format-version 1").ext).toBe("txt");
  expect(outputName("kubectl get pods -o json").ext).toBe("json");
  expect(outputName("gh pr list --json number").ext).toBe("json");
});

test("a long command line is shortened for the tab title", () => {
  const long = `echo ${"x".repeat(200)}`;
  const { title } = outputName(long);
  expect(title.length).toBeLessThanOrEqual(60);
  expect(title.endsWith("…")).toBe(true);
});

test("an empty command still names its tab something", () => {
  expect(outputName("")).toEqual({ title: "output", ext: "txt" });
  expect(outputName(null)).toEqual({ title: "output", ext: "txt" });
});
