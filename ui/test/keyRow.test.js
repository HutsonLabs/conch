// Pins ui/src/keyRow.js: the phone's two key rows (docs/mockups/ios 08–10) —
// what each ships with, what a customised row expands to, the bytes the
// terminal row sends, the editor row's actions, recorded combos, and the
// sticky Ctrl and Alt.
import { test, expect } from "bun:test";
import {
  CATALOG, DEFAULT_ROWS, ROW_SETTING, rowButtons, normalizeRow, moreKeys, moveKey, storedRow,
  keyBytes, ctrlByte, createKeyRow, comboId, parseCombo, comboLabel, comboBytes, editorAction, itemOf, stickyLabel,
} from "../src/keyRow.js";

const drawn = (kind, ids) => rowButtons(kind, ids).map((b) => (b.bar ? "|" : b.label)).join(" ");

test("the terminal row ships as drawn in session B: esc on its own, mods, arrows, the TUI symbols, the combos", () => {
  expect(drawn("terminal", DEFAULT_ROWS.terminal)).toBe("esc | ctrl alt tab | ← ↑ ↓ → | / ! | ~ - : | ^C ^D ^Z ^R");
  expect(rowButtons("terminal", DEFAULT_ROWS.terminal).filter((b) => b.combo).map((b) => b.label)).toEqual(["^C", "^D", "^Z", "^R"]);
});

test("the editor row ships as drawn in 09: indent, arrows, undo/redo, brackets and operators, no esc or ctrl", () => {
  expect(drawn("editor", DEFAULT_ROWS.editor)).toBe("⇥ ⇤ | ← ↑ ↓ → | undo redo | ( ) { } [ ] \" ' ; = < >");
  expect(DEFAULT_ROWS.editor).not.toContain("esc");
  expect(DEFAULT_ROWS.editor.some((id) => /ctrl/.test(id))).toBe(false);
});

test("each row is one setting, and the shipped row is stored as null", () => {
  expect(ROW_SETTING).toEqual({ terminal: "mobile.keyRow.terminal", editor: "mobile.keyRow.editor" });
  expect(storedRow("terminal", [...DEFAULT_ROWS.terminal])).toBeNull();
  expect(storedRow("terminal", ["esc", "ctrl"])).toEqual(["esc", "ctrl"]);
});

test("a stored row is cleaned: unknown ids and repeats dropped, anything that isn't a list is the default", () => {
  expect(normalizeRow("terminal", null)).toEqual(DEFAULT_ROWS.terminal);
  expect(normalizeRow("terminal", "esc")).toEqual(DEFAULT_ROWS.terminal);
  expect(normalizeRow("terminal", ["esc", "nope", "esc", "ctrl-c", "combo:ctrl+alt+x", "combo:bogus+x"]))
    .toEqual(["esc", "ctrl-c", "combo:ctrl+alt+x"]);
  expect(normalizeRow("editor", ["indent", "ctrl-c"])).toEqual(["indent"]); // a terminal key isn't an editor key
});

test("More keys is the catalog minus the row; removing a key puts it back there", () => {
  const row = DEFAULT_ROWS.terminal.filter((id) => id !== "alt");
  const more = moreKeys("terminal", row).map((k) => k.id);
  expect(more[0]).toBe("alt");
  for (const id of ["shift-tab", "ctrl-l", "ctrl-a", "ctrl-e", "ctrl-u", "ctrl-w", "fkeys", "home-end", "pages"])
    expect(more).toContain(id);
  expect(more).not.toContain("esc");
  expect(CATALOG.terminal.find((k) => k.id === "fkeys").keys).toHaveLength(12);
});

test("a drag moves a key ahead of its neighbour", () => {
  expect(moveKey(["slash", "bang", "dash"], 2, 1)).toEqual(["slash", "dash", "bang"]);
  expect(moveKey(["a", "b"], 0, 9)).toEqual(["b", "a"]);
  expect(moveKey(["a", "b"], 5, 0)).toEqual(["a", "b"]);
});

test("arrows are CSI normally, SS3 under application cursor keys, xterm's modifier parameter otherwise", () => {
  expect(keyBytes("up")).toBe("\x1b[A");
  expect(keyBytes("left", { appCursor: true })).toBe("\x1bOD");
  expect(keyBytes("right", { ctrl: true })).toBe("\x1b[1;5C");
  expect(keyBytes("right", { alt: true })).toBe("\x1b[1;3C");
  expect(keyBytes("home")).toBe("\x1b[H");
  expect(keyBytes("pgdn")).toBe("\x1b[6~");
  expect(keyBytes("f1")).toBe("\x1bOP");
  expect(keyBytes("f5")).toBe("\x1b[15~");
  expect(keyBytes("f12")).toBe("\x1b[24~");
  expect(keyBytes("esc")).toBe("\x1b");
  expect(keyBytes("tab")).toBe("\t");
  expect(keyBytes("tab", { shift: true })).toBe("\x1b[Z");
  expect(keyBytes("nope")).toBe("");
});

test("Ctrl+letter is its C0 code, either case; the punctuation chords are a terminal's", () => {
  expect(ctrlByte("c")).toBe("\x03");
  expect(ctrlByte("C")).toBe("\x03");
  expect(ctrlByte("z")).toBe("\x1a");
  expect(ctrlByte("[")).toBe("\x1b");
  expect(ctrlByte(" ")).toBe("\x00");
  expect(ctrlByte("?")).toBe("\x7f");
  expect(ctrlByte("é")).toBeNull();
  expect(ctrlByte("ab")).toBeNull();
});

