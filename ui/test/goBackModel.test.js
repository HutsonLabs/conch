// Pins the words of "Go back to here" (ui/src/goBackModel.js).
import { test, expect } from "bun:test";
import { goBackCopy, isNewer, stepText } from "../src/goBackModel.js";

const op = (description, snapshot = false) => ({ description, snapshot });

test("steps read in Git's words", () => {
  const all = ["commit a", "describe commit a", "create bookmark x pointing to commit a", "abandon commit a", "undo: restore to operation a", "zzz"];
  expect(all.map((d) => stepText(op(d)))).toEqual([
    "Committed", "Edited a commit's message", "Made a branch", "Dropped a commit", "Undo", "Another change",
  ]);
  expect(stepText(op("snapshot working copy", true))).toBe("Edited files");
  expect(stepText({ ...op("restore to operation a"), label: "Went back to: Pulled" })).toBe("Went back to: Pulled");
  for (const d of all) expect(stepText(op(d))).not.toMatch(/bookmark|operation|describe|abandon/i);
});

test("the confirm lists what goes and says what happens on disk", () => {
  const c = goBackCopy({ undone: [op("", true), op("commit a")], disk: ["a.js"] });
  expect(c).toEqual({
    title: "Go back 2 steps?", steps: ["Edited files", "Committed"],
    body: "This changes files on disk: a.js. One Undo brings it all back.",
  });
  const many = goBackCopy({ undone: Array.from({ length: 10 }, () => op("commit a")), disk: [] });
  expect(many.steps.length).toBe(9);
  expect(many.steps.at(-1)).toBe("and 2 earlier steps");
  expect(many.body).toContain("No files on disk change");
  expect(isNewer("Something else happened since: look at the list again")).toBe(true);
});
