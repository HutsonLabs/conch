import { describe, expect, test } from "bun:test";
import { branchCrumb, branchName, projectName } from "../src/whereLabel.js";

describe("the project crumb", () => {
  test("is the folder, or the repo a workspace belongs to", () => {
    expect(projectName("/code/conch/")).toBe("conch");
    expect(projectName("/code/conch/.worktrees/tidy-up")).toBe("conch");
    expect(projectName("/")).toBe("/");
  });
});

describe("the branch crumb", () => {
  const jj = (branch, more = {}) => ({ vcs: "jj", detached: true, branch, ...more });
  test("names the branch", () => {
    expect(branchCrumb(jj("main"), "/code/conch")).toEqual({ text: "main", title: "On main\nClick to switch branch" });
  });
  test("says a workspace's name is a workspace's", () => {
    const c = branchCrumb(jj("tidy-up"), "/code/conch/.worktrees/tidy-up");
    expect(c.text).toBe("tidy-up");
    expect(c.title).toStartWith("Workspace tidy-up: ");
    expect(branchCrumb(jj("topic"), "/code/conch/.worktrees/tidy-up").title).toStartWith("On topic, in workspace tidy-up");
  });
  test("is never blank in a repo", () => {
    expect(branchCrumb(jj(null), "/code/x").text).toBe("no branch");
    expect(branchCrumb({ branch: "HEAD" }, "/code/x").text).toBe("no branch");
    expect(branchName({ branch: "HEAD" })).toBe(null);
  });
  test("carries the operation in progress", () => {
    expect(branchCrumb(jj("main"), "/x", "rebasing").text).toBe("main · rebasing");
    expect(branchCrumb(jj(null), "/x", "rebasing").text).toBe("rebasing");
  });
  test("is blank outside a repo and before a snapshot", () => {
    expect(branchCrumb(null, "/x").text).toBe("");
    expect(branchCrumb({ branch: null, detached: false, error: "not a git repository" }, "/x").text).toBe("");
  });
});
