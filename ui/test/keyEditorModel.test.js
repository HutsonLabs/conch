// Pins ui/src/keyEditorModel.js: the state behind Customize keys (session E,
// settings C; Q22) — the row being edited, its keys as the list draws them
// (cap, title, note, filled combo chips: Q7), add and remove, Move up / Move
// down (the actions VoiceOver gets for the ≡ drag), recorded combos, Reset,
// whether anything changed (× asks), and what ✓ saves to
// mobile.keyRow.terminal / .editor.
import { test, expect } from "bun:test";
import { createKeyEditorModel, splitDesc, comboDraft, comboFromKey } from "../src/keyEditorModel.js";
import { DEFAULT_ROWS } from "../src/keyRow.js";

test("it opens on the row asked for, from what's stored (null is the shipped row)", () => {
  const m = createKeyEditorModel({ terminal: null, editor: ["indent", "arrows"] }, "editor");
  expect(m.at).toBe("editor");
  expect(m.ids()).toEqual(["indent", "arrows"]);
  expect(m.ids("terminal")).toEqual(DEFAULT_ROWS.terminal);
  expect(createKeyEditorModel({}, "nonsense").at).toBe("terminal");
  m.select("terminal");
  expect(m.at).toBe("terminal");
  m.select("bogus");
  expect(m.at).toBe("terminal");
});

test("a key's description splits into a title and its note, as session E draws them (\"Control · sticky\")", () => {
  expect(splitDesc("Control · sticky")).toEqual({ title: "Control", note: "sticky" });
  expect(splitDesc("Escape")).toEqual({ title: "Escape", note: "" });
  expect(splitDesc("Shift-Tab · Claude mode")).toEqual({ title: "Shift-Tab", note: "Claude mode" });
});

test("In the row: each key's cap, title, note, a filled chip for a combo, and the names VoiceOver reads", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "ctrl", "shift-tab", "arrows"] });
  const rows = m.rows();
  expect(rows.map((r) => [r.id, r.cap, r.title, r.note, r.combo])).toEqual([
    ["esc", "esc", "Escape", "", false],
    ["ctrl", "ctrl", "Control", "sticky", false],
    ["shift-tab", "⇧⇥", "Shift-Tab", "Claude mode", true],
    ["arrows", "←↑↓→", "Arrows", "", false],
  ]);
  expect(rows[2].look).toBe("chip");
  expect(rows[1].look).toBe("sticky");
  expect(rows.map((r) => r.removeLabel)).toEqual(["Remove Escape", "Remove Control", "Remove Shift-Tab", "Remove Arrows"]);
  expect(rows.map((r) => r.reorderLabel)).toEqual(["Reorder Escape", "Reorder Control", "Reorder Shift-Tab", "Reorder Arrows"]);
  expect(rows.map((r) => [r.canUp, r.canDown])).toEqual([[false, true], [true, true], [true, true], [true, false]]);
  expect(m.positionText("shift-tab")).toBe("position 3 of 4");
});

test("More keys: the catalog not in the row, each with its Add name; recorded combos read as such", () => {
  const m = createKeyEditorModel({ terminal: ["esc"] });
  const more = m.more();
  expect(more[0]).toMatchObject({ id: "ctrl", cap: "ctrl", title: "Control", addLabel: "Add Control" });
  expect(more.find((k) => k.id === "ctrl-l")).toMatchObject({ cap: "^L", title: "Clear screen", combo: true, addLabel: "Add Clear screen" });
  expect(more.some((k) => k.id === "esc")).toBe(false);
});

test("remove and add: a removed key goes back to More keys; add puts it at the end", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "ctrl", "alt"] });
  m.remove("ctrl");
  expect(m.ids()).toEqual(["esc", "alt"]);
  expect(m.more().some((k) => k.id === "ctrl")).toBe(true);
  m.add("ctrl-l");
  expect(m.ids()).toEqual(["esc", "alt", "ctrl-l"]);
  expect(m.last).toBe("ctrl-l");
  m.add("ctrl-l"); // twice is once
  m.add("not-a-key");
  expect(m.ids()).toEqual(["esc", "alt", "ctrl-l"]);
});

