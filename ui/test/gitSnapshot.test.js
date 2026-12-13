// The snapshot→state mapping the sidebar and titlebar hang off (#53): the
// git://status payload is the backend's one source of truth now, so getting
// these folds wrong would corrupt every git readout at once.
import { describe, expect, test } from "bun:test";
import {
  snapshotMaps, rollUpDirStats, bannerFor, isNotRepo, aheadBehind, snapVcs, indexActions, vcsMode,
  commitEnabled, historyActions, needsBookmark, pushNameProblem,
} from "../src/gitSnapshot.js";

const entry = (path, status, extra = {}) => ({
  path,
  status,
  index: "",
  work: status,
  conflicted: false,
  orig: null,
  ...extra,
});

describe("snapshotMaps", () => {
  test("maps entries to path→status and collects every ancestor dir", () => {
    const m = snapshotMaps({
      entries: [entry("src/a/deep/file.js", "M"), entry("top.txt", "A")],
      stats: { files: [] },
    });
    expect(m.files.get("src/a/deep/file.js")).toBe("M");
    expect(m.files.get("top.txt")).toBe("A");
    expect([...m.dirs].sort()).toEqual(["src", "src/a", "src/a/deep"]);
  });

  test("an untracked directory (trailing slash) marks itself and ancestors", () => {
    const m = snapshotMaps({ entries: [entry("build/out/", "U")], stats: { files: [] } });
    expect(m.files.get("build/out/")).toBe("U");
    expect(m.dirs.has("build/out")).toBe(true);
    expect(m.dirs.has("build")).toBe(true);
  });

  test("per-file churn lands in stats and rolls up into dirStats", () => {
    const m = snapshotMaps({
      entries: [entry("a/b.js", "M")],
      stats: { files: [{ path: "a/b.js", added: 3, deleted: 1 }, { path: "a/c/d.js", added: 2, deleted: 0 }] },
    });
    expect(m.stats.get("a/b.js")).toEqual({ added: 3, deleted: 1 });
    expect(m.dirStats.get("a")).toEqual({ added: 5, deleted: 1 });
    expect(m.dirStats.get("a/c")).toEqual({ added: 2, deleted: 0 });
  });

  test("tolerates a null/empty snapshot", () => {
    const m = snapshotMaps(null);
    expect(m.entries).toEqual([]);
    expect(m.files.size).toBe(0);
    expect(m.dirs.size).toBe(0);
    expect(m.stats.size).toBe(0);
    expect(m.dirStats.size).toBe(0);
  });
});

describe("rollUpDirStats", () => {
  test("root-level files contribute to no directory", () => {
    const out = rollUpDirStats(new Map([["file.js", { added: 4, deleted: 4 }]]));
    expect(out.size).toBe(0);
  });
});

describe("bannerFor", () => {
  test("error wins over op", () => {
    expect(bannerFor({ error: "boom", op: "rebase" })).toEqual({ kind: "err", text: "boom" });
  });
  test("op alone reads as in-progress", () => {
    expect(bannerFor({ error: null, op: "merge" })).toEqual({ kind: "op", text: "merge in progress" });
  });
  test("a folder outside any repo is no banner — the git view is disabled instead", () => {
    const error = "fatal: not a git repository (or any of the parent directories): .git";
    expect(bannerFor({ error, op: null })).toBeNull();
    expect(isNotRepo({ error })).toBe(true);
    expect(isNotRepo({ error: "fatal: unable to read tree" })).toBe(false);
    expect(isNotRepo({ error: null })).toBe(false);
    expect(isNotRepo(null)).toBe(false);
  });
  test("clean snapshot means no banner", () => {
    expect(bannerFor({ error: null, op: null })).toBeNull();
    expect(bannerFor(null)).toBeNull();
  });
});

describe("aheadBehind", () => {
  test("no upstream is silence, even with stale counts", () => {
    expect(aheadBehind({ upstream: null, ahead: 2, behind: 1 })).toBe("");
  });
  test("in sync with upstream is silence", () => {
    expect(aheadBehind({ upstream: "origin/main", ahead: 0, behind: 0 })).toBe("");
  });
  test("ahead and behind render as ↑N ↓M", () => {
    expect(aheadBehind({ upstream: "origin/main", ahead: 2, behind: 1 })).toBe("↑2 ↓1");
    expect(aheadBehind({ upstream: "origin/main", ahead: 2, behind: 0 })).toBe("↑2");
    expect(aheadBehind({ upstream: "origin/main", ahead: 0, behind: 3 })).toBe("↓3");
  });
  test("null ahead/behind with an upstream reads as nothing to say", () => {
    expect(aheadBehind({ upstream: "origin/main", ahead: null, behind: null })).toBe("");
  });
});

