import { describe, expect, test } from "bun:test";
import {
  accessCard, branchRows, branchSlug, changeBadge, changeCan, changeTitle, dropCopy, filterStack, liveFiles, overlaps, pushRefused,
  squashMessage, switchTargets, syncStep, targetsFor, undoTakesEdits, withLiveFiles,
} from "../src/changesModel.js";

const change = (id, more = {}) => ({
  change: id, description: id, parents: [], empty: false, conflict: false, immutable: false, divergent: false,
  current: false, files: [{ status: "M", path: `${id}.txt` }], moreFiles: 0, conflicts: [], ...more,
});
/// `@`, c, b, a: a line, `@` on top.
const line = (more = {}) => {
  const s = [change("at", { current: true }), change("c"), change("b"), change("a")];
  s.forEach((c, i) => { c.parents = [s[i + 1]?.change ?? "trunk"]; Object.assign(c, more[c.change]); });
  return s;
};

describe("files", () => {
  test("@'s come from the live status, the rest from jj", () => {
    const s = withLiveFiles(line({ at: { files: [], empty: true }, b: { conflicts: ["b.txt"] } }), [
      { path: "z.txt", index: "A" }, { path: "new/", work: "U" }, { path: "both.txt", work: "M", index: "M", conflicted: true },
    ]);
    expect(s[0].files).toEqual([
      { path: "both.txt", status: "M", conflicted: true },
      { path: "new/", status: "U", conflicted: false },
      { path: "z.txt", status: "A", conflicted: false },
    ]);
    expect(s[0].empty).toBe(false);
    expect(s[2].files).toEqual([{ status: "M", path: "b.txt", conflicted: true }]);
    expect(withLiveFiles(line(), [])[0].empty).toBe(true);
    expect(liveFiles(undefined)).toEqual([]);
  });
});

describe("what a change can do", () => {
  test("@ stays on top, and the bottom stays above trunk", () => {
    const s = line();
    const move = s.map((_, i) => [changeCan(s, i).up, changeCan(s, i).down]);
    expect(move).toEqual([[false, false], [false, true], [true, true], [true, false]]);
  });
  test("squash goes into the change right below, when there is one", () => {
    const s = line();
    expect(s.map((_, i) => changeCan(s, i).squash)).toEqual([true, true, true, false]);
    const merge = line({ c: { parents: ["b", "x"] } });
    expect(changeCan(merge, 1).squash).toBe(false);
    expect(changeCan(merge, 1).squashInto).toBe(true);
  });
  test("an immutable or divergent change offers nothing, and is no target", () => {
    const s = line({ a: { immutable: true }, c: { divergent: true } });
    for (const i of [1, 3]) expect(Object.values(changeCan(s, i)).some(Boolean)).toBe(false);
    expect(changeCan(s, 2).squash).toBe(false);
    expect(targetsFor(s, "at").map((c) => c.change)).toEqual(["b"]);
  });
  test("a split needs two files, and one empty change has nothing to give", () => {
    const s = line({ b: { files: [{ path: "1" }, { path: "2" }] }, c: { files: [], empty: true } });
    expect([changeCan(s, 1).split, changeCan(s, 2).split, changeCan(s, 3).split]).toEqual([false, true, false]);
    expect([changeCan(s, 1).move, changeCan(s, 1).absorb]).toEqual([false, false]);
    expect(changeCan([change("at", { current: true })], 0)).toMatchObject({ squash: false, squashInto: false, move: false, absorb: false, abandon: true });
  });
});

test("the filter keeps a change by its title, or else just its matching files", () => {
  const has = (q, s) => s.includes(q);
  const s = line({ b: { files: [{ path: "x.js" }, { path: "y.css" }] } });
  expect(filterStack(s, "", has).map((r) => r.i)).toEqual([0, 1, 2, 3]);
  expect(filterStack(s, "x.js", has)).toEqual([{ c: { ...s[2], files: [{ path: "x.js" }] }, i: 2 }]);
  expect(filterStack(s, "b", has)[0].c.files.length).toBe(2);
  expect(filterStack(s, "zz", has)).toEqual([]);
});

