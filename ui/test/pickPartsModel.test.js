// Pins what the picker of a commit's parts sends (ui/src/pickPartsModel.js).
import { test, expect } from "bun:test";
import { createPick, fileState, pickText, setFile, setLine, setUnit, toPicks, unitState, verdict } from "../src/pickPartsModel.js";

const files = () => [
  { path: "a", linesPickable: true, units: [{ lines: [" x", "-old", "+new", "+more", " y"] }, { lines: ["+z"] }] },
  { path: "b.png", linesPickable: false, units: [{ whole: "Binary file", lines: [] }] },
];

test("states go from none to some to all, and back", () => {
  const p = createPick(files());
  expect(p.map(fileState)).toEqual(["none", "none"]);
  setLine(p[0].units[0], 2, true);
  expect([unitState(p[0].units[0]), unitState(p[0].units[1]), fileState(p[0])]).toEqual(["some", "none", "some"]);
  setLine(p[0].units[0], 1, true);
  setLine(p[0].units[0], 3, true);
  expect([unitState(p[0].units[0]), fileState(p[0])]).toEqual(["all", "some"]);
  setUnit(p[0].units[1], true);
  expect(fileState(p[0])).toBe("all");
  setFile(p[0], false);
  expect(fileState(p[0])).toBe("none");
});

test("only what is chosen is sent, whole where it is whole", () => {
  const p = createPick(files());
  expect(verdict(p)).toMatchObject({ ok: false, why: "Choose something first" });
  setLine(p[0].units[0], 3, true);
  setLine(p[0].units[0], 1, true);
  setUnit(p[0].units[1], true);
  setFile(p[1], true);
  expect(toPicks(p)).toEqual([{ path: "a", units: [{ unit: 0, lines: [1, 3] }, { unit: 1 }] }, { path: "b.png" }]);
  expect(pickText(p)).toBe("2 files, 3 lines");
  expect(verdict(p).ok).toBe(true);
  setFile(p[0], true);
  expect(verdict(p).why).toContain("everything");
  expect(toPicks(p)).toEqual([{ path: "a" }, { path: "b.png" }]);
});

test("a list of files alone is chosen by file", () => {
  const p = createPick([{ path: "a", status: "M" }, { path: "b", status: "A" }]);
  setFile(p[1], true);
  expect(toPicks(p)).toEqual([{ path: "b" }]);
  expect(pickText(p)).toBe("1 file");
});