// jj (Jujutsu) workspaces: the snapshot says "jj", and the git view hides
// what needs git's index (staging, hunks, stashes).
describe("vcs", () => {
  test("a snapshot is jj only when it says so", () => {
    expect(snapVcs({ vcs: "jj" })).toBe("jj");
    expect(snapVcs({ vcs: "git" })).toBe("git");
    expect(snapVcs({})).toBe("git"); // an older backend
    expect(snapVcs(null)).toBe("git");
  });

  test("jj hides staging and stashes; git keeps them", () => {
    expect(indexActions("jj")).toEqual({ stage: false, stash: false });
    expect(indexActions("git")).toEqual({ stage: true, stash: true });
    expect(indexActions(snapVcs(undefined))).toEqual({ stage: true, stash: true });
  });

  test("the setting goes to the backend as auto or git", () => {
    expect(vcsMode("git")).toBe("git");
    expect(vcsMode("auto")).toBe("auto");
    expect(vcsMode(undefined)).toBe("auto");
    expect(vcsMode("jj")).toBe("auto");
  });
});

describe("commitEnabled", () => {
  const staged = [entry("a.txt", "M", { index: "M", work: "" })];
  const unstaged = [entry("b.txt", "M")];
  test("git needs a message and something staged, unless amending", () => {
    expect(commitEnabled({ vcs: "git", message: "x", amend: false, entries: staged })).toBe(true);
    expect(commitEnabled({ vcs: "git", message: "x", amend: false, entries: unstaged })).toBe(false);
    expect(commitEnabled({ vcs: "git", message: " ", amend: false, entries: staged })).toBe(false);
    expect(commitEnabled({ vcs: "git", message: "x", amend: true, entries: [] })).toBe(true);
    expect(commitEnabled({ vcs: "git", message: "", amend: true, entries: [] })).toBe(false);
  });
  test("jj needs a message and any change; an amend needs neither", () => {
    expect(commitEnabled({ vcs: "jj", message: "x", amend: false, entries: unstaged })).toBe(true);
    expect(commitEnabled({ vcs: "jj", message: "x", amend: false, entries: staged })).toBe(true);
    expect(commitEnabled({ vcs: "jj", message: "x", amend: false, entries: [] })).toBe(false);
    expect(commitEnabled({ vcs: "jj", message: "", amend: false, entries: unstaged })).toBe(false);
    expect(commitEnabled({ vcs: "jj", message: "", amend: true, entries: [] })).toBe(true);
  });
});

describe("historyActions", () => {
  test("git offers reset, jj offers undo in its place", () => {
    expect(historyActions("git")).toEqual(["revert", "reset"]);
    expect(historyActions("jj")).toEqual(["revert", "undo"]);
    expect(historyActions(undefined)).toEqual(["revert", "reset"]);
  });
});

describe("jj push bookmarks", () => {
  test("the backend's no-bookmark refusal is recognized", () => {
    expect(needsBookmark("No bookmark on @- to push: name one to create it there")).toBe(true);
    expect(needsBookmark(new Error("No bookmark on @- to push: name one"))).toBe(true);
    expect(needsBookmark("rejected: non-fast-forward")).toBe(false);
    expect(needsBookmark(null)).toBe(false);
  });
  test("names are checked as they're typed", () => {
    expect(pushNameProblem("feat/parser")).toBeNull();
    expect(pushNameProblem("fix-1", "main")).toBeNull();
    expect(pushNameProblem("")).toMatch(/Name/);
    expect(pushNameProblem("main", "main")).toMatch(/integration branch/);
    expect(pushNameProblem("worktree-abc")).toMatch(/worktree-/);
    for (const bad of ["a b", "-x", "a..b", "a~1", "a^", "a:b", "x?", "x*", "[x", "a.lock", "a/", "/a", "a.", ".a", "a/.b", "@", "a@{1}", "a//b"]) {
      expect(pushNameProblem(bad)).toBe("Not a valid branch name");
    }
  });
});
