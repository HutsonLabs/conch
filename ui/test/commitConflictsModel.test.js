// Pins how conflicts are settled (ui/src/commitConflictsModel.js).
import { test, expect } from "bun:test";
import {
  choices, conflictKey, edited, keepCopy, keepPlan, leftCount, leftText, openHint, saveState, shortLabels, shownText, sideChoices,
} from "../src/commitConflictsModel.js";

const c = { sides: ["theirs\n", "mine"], original: "was\r\n" };

test("what is shown is what the choice stands for, each piece on its own line", () => {
  expect(shownText(c, null)).toBe("");
  expect(shownText(c, { take: [1, 2] })).toBe("theirs\nmine");
  expect(shownText(c, { take: [2, 1] })).toBe("mine\ntheirs\n");
  expect(shownText(c, { take: [0] })).toBe("was\n");
  const kept = { take: [2] };
  expect(edited(c, kept, "mine")).toBe(kept);
  expect(edited(c, kept, "mine too")).toEqual({ text: "mine too" });
  expect(edited(c, null, "")).toEqual({ text: "" });
});

test("sides are named by where they come from", () => {
  expect(shortLabels(["main", "Your commit: Fix"])).toEqual(["main", "your commit"]);
  expect(shortLabels(["Your commit: A", "Your commit: B"])).toEqual(["“A”", "“B”"]);
  expect(shortLabels(["Your commit: A", "Your commit: A"])).toEqual(["side 1", "side 2"]);
  expect(choices(["main", "Your commit: Fix"]).map((x) => x.label)).toEqual([
    "Use main", "Use your commit", "Both, main first", "Both, your commit first", "Use the original",
  ]);
  expect(sideChoices({ labels: ["main", "Your commit: Fix"], deletes: 0 }).map((x) => x.label))
    .toEqual(["Delete the file, as main does", "Use the whole file from your commit"]);
});

test("the count and the save button follow the drafts", () => {
  const files = [{ path: "a", kind: "text", conflicts: [c, { ...c, original: "x" }] }, { path: "b", kind: "sides", conflicts: [] }];
  const drafts = new Map([[conflictKey("a", c), { take: [1] }]]);
  expect(leftCount(files, (p, x) => drafts.get(conflictKey(p, x)))).toBe(2);
  expect([leftText(1), leftText(0)]).toEqual(["1 conflict left", "Every conflict is settled"]);
  expect(saveState([null, null])).toEqual({ label: "Save", disabled: true });
  expect(saveState([{ take: [1] }, null])).toEqual({ label: "Save 1 of 2", disabled: false });
  expect(saveState([{ take: [1] }, { text: "" }])).toEqual({ label: "Save", disabled: false });
  expect(openHint(false)).toContain("Move part of this to");
});

test("keeping one version names the others, unless one has to stay", () => {
  const v = [{ commit: "a", description: "A" }, { commit: "b", description: "B", stays: "It is your working copy" }];
  expect(keepPlan(v, "b")).toEqual({ drop: ["a"] });
  expect(keepPlan(v, "a").why).toContain("It is your working copy");
  expect(keepCopy(v[0], 1).body).toContain("the other version goes");
});
