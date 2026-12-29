import { describe, expect, test } from "bun:test";
import {
  abandonCopy, accessCard, changeBadges, changeCan, changeTitle, filterStack, laneView, liveFiles, menuLabel, opSeconds, opText,
  squashMessage, targetsFor, undoTakesEdits, withLiveFiles,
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

describe("words", () => {
  test("titles, badges and menu labels", () => {
    expect(changeTitle(change("x", { description: "one\n\nbody" }))).toEqual({ text: "one", missing: false });
    expect(changeTitle(change("x", { description: "" }))).toEqual({ text: "No description", missing: true });
    const b = changeBadges(change("x", { conflict: true, empty: true, conflicts: ["a", "b"] }));
    expect(b.map((x) => x.text)).toEqual(["conflict", "empty"]);
    expect(b[0].title).toBe("Conflicts in a, b");
    expect(menuLabel(change("kxyzkxyzkxyz", { description: "", current: true }))).toBe("kxyzkxyz  working copy");
  });
  test("a squash asks only when both changes say something", () => {
    expect(squashMessage({ description: "top" }, { description: "below" })).toBe("below\n\ntop");
    expect(squashMessage({ description: "" }, { description: "below" })).toBeNull();
    expect(squashMessage({ description: "top" }, { description: " " })).toBeNull();
  });
  test("abandoning @ says the files leave the disk", () => {
    expect(abandonCopy(change("x", { current: true })).body).toContain("and the disk");
    expect(abandonCopy(change("x")).body).not.toContain("disk");
    expect(abandonCopy(change("x", { files: [] })).body).toContain("no edits");
  });
  test("operations read without full ids", () => {
    expect(opText({ snapshot: true, description: "snapshot working copy" })).toBe("Edited files");
    expect(opText({ description: `describe commit ${"ab".repeat(20)}` })).toBe("Describe commit abababab");
    expect(opSeconds({ time: "2026-12-28T22:41:48.625-06:00" })).toBe(1798519308);
    expect(opSeconds({ time: "" })).toBeNull();
  });
  test("a lane lands only with work and a target", () => {
    expect(laneView({ pending: 2, target: "main", conflict: false })).toMatchObject({ text: "2 changes pending", land: true });
    expect(laneView({ pending: 2, target: null }).land).toBe(false);
    expect(laneView({ pending: 0, target: "main" })).toMatchObject({ text: "nothing pending", land: false, quiet: true });
  });
  test("the refusal to undo file edits is recognized", () => {
    expect(undoTakesEdits("Undo would take back file edits: the last…")).toBe(true);
    expect(undoTakesEdits("Error: Nothing to undo")).toBe(false);
  });
});

describe("the read-only card", () => {
  test("plain git offers jj, a host without jj says how to install it", () => {
    expect(accessCard("read-only")).toMatchObject({ action: "Use jj", command: null });
    expect(accessCard("read-only", { remote: true })).toMatchObject({ action: null, command: "kit jj adopt" });
    expect(accessCard("needs-jj")).toMatchObject({ action: null, command: "brew install jj" });
    expect(accessCard("needs-jj", { remote: true }).command).toContain("cargo install");
    expect([accessCard("jj"), accessCard("legacy")]).toEqual([null, null]);
  });
});
