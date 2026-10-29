// Rebinding the global keymap (ui/src/keybinds.js): `keybind = <chord>=<action>`
// lines from the config file, and the Settings ▸ Key Bindings pane that writes
// them.
//
// What is pinned: a chord reads the same however it is spelled (mac glyphs,
// cmd/super/meta, ctrl/control, opt/alt) and the same as the keydown that
// presses it; every KEYMAP row that runs something is an action with a stable
// id and its default chords read from its own `keys` — so a row added to
// keys.js tomorrow is rebindable without touching this; later lines win,
// `unbind` takes a chord away, a moved default is released; conflicts are
// found; and the palette and the cheat sheet print the effective chords.
import { test, expect } from "bun:test";
import {
  parseChord, eventChord, chordLabel, rowChords, actionsOf, parseKeybind, resolveBindings,
  effectiveKeys, findConflict, rebind, resetAction, matchAction,
} from "../src/keybinds.js";
import { collectCommands } from "../src/commands.js";

// ---- chords ------------------------------------------------------------

test("one chord, every spelling", () => {
  for (const s of ["cmd+shift+p", "Cmd+Shift+P", "shift+cmd+p", "super+shift+p", "meta+shift+p",
    "command+shift+p", "⌘⇧P", "⇧⌘P", "⌘⇧p", "⌘+⇧+P", "⌘P".replace("P", "⇧P")]) {
    expect([s, parseChord(s)]).toEqual([s, "shift+cmd+p"]);
  }
  expect(parseChord("ctrl+alt+x")).toBe("ctrl+alt+x");
  expect(parseChord("control+option+x")).toBe("ctrl+alt+x");
  expect(parseChord("⌃⌥X")).toBe("ctrl+alt+x");
  expect(parseChord("opt+cmd+y")).toBe("alt+cmd+y");
});

test("named keys, punctuation and shifted characters", () => {
  expect(parseChord("⌘↑")).toBe("cmd+up");
  expect(parseChord("cmd+ArrowDown")).toBe("cmd+down");
  expect(parseChord("⌘⇧↩")).toBe("shift+cmd+enter");
  expect(parseChord("cmd+return")).toBe("cmd+enter");
  expect(parseChord("⌘−")).toBe("cmd+-"); // the sheet's typographic minus
  expect(parseChord("cmd+minus")).toBe("cmd+-");
  expect(parseChord("⌘+")).toBe("cmd+="); // ⌘+ is pressed as ⌘=
  expect(parseChord("cmd++")).toBe("cmd+=");
  expect(parseChord("cmd+plus")).toBe("cmd+=");
  expect(parseChord("⌘\\")).toBe("cmd+\\");
  expect(parseChord("⌘?")).toBe("shift+cmd+/");
  expect(parseChord("⌘⇧/")).toBe("shift+cmd+/");
  expect(parseChord("F1")).toBe("f1");
  expect(parseChord("⇧F12")).toBe("shift+f12");
  expect(parseChord("ctrl+space")).toBe("ctrl+space");
});

test("what is not a chord", () => {
  // Gestures and ranges the sheet documents, a bare key (that is typing),
  // and nonsense.
  for (const s of ["⌘1…9", "⌘-click", "⌥drag", "▶", "menu", "⌘⌥←→↑↓", "k", "shift+k", "cmd+", "hyper+k", "cmd+foo", ""]) {
    expect([s, parseChord(s)]).toEqual([s, null]);
  }
});

