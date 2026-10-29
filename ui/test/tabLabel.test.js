// Pins ui/src/tabLabel.js: a desktop terminal tab's rename (#23) — a fixed
// name that OSC 0/2 can't move, or a prefix worn ahead of the live title —
// and how it rides along with the tab's split tree in uistate.
import { test, expect } from "bun:test";
import { makeLabel, labelledTitle, packLabels, unpackLabel, editValue } from "../src/tabLabel.js";

test("no label is the automatic title, untouched", () => {
  expect(labelledTitle("zsh", null)).toBe("zsh");
  expect(labelledTitle("Shell 3", undefined)).toBe("Shell 3");
});

test("a name replaces the title outright", () => {
  expect(labelledTitle("zsh", makeLabel("name", "db"))).toBe("db");
});

test("an OSC title change while a name is pinned changes nothing", () => {
  // The shell keeps re-titling per command; the pinned name has to hold.
  const pinned = makeLabel("name", "release build");
  expect(labelledTitle("vim notes.md", pinned)).toBe("release build");
  expect(labelledTitle("ssh db-01", pinned)).toBe("release build");
});

test("a prefix rides ahead of the live title and follows it", () => {
  const prod = makeLabel("prefix", "prod");
  expect(labelledTitle("ssh db-01", prod)).toBe("prod: ssh db-01");
  expect(labelledTitle("htop", prod)).toBe("prod: htop");
});

test("a prefix typed with its own colon doesn't double it", () => {
  expect(labelledTitle("ssh db-01", makeLabel("prefix", "prod:"))).toBe("prod: ssh db-01");
  expect(labelledTitle("ssh db-01", makeLabel("prefix", "  prod :  "))).toBe("prod: ssh db-01");
});

test("an empty name or prefix is a reset back to the automatic title", () => {
  expect(makeLabel("name", "")).toBeNull();
  expect(makeLabel("prefix", "   ")).toBeNull();
  expect(makeLabel("prefix", ":")).toBeNull();
  expect(makeLabel("name", null)).toBeNull();
});

test("text is trimmed and an unknown mode is no label", () => {
  expect(makeLabel("name", "  db  ")).toEqual({ mode: "name", text: "db" });
  expect(makeLabel("title", "db")).toBeNull();
});

test("the edit field starts from what the mode means", () => {
  // Naming starts from what the tab says now; a prefix from the current one.
  expect(editValue("name", null, "zsh")).toBe("zsh");
  expect(editValue("name", makeLabel("name", "db"), "db")).toBe("db");
  expect(editValue("prefix", null, "zsh")).toBe("");
  expect(editValue("prefix", makeLabel("prefix", "prod"), "prod: zsh")).toBe("prod");
  // Switching a named tab to a prefix doesn't offer the name as the prefix.
  expect(editValue("prefix", makeLabel("name", "db"), "db")).toBe("");
});

test("persistence round-trips, index for index with the split trees", () => {
  const labels = [null, makeLabel("name", "db"), makeLabel("prefix", "prod")];
  const stored = JSON.parse(JSON.stringify(packLabels(labels)));
  expect(stored.length).toBe(3);
  expect(stored.map(unpackLabel)).toEqual(labels);
});

test("a workspace with no labels stores nothing", () => {
  expect(packLabels([null, null])).toBeNull();
  expect(packLabels([])).toBeNull();
});

test("malformed stored labels read as none rather than throwing", () => {
  for (const bad of [undefined, null, 0, "db", [], {}, { m: "x", t: "db" }, { m: "name", t: "" }, { m: "name", t: 5 }])
    expect(unpackLabel(bad)).toBeNull();
});