test("Move up / Move down: one place at a time, nothing past the ends; move(from, to) is the drag", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "ctrl", "alt", "tab"] });
  expect(m.moveUp("alt")).toBe(1);
  expect(m.ids()).toEqual(["esc", "alt", "ctrl", "tab"]);
  expect(m.moveDown("esc")).toBe(1);
  expect(m.ids()).toEqual(["alt", "esc", "ctrl", "tab"]);
  expect(m.moveUp("alt")).toBe(-1);
  expect(m.moveDown("tab")).toBe(-1);
  expect(m.last).toBe("esc");
  m.move(3, 0);
  expect(m.ids()).toEqual(["tab", "alt", "esc", "ctrl"]);
  expect(m.last).toBe("tab");
  expect(m.positionText("tab")).toBe("position 1 of 4");
});

test("the edits are per row: Terminal and Editor each keep their own", () => {
  const m = createKeyEditorModel({}, "terminal");
  m.remove("esc");
  m.select("editor");
  expect(m.ids()).toEqual(DEFAULT_ROWS.editor);
  m.remove("indent");
  expect(m.ids("terminal")).not.toContain("esc");
  expect(m.ids("editor")).not.toContain("indent");
});

test("dirty: any change to either row; undone by hand, it's clean again", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "ctrl"] });
  expect(m.dirty()).toBe(false);
  m.moveDown("esc");
  expect(m.dirty()).toBe(true);
  m.moveUp("esc");
  expect(m.dirty()).toBe(false);
  m.select("editor");
  m.remove("indent");
  expect(m.dirty()).toBe(true);
});

test("Reset to defaults puts the row being edited back to the shipped one", () => {
  const m = createKeyEditorModel({ terminal: ["esc"], editor: ["indent"] }, "terminal");
  m.reset();
  expect(m.ids()).toEqual(DEFAULT_ROWS.terminal);
  expect(m.ids("editor")).toEqual(["indent"]);
  expect(m.isDefault()).toBe(true);
  m.remove("esc");
  expect(m.isDefault()).toBe(false);
});

test("✓ saves both rows to their settings; a shipped row is stored as null", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "ctrl"], editor: null });
  m.add("ctrl-c");
  expect(m.changes()).toEqual({
    "mobile.keyRow.terminal": ["esc", "ctrl", "ctrl-c"],
    "mobile.keyRow.editor": null,
  });
  m.reset();
  expect(m.changes()["mobile.keyRow.terminal"]).toBeNull();
});

test("the preview is the row as the keyboard draws it, combos as chips", () => {
  const m = createKeyEditorModel({ terminal: ["esc", "shift-tab"] });
  expect(m.preview().map((b) => (b.bar ? "|" : `${b.label}:${b.look}`))).toEqual(["esc:plain", "|", "⇧⇥:chip"]);
});

test("Record a combo: ctrl and a key make a chip; a plain character or a repeat can't be added", () => {
  const m = createKeyEditorModel({ terminal: ["esc"] });
  expect(comboDraft(m, { ctrl: true, key: "x" })).toEqual({ id: "combo:ctrl+x", label: "^X", ok: true });
  expect(comboDraft(m, { key: "x" })).toEqual({ id: null, label: "", ok: false });
  expect(comboDraft(m, { ctrl: true, alt: true, key: "f5" })).toMatchObject({ label: "⌥^F5", ok: true });
  expect(m.addCombo({ ctrl: true, key: "x" })).toBe("combo:ctrl+x");
  expect(m.ids()).toEqual(["esc", "combo:ctrl+x"]);
  expect(comboDraft(m, { ctrl: true, key: "x" }).ok).toBe(false);
  expect(m.addCombo({ ctrl: true, key: "x" })).toBeNull();
  expect(m.rows()[1]).toMatchObject({ cap: "^X", title: "Recorded combo", combo: true });
});

test("a chord pressed on a hardware keyboard becomes the combo's parts; a bare modifier or plain typing doesn't", () => {
  expect(comboFromKey({ key: "x", ctrlKey: true })).toEqual({ ctrl: true, alt: false, shift: false, key: "x" });
  expect(comboFromKey({ key: "F5", shiftKey: true })).toEqual({ ctrl: false, alt: false, shift: true, key: "f5" });
  expect(comboFromKey({ key: "ArrowLeft", altKey: true })).toEqual({ ctrl: false, alt: true, shift: false, key: "left" });
  expect(comboFromKey({ key: "Control", ctrlKey: true })).toBeNull();
  expect(comboFromKey({ key: "a" })).toBeNull();
  expect(comboFromKey({ key: "Tab", shiftKey: true })).toEqual({ ctrl: false, alt: false, shift: true, key: "tab" });
});