test("the row's keys send what they say: symbols as typed, combos as their control codes", () => {
  const row = createKeyRow();
  expect(row.press("slash")).toBe("/");
  expect(row.press("pipe")).toBe("|");
  expect(row.press("ctrl-c")).toBe("\x03");
  expect(row.press("ctrl-r")).toBe("\x12");
  expect(row.press("shift-tab")).toBe("\x1b[Z");
  expect(row.press("up")).toBe("\x1b[A");
  expect(row.press("f2")).toBe("\x1bOQ");
});

test("Ctrl is sticky: one tap modifies the next key only, two lock it, three release", () => {
  const row = createKeyRow();
  expect(row.press("ctrl")).toBe("");
  expect(row.ctrl).toBe("once");
  expect(row.consume("c")).toBe("\x03");
  expect(row.ctrl).toBe("off");
  expect(row.consume("c")).toBeNull(); // spent: goes through as typed

  row.press("ctrl");
  row.press("ctrl");
  expect(row.ctrl).toBe("lock");
  expect(row.consume("a")).toBe("\x01");
  expect(row.consume("e")).toBe("\x05");
  expect(row.press("up")).toBe("\x1b[1;5A");
  expect(row.ctrl).toBe("lock");
  row.press("ctrl");
  expect(row.ctrl).toBe("off");
});

test("Alt is sticky too, and is an ESC prefix; with Ctrl it wraps the control code", () => {
  const row = createKeyRow();
  row.press("alt");
  expect(row.alt).toBe("once");
  expect(row.consume("b")).toBe("\x1bb");
  expect(row.alt).toBe("off");
  row.press("alt");
  row.press("ctrl");
  expect(row.consume("x")).toBe("\x1b\x18");
  expect([row.ctrl, row.alt]).toEqual(["off", "off"]);
  row.press("alt");
  expect(row.press("dash")).toBe("\x1b-");
});

test("an armed modifier lets a word (autocorrect, a paste) through untouched and stays armed", () => {
  const row = createKeyRow();
  row.press("ctrl");
  expect(row.consume("hello")).toBeNull();
  expect(row.ctrl).toBe("once");
  expect(row.press("left")).toBe("\x1b[1;5D");
  expect(row.ctrl).toBe("off");
});

test("a recorded combo has one id per chord, reads like the row's own, and sends its chord", () => {
  expect(comboId({ ctrl: true, key: "x" })).toBe("combo:ctrl+x");
  expect(comboId({ alt: true, ctrl: true, key: "X" })).toBe("combo:ctrl+alt+x");
  expect(comboId({ key: "x" })).toBeNull(); // a plain letter is typing, not a combo
  expect(comboId({ key: "f5" })).toBe("combo:f5");
  expect(comboId({ ctrl: true, key: "nonsense" })).toBeNull();
  expect(parseCombo("combo:ctrl+alt+x")).toEqual({ ctrl: true, alt: true, shift: false, key: "x" });
  expect(parseCombo("combo:alt+ctrl+x")).toBeNull(); // not the canonical order: not an id we wrote
  expect(comboLabel(parseCombo("combo:ctrl+x"))).toBe("^X");
  expect(comboLabel(parseCombo("combo:ctrl+alt+x"))).toBe("⌥^X");
  expect(comboBytes(parseCombo("combo:ctrl+x"))).toBe("\x18");
  expect(comboBytes(parseCombo("combo:alt+b"))).toBe("\x1bb");
  expect(comboBytes(parseCombo("combo:shift+left"))).toBe("\x1b[1;2D");
  expect(itemOf("terminal", "combo:ctrl+x")).toMatchObject({ label: "^X", combo: true });
  expect(createKeyRow().press("combo:ctrl+x")).toBe("\x18");
});

test("the editor row's keys are text, the editor's commands, or keystrokes through its keymap", () => {
  expect(editorAction("ch:(")).toEqual({ text: "(" });
  expect(editorAction("indent")).toEqual({ cmd: "indent" });
  expect(editorAction("undo")).toEqual({ cmd: "undo" });
  expect(editorAction("left")).toEqual({ key: "ArrowLeft" });
  expect(editorAction("pgdn")).toEqual({ key: "PageDown" });
  expect(editorAction("esc")).toEqual({ key: "Escape" });
  expect(editorAction("combo:ctrl+d")).toEqual({ key: "d", ctrl: true, alt: false, shift: false });
  expect(editorAction("nope")).toBeNull();
});

test("combo keys are filled chips, not peach (Q7: peach means waiting); the sticky mods and the rest are plain", () => {
  const bs = rowButtons("terminal", [...DEFAULT_ROWS.terminal, "combo:ctrl+x"]).filter((b) => !b.bar);
  const looks = Object.fromEntries(bs.map((b) => [b.key, b.look]));
  for (const k of ["ctrl-c", "ctrl-d", "ctrl-z", "ctrl-r", "combo:ctrl+x"]) expect(looks[k]).toBe("chip");
  for (const k of ["ctrl", "alt"]) expect(looks[k]).toBe("sticky");
  for (const k of ["esc", "tab", "left", "slash", "colon"]) expect(looks[k]).toBe("plain");
  expect(rowButtons("editor", DEFAULT_ROWS.editor).filter((b) => !b.bar).every((b) => b.look === "plain")).toBe(true);
});

test("a sticky modifier says its state to VoiceOver as well as by shape: Control, locked", () => {
  expect(stickyLabel("ctrl", "off")).toBe("Control");
  expect(stickyLabel("ctrl", "once")).toBe("Control, next key");
  expect(stickyLabel("ctrl", "lock")).toBe("Control, locked");
  expect(stickyLabel("alt", "lock")).toBe("Option, locked");
  expect(stickyLabel("alt", "off")).toBe("Option");
});
