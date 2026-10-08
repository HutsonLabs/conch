// The quick terminal's pure half (ui/src/quickTerm.js): the hotkey recorder's
// rules, the label it shows, and which shell the drop-down attaches to. Its
// tmux window's name and the sweep's respect for it are pinned beside the
// rest of the naming, in shellKeys.test.js and shellReconcile.test.js.
import { test, expect } from "bun:test";
import {
  QUICK_HOTKEY_DEFAULT, accelFromEvent, accelLabel, activeAnchorOf, targetKey, whereLabel,
} from "../src/quickTerm.js";

const key = (code, mods = {}) => ({
  code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods,
});

test("a keydown spells the accelerator Rust registers, modifiers in Apple's order", () => {
  expect(accelFromEvent(key("Backquote", { ctrlKey: true }))).toBe("Control+Backquote");
  expect(accelFromEvent(key("KeyK", { metaKey: true, altKey: true }))).toBe("Option+Command+KeyK");
  expect(accelFromEvent(key("Space", { ctrlKey: true, shiftKey: true }))).toBe("Control+Shift+Space");
  expect(accelFromEvent(key("F12"))).toBe("F12");
});

test("the recorder waits for a real key and refuses what would steal typing", () => {
  expect(accelFromEvent(key("ControlLeft", { ctrlKey: true }))).toBeNull(); // still holding ⌃
  expect(accelFromEvent(key("KeyA"))).toBeNull(); // bare letter: every app's
  expect(accelFromEvent(key("KeyA", { shiftKey: true }))).toBeNull(); // ⇧A is just "A"
  expect(accelFromEvent(key("IntlBackslash", { ctrlKey: true }))).toBeNull(); // no name for it
  expect(accelFromEvent(null)).toBeNull();
});

test("labels read as a menu would print them", () => {
  expect(accelLabel(QUICK_HOTKEY_DEFAULT)).toBe("⌃`");
  expect(accelLabel("Option+Command+KeyK")).toBe("⌥⌘K");
  expect(accelLabel("Command+Option+Digit1")).toBe("⌥⌘1"); // order is Apple's, not the string's
  expect(accelLabel("Control+Shift+ArrowUp")).toBe("⌃⇧↑");
  expect(accelLabel("F5")).toBe("F5");
  expect(accelLabel("Control+Mystery")).toBe("⌃Mystery");
  expect(accelLabel("")).toBe("");
});

test("every recordable accelerator labels back without its raw code", () => {
  for (const code of ["Backquote", "KeyZ", "Digit0", "Slash", "Enter", "F20", "PageDown"]) {
    const label = accelLabel(accelFromEvent(key(code, { ctrlKey: true })));
    expect(label.startsWith("⌃")).toBe(true);
    expect(label.includes(code)).toBe(code === "F20");
  }
});

const local = { id: "a1", path: "/Users/h/work/term.hut" };
const remote = { id: "a2", path: "/srv/app/", connection: { host: "box", user: "me", port: 2299 } };

test("the shell follows the backend's active anchor", () => {
  const doc = { anchors: [local, remote], activeAnchorId: "a2" };
  expect(activeAnchorOf(doc)).toBe(remote);
  expect(activeAnchorOf({ anchors: [local], activeAnchorId: null })).toBeNull();
  expect(activeAnchorOf({ anchors: [local], activeAnchorId: "gone" })).toBeNull();
  expect(activeAnchorOf(null)).toBeNull();
});

test("a project switch is a different target; the same project is not", () => {
  expect(targetKey(local)).toBe(targetKey({ ...local, id: "other" }));
  expect(targetKey(local)).not.toBe(targetKey(remote));
  expect(targetKey({ ...remote, connection: { host: "box" } })).not.toBe(targetKey(remote));
  expect(targetKey(null)).toBe("local|~");
});

test("the bar names the project, and its host when remote", () => {
  expect(whereLabel(local)).toBe("term.hut");
  expect(whereLabel(remote, (c) => `${c.user}@${c.host}`)).toBe("me@box · app");
  expect(whereLabel(null)).toBe("~");
});
