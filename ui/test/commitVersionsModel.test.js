// Pins the earlier versions' words (ui/src/commitVersionsModel.js).
import { test, expect } from "bun:test";
import { noDifference, restoreCopy, versionSeconds, versionText } from "../src/commitVersionsModel.js";

test("what made a version is said in Git's words, never jj's", () => {
  const say = (what) => versionText({ what, snapshot: false, count: 1 });
  expect(say("commit 4fce77f1")).toBe("Committed");
  expect(say("describe commit 4fce77f1")).toBe("Edited the message");
  expect(say("rebase commit abc and descendants")).toBe("Moved onto other commits");
  expect(say("squash commits into abc")).toBe("Combined with another commit");
  expect(say("something new in jj")).toBe("Changed");
  expect(versionText({ snapshot: true, count: 4 })).toBe("Edited files (4 times)");
  for (const w of ["describe commit a", "new empty commit", "abandon commit a", "x"]) {
    expect(say(w)).not.toMatch(/change id|bookmark|describe|operation|evolog/i);
  }
});

test("the confirm says whether files on disk change", () => {
  expect(restoreCopy("2 hours ago", []).body).toContain("Nothing on disk changes");
  const many = restoreCopy("2 hours ago", ["a", "b", "c", "d", "e", "f", "g"]).body;
  expect(many).toContain("a, b, c, d, e and 2 more files");
  expect(noDifference({ gone: true })).toContain("no longer in this repo");
  expect(noDifference({ message: true })).toContain("message");
  expect(versionSeconds({ time: "1970-01-01T00:00:10Z" })).toBe(10);
  expect(versionSeconds({ time: "" })).toBe(null);
});