test("a keydown reads as the chord that names it", () => {
  const ev = (code, mods = {}) => ({ code, key: "?", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
  expect(eventChord(ev("KeyP", { metaKey: true, shiftKey: true }))).toBe("shift+cmd+p");
  // ⌥ changes e.key on a Mac ("π"); the code is what was pressed.
  expect(eventChord(ev("KeyP", { metaKey: true, altKey: true }))).toBe("alt+cmd+p");
  expect(eventChord(ev("Slash", { metaKey: true, shiftKey: true }))).toBe(parseChord("⌘⇧/"));
  expect(eventChord(ev("Equal", { metaKey: true }))).toBe(parseChord("⌘+"));
  expect(eventChord(ev("ArrowUp", { metaKey: true }))).toBe("cmd+up");
  expect(eventChord(ev("Digit3", { ctrlKey: true }))).toBe("ctrl+3");
  expect(eventChord(ev("F1"))).toBe("f1");
  expect(eventChord(ev("KeyK"))).toBe(null); // typing
  expect(eventChord(ev("KeyK", { shiftKey: true }))).toBe(null);
  expect(eventChord(ev("MetaLeft", { metaKey: true }))).toBe(null); // the modifier alone
});

test("labels draw in the Mac's modifier order", () => {
  expect(chordLabel("ctrl+alt+shift+cmd+k")).toBe("⌃⌥⇧⌘K");
  expect(chordLabel("shift+cmd+enter")).toBe("⇧⌘↩");
  expect(chordLabel("cmd+up")).toBe("⌘↑");
  expect(chordLabel("f1")).toBe("F1");
  expect(chordLabel("ctrl+space")).toBe("⌃Space");
  expect(parseChord(chordLabel("alt+shift+cmd+n"))).toBe("alt+shift+cmd+n"); // round trip
});

test("a row's keys split into chords and documentation", () => {
  expect(rowChords("⌘⇧P F1")).toEqual({ chords: ["shift+cmd+p", "f1"], rest: [] });
  expect(rowChords("⌘↑ ⌘↓")).toEqual({ chords: ["cmd+up", "cmd+down"], rest: [] });
  expect(rowChords("⌘1…9").chords).toEqual(["cmd+1", "cmd+2", "cmd+3", "cmd+4", "cmd+5", "cmd+6", "cmd+7", "cmd+8", "cmd+9"]);
  expect(rowChords("▶ menu")).toEqual({ chords: [], rest: ["▶", "menu"] });
  expect(rowChords("")).toEqual({ chords: [], rest: [] });
});

// ---- actions -----------------------------------------------------------

const noop = () => {};
const KEYMAP = () => [
  { title: "File", items: [
    { keys: "⌘N", label: "New file", on: ["n"], menu: "new-file", run: noop },
  ] },
  { title: "Panels", items: [
    { keys: "⌘⇧P F1", label: "Command palette — every command, with its key", on: ["P"], run: noop },
    { keys: "", label: "Ports — remote listeners", run: noop },
    { keys: "⌘↩", label: "In search: open every result" }, // documentation only
    { keys: () => "⌘B", label: () => "Toggle the file sidebar", on: ["b"], run: noop },
  ] },
  { title: "Terminal", items: [
    { keys: "⌘K", label: "Clear the screen", on: ["k"], run: noop },
    { keys: "⌘↑ ⌘↓", label: "Jump to previous / next prompt", on: ["ArrowUp", "ArrowDown"], run: noop },
    { keys: "", label: "Clear the screen", run: noop }, // a second row of the same name
  ] },
  { title: "Tabs", items: [
    { keys: "⌘1…9", label: "Jump to the nth tab", on: ["1"], run: noop },
    { keys: "⌘K", label: "An explicit id wins", action: "mine", run: noop },
  ] },
];

test("every row that runs something is an action, with a readable stable id", () => {
  const acts = actionsOf(KEYMAP());
  expect(acts.map((a) => a.id)).toEqual([
    "new-file", // the menu id
    "command-palette", // the label, up to its explanation
    "ports",
    "toggle-the-file-sidebar",
    "clear-the-screen",
    "jump-to-previous-next-prompt",
    "clear-the-screen-terminal", // a clash takes its section
    "jump-to-the-nth-tab",
    "mine",
  ]);
  const by = Object.fromEntries(acts.map((a) => [a.id, a]));
  expect(by["command-palette"].defaults).toEqual(["shift+cmd+p", "f1"]);
  expect(by["toggle-the-file-sidebar"].defaults).toEqual(["cmd+b"]);
  expect(by.ports.defaults).toEqual([]);
  expect(by["new-file"].section).toBe("File");
  expect(actionsOf(KEYMAP()).map((a) => a.id)).toEqual(acts.map((a) => a.id)); // stable
});

test("parseKeybind splits on the last =, so = itself can be a key", () => {
  expect(parseKeybind("cmd+shift+p=command-palette")).toEqual({ chord: "shift+cmd+p", action: "command-palette" });
  expect(parseKeybind("cmd+==zoom-in")).toEqual({ chord: "cmd+=", action: "zoom-in" });
  expect(parseKeybind(" ⌘K = unbind ")).toEqual({ chord: "cmd+k", action: "unbind" });
  expect(parseKeybind("cmd+k").error).toMatch(/chord>=<action/);
  expect(parseKeybind("k=clear").error).toMatch(/chord "k"/);
  expect(parseKeybind("cmd+k=").error).toMatch(/action/);
});

// ---- resolution --------------------------------------------------------

const resolve = (lines) => resolveBindings(actionsOf(KEYMAP()), lines);

test("no lines: the defaults, nothing custom, nothing released", () => {
  const r = resolve([]);
  expect(r.byChord.get("cmd+k")).toBe("clear-the-screen"); // first row with a chord keeps it
  expect(r.chordsOf.get("command-palette")).toEqual(["shift+cmd+p", "f1"]);
  expect(r.custom.size).toBe(0);
  expect(r.released.size).toBe(0);
  expect(r.errors).toEqual([]);
});

test("a new chord adds to an action; later lines win; unbind takes one away", () => {
  const r = resolve(["cmd+j=clear-the-screen", "cmd+l=ports", "f1=unbind", "cmd+l=toggle-the-file-sidebar"]);
  expect(r.chordsOf.get("clear-the-screen")).toEqual(["cmd+k", "cmd+j"]);
  expect(r.chordsOf.get("ports")).toEqual([]);
  expect(r.chordsOf.get("toggle-the-file-sidebar")).toEqual(["cmd+b", "cmd+l"]);
  expect(r.chordsOf.get("command-palette")).toEqual(["shift+cmd+p"]);
  expect([...r.custom]).toEqual([["cmd+j", "clear-the-screen"], ["cmd+l", "toggle-the-file-sidebar"]]);
  expect([...r.released]).toEqual(["f1"]);
});

test("a default moved to another action leaves its old one", () => {
  const r = resolve(["cmd+k=ports"]);
  expect(r.chordsOf.get("clear-the-screen")).toEqual([]);
  expect(r.byChord.get("cmd+k")).toBe("ports");
  expect(r.custom.get("cmd+k")).toBe("ports");
  expect(r.released.has("cmd+k")).toBe(false); // taken, not freed
  const back = resolve(["cmd+k=unbind", "cmd+k=clear-the-screen"]);
  expect(back.chordsOf.get("clear-the-screen")).toEqual(["cmd+k"]);
  expect(back.released.size + back.custom.size).toBe(0);
});

test("unbinding a chord no row lists (one of ⌘1…9) still releases it", () => {
  const r = resolve(["cmd+9=unbind", "cmd+0=unbind"]);
  expect(r.chordsOf.get("jump-to-the-nth-tab")).not.toContain("cmd+9");
  expect(r.released.has("cmd+9") && r.released.has("cmd+0")).toBe(true);
});

test("bad lines are reported and skipped", () => {
  const r = resolve(["cmd+j=no-such-action", "nonsense", "cmd+l=ports"]);
  expect(r.errors).toEqual([
    'keybind = cmd+j=no-such-action: unknown action "no-such-action"',
    "keybind = nonsense: expected <chord>=<action>",
  ]);
  expect(r.byChord.get("cmd+l")).toBe("ports");
  expect(r.byChord.has("cmd+j")).toBe(false);
});

test("conflicts: a chord another action has", () => {
  const r = resolve([]);
  expect(findConflict(r, "cmd+k", "ports")).toBe("clear-the-screen");
  expect(findConflict(r, "cmd+k", "clear-the-screen")).toBe(null);
  expect(findConflict(r, "cmd+j", "ports")).toBe(null);
  expect(findConflict(r, "cmd+5", "ports")).toBe("jump-to-the-nth-tab");
});

// ---- what the pane writes ------------------------------------------------

test("rebind replaces an action's chords: its defaults unbound, the new chord bound", () => {
  const acts = actionsOf(KEYMAP());
  const pal = acts.find((a) => a.id === "command-palette");
  const lines = rebind(["cmd+j=command-palette", "cmd+l=ports"], pal, "ctrl+p", resolveBindings(acts, ["cmd+j=command-palette"]));
  expect(lines).toEqual(["cmd+l=ports", "shift+cmd+p=unbind", "f1=unbind", "ctrl+p=command-palette"]);
  const r = resolveBindings(acts, lines);
  expect(r.chordsOf.get("command-palette")).toEqual(["ctrl+p"]);
  // Onto a chord another action has: it moves here, and the line for it goes.
  const moved = rebind(lines, pal, "cmd+l", r);
  expect(moved).toEqual(["shift+cmd+p=unbind", "f1=unbind", "cmd+l=command-palette"]);
  expect(resolveBindings(acts, moved).chordsOf.get("ports")).toEqual([]);
});

test("rebind leaves a default alone that another action already took", () => {
  const acts = actionsOf(KEYMAP());
  const clear = acts.find((a) => a.id === "clear-the-screen");
  const before = ["cmd+k=ports"];
  const lines = rebind(before, clear, "cmd+j", resolveBindings(acts, before));
  expect(lines).toEqual(["cmd+k=ports", "cmd+j=clear-the-screen"]);
});

test("reset drops an action's lines and gives its defaults back", () => {
  const acts = actionsOf(KEYMAP());
  const pal = acts.find((a) => a.id === "command-palette");
  const lines = ["shift+cmd+p=unbind", "f1=ports", "ctrl+p=command-palette", "cmd+l=ports"];
  expect(resetAction(lines, pal)).toEqual(["cmd+l=ports"]);
  expect(resolveBindings(acts, resetAction(lines, pal)).chordsOf.get("command-palette")).toEqual(["shift+cmd+p", "f1"]);
});

// ---- what the palette and the sheet print -----------------------------------

test("effective keys: the row's own text until it changes, then the chords", () => {
  const acts = actionsOf(KEYMAP());
  const by = (r, id) => effectiveKeys(acts.find((a) => a.id === id), r);
  const plain = resolveBindings(acts, []);
  expect(by(plain, "jump-to-the-nth-tab")).toBe("⌘1…9");
  expect(by(plain, "command-palette")).toBe("⌘⇧P F1");
  const r = resolveBindings(acts, ["f1=unbind", "ctrl+alt+t=ports", "cmd+k=ports"]);
  expect(by(r, "command-palette")).toBe("⇧⌘P");
  expect(by(r, "ports")).toBe("⌃⌥T ⌘K");
  expect(by(r, "clear-the-screen")).toBe("");
});

test("palette rows print the effective chords (collectCommands keysFor)", () => {
  const sections = KEYMAP();
  const acts = actionsOf(sections);
  const r = resolveBindings(acts, ["shift+cmd+p=unbind", "f1=unbind", "ctrl+p=command-palette"]);
  const byRow = new Map(acts.map((a) => [a.row, a]));
  const keysFor = (row) => (byRow.has(row) ? effectiveKeys(byRow.get(row), r) : undefined);
  const list = collectCommands({ globalSections: sections, keysFor });
  const pal = list.find((c) => c.title.startsWith("Command palette"));
  expect(pal.keys).toBe("⌃P");
  expect(list.find((c) => c.title === "New file").keys).toBe("⌘N");
  expect(list.find((c) => c.title === "Toggle the file sidebar").keys).toBe("⌘B"); // function-valued keys
});

// ---- the pane's search ---------------------------------------------------

test("search finds an action by its words, its id, or a chord it has now", () => {
  const acts = actionsOf(KEYMAP());
  const r = resolveBindings(acts, ["ctrl+alt+t=ports"]);
  const ids = (q) => acts.filter((a) => matchAction(a, r, q)).map((a) => a.id);
  expect(ids("palette")).toEqual(["command-palette"]);
  expect(ids("jump-to")).toEqual(["jump-to-previous-next-prompt", "jump-to-the-nth-tab"]);
  expect(ids("⌘K")).toEqual(["clear-the-screen", "mine"]);
  expect(ids("cmd+k")).toEqual(["clear-the-screen", "mine"]);
  expect(ids("ctrl+alt+t")).toEqual(["ports"]);
  expect(ids("⌘5")).toEqual(["jump-to-the-nth-tab"]);
  expect(ids("terminal")).toEqual(["clear-the-screen", "jump-to-previous-next-prompt", "clear-the-screen-terminal"]); // the section
  expect(ids("").length).toBe(acts.length);
});