describe("branches", () => {
  const branch = (name, changes, more = {}) => ({
    name, changes, integration: name === "main", published: true, ahead: 0, incoming: 0, replaced: 0, ...more,
  });
  const data = (branches, more = {}) => ({ branches, remote: "github.com", under: { name: "main", incoming: 0 }, ...more });

  test("each has its commits, with their places in the stack; no name reads as the workspace's", () => {
    const rows = branchRows(data([branch("top", ["c"]), branch(null, ["b", "a", "gone"])]), line(), "tidy-up");
    expect(rows.map((b) => [b.title, b.rows.map((r) => r.i)])).toEqual([["top", [1]], ["tidy-up", [2, 3]]]);
    expect(branchRows(null, [], "x")).toEqual([]);
  });
  test("the one next step: pull, then push, then main's, then fetch", () => {
    const step = (d, s = line()) => { const { kind, n, on } = syncStep(d, s); return [kind, n, on]; };
    expect(step(data([branch("f", ["c"], { ahead: 1, incoming: 2 })]))).toEqual(["pull", 2, true]);
    expect(step(data([branch("f", ["c"], { ahead: 1 }), branch("g", ["b"], { ahead: 1 })]))).toEqual(["push", 2, true]);
    expect(syncStep(data([branch("f", ["c"], { ahead: 1, replaced: 1 })]), line()).title).toContain("Replaces 1 commit");
    expect(step(data([branch("f", ["c"], { published: false })]))).toEqual(["push", 0, true]);
    // Main's own commits under a branch aren't this branch's to push.
    expect(step(data([branch("f", ["c"]), branch("main", ["b"], { ahead: 1 })]))).toEqual(["fetch", 0, true]);
    expect(step(data([branch("main", ["b"], { ahead: 1 })]))).toEqual(["push", 1, true]);
    const moved = { under: { name: "main", incoming: 3 } };
    expect(step(data([branch("f", ["c"])], moved))).toEqual(["pull", 3, true]);
    expect(step(data([branch("f", ["c"], { ahead: 1 })], moved))).toEqual(["push", 1, true]);
    expect(step(data([branch("f", ["c"], { ahead: 1 })]), line({ c: { conflict: true } }))).toEqual(["push", 1, false]);
    expect(step(data([branch("f", ["c"], { ahead: 1 })], { remote: null }))).toEqual(["fetch", 0, false]);
    expect(step(null, [])).toEqual(["fetch", 0, false]);
  });
  test("files another checkout changed too", () => {
    const m = overlaps([{ name: "a", files: ["x", "y"] }, { name: "b", files: ["x"] }, { name: "old" }]);
    expect([m.get("x"), m.get("y"), m.get("z")]).toEqual([["a", "b"], ["a"], undefined]);
  });
  test("what there is to switch to", () => {
    const br = { local: [{ name: "main" }, { name: "feat" }, { name: "worktree-x" }], remote: ["origin/HEAD", "origin/main", "origin/fix/a", { name: "origin/other" }] };
    expect(switchTargets(br, "feat")).toEqual({ local: ["main"], remote: ["origin/fix/a", "origin/other"] });
    expect(switchTargets(null, "x")).toEqual({ local: [], remote: [] });
    expect(branchSlug("  my new  branch ")).toBe("my-new-branch");
  });
  test("a push someone else beat is recognized", () => {
    expect(pushRefused("Warning: The following references unexpectedly moved on the remote:")).toBe(true);
    expect(pushRefused("Error: Permission denied (publickey)")).toBe(false);
  });
});

describe("words", () => {
  test("titles and marks", () => {
    expect(changeTitle(change("x", { description: "one\n\nbody" }))).toEqual({ text: "one", missing: false });
    expect(changeTitle(change("x", { description: "" }))).toEqual({ text: "No message", missing: true });
    expect(changeBadge(change("x", { conflict: true, conflicts: ["a", "b"] }))).toMatchObject({ text: "conflict", title: "Conflicts in a, b" });
    expect(changeBadge(change("x"))).toMatchObject({ text: "↑" });
    expect(changeBadge(change("x", { pushed: true }))).toBeNull();
  });
  test("a squash asks only when both commits say something", () => {
    expect(squashMessage({ description: "top" }, { description: "below" })).toBe("below\n\ntop");
    expect(squashMessage({ description: "" }, { description: "below" })).toBeNull();
    expect(squashMessage({ description: "top" }, { description: " " })).toBeNull();
  });
  test("dropping a commit says what goes", () => {
    expect(dropCopy(change("x")).body).toContain("Its edits to 1 file go");
    expect(dropCopy(change("x", { files: [] })).body).toContain("no edits");
  });
  test("the refusal to undo file edits is recognized", () => {
    expect(undoTakesEdits("Undo would take back file edits: the last…")).toBe(true);
    expect(undoTakesEdits("Error: Nothing to undo")).toBe(false);
  });
});

describe("the card of a repo Conch can't change yet", () => {
  test("no jj: kit in Settings installs it; jj but not here: use it", () => {
    for (const c of [accessCard("needs-jj"), accessCard("read-only", { jjReady: false })]) {
      expect(c).toMatchObject({ kind: "install", action: "Open Settings", command: null });
      expect(c.body).toContain("Turn on kit in Settings");
    }
    expect(accessCard("read-only")).toMatchObject({ kind: "adopt", action: "Use jj", command: null });
    expect(accessCard("read-only", { remote: true })).toMatchObject({ action: null, command: "kit jj adopt" });
    expect(accessCard("needs-jj", { remote: true }).command).toContain("cargo install");
    expect([accessCard("jj"), accessCard("legacy")]).toEqual([null, null]);
  });
});
