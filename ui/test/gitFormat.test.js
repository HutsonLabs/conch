// Pins the git history/blame formatters (ui/src/gitFormat.js): ref → pill
// mapping, commit tab titles, relative dates and the blame status line.
import { test, expect } from "bun:test";
import { refPills, commitTitle, relDate, formatBlame } from "../src/gitFormat.js";

test("refPills maps HEAD arrow, tags, remotes and branches", () => {
  expect(refPills(["HEAD -> main", "origin/main", "tag: v1.2.0", "feature"])).toEqual([
    { kind: "head", label: "HEAD" },
    { kind: "branch", label: "main" },
    { kind: "remote", label: "origin/main" },
    { kind: "tag", label: "v1.2.0" },
    { kind: "branch", label: "feature" },
  ]);
});

test("refPills handles detached HEAD and empty refs", () => {
  expect(refPills(["HEAD"])).toEqual([{ kind: "head", label: "HEAD" }]);
  expect(refPills([])).toEqual([]);
  expect(refPills(null)).toEqual([]);
  expect(refPills(["", "  "])).toEqual([]);
});

test("commitTitle is shortHash + subject, with file basename when per-file", () => {
  const meta = { shortHash: "abc1234", subject: "fix the thing" };
  expect(commitTitle(meta)).toBe("abc1234 fix the thing");
  expect(commitTitle(meta, "src/deep/tree.js")).toBe("abc1234 fix the thing · tree.js");
});

test("relDate renders a coarse relative age", () => {
  const now = 1_000_000;
  expect(relDate(now - 30, now)).toBe("now");
  expect(relDate(now - 3 * 86400, now)).toBe("3d ago");
  expect(relDate(0, now)).toBe("");
  // Future dates (clock skew) clamp to "now" rather than going negative.
  expect(relDate(now + 500, now)).toBe("now");
});

test("formatBlame composes hash, author, age and subject", () => {
  const now = 1_000_000;
  const b = {
    shortHash: "abc1234", author: "Ada Lovelace",
    date: now - 3 * 86400, subject: "invent programming", isUncommitted: false,
  };
  expect(formatBlame(b, now)).toBe("abc1234 Ada Lovelace, 3d ago · invent programming");
});

test("formatBlame degrades without author/date/subject", () => {
  const now = 1_000_000;
  expect(formatBlame({ shortHash: "abc1234", isUncommitted: false }, now)).toBe("abc1234");
  expect(formatBlame({ shortHash: "abc1234", subject: "s", isUncommitted: false }, now))
    .toBe("abc1234 · s");
});

test("formatBlame says Uncommitted changes and handles null", () => {
  expect(formatBlame({ isUncommitted: true })).toBe("Uncommitted changes");
  expect(formatBlame(null)).toBe("");
});
