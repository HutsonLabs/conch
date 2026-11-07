import { test, expect } from "bun:test";
import { clipboardKey, exitAction } from "../src/termWindowKeys.js";

const k = (key, mods = {}) => ({ key, code: "", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });

test("a Linux terminal's clipboard keys, and Omarchy's Super+C/V (the Insert pair)", () => {
  expect(clipboardKey(k("C", { ctrlKey: true, shiftKey: true }))).toBe("copy");
  expect(clipboardKey(k("V", { ctrlKey: true, shiftKey: true }))).toBe("paste");
  expect(clipboardKey(k("Insert", { ctrlKey: true }))).toBe("copy");
  expect(clipboardKey(k("Insert", { shiftKey: true }))).toBe("paste");
});

test("everything else is the program's: ^C, ^V, plain Insert, Alt combos", () => {
  expect(clipboardKey(k("c", { ctrlKey: true }))).toBeNull();
  expect(clipboardKey(k("v", { ctrlKey: true }))).toBeNull();
  expect(clipboardKey(k("Insert"))).toBeNull();
  expect(clipboardKey(k("C", { ctrlKey: true, shiftKey: true, altKey: true }))).toBeNull();
});

test("a window closes with its program unless held", () => {
  expect(exitAction({})).toBe("close");
  expect(exitAction({ command: ["btop"] })).toBe("close");
  expect(exitAction({ hold: true })).toBe("hold");
  expect(exitAction(undefined)).toBe("close");
});
