// The command palette's pure half (ui/src/commands.js): the flat command list
// the ⌘⇧P palette shows, merged from keys.js's global KEYMAP and
// editorKeymap.js's table; the fuzzy filter over it; and the recent-first
// ordering that lets the last few commands float to the top.
//
// What is pinned here is what the palette promises the user: every shortcut
// the cheat sheet prints is a row you can run (or see is unavailable right
// now), the row you're thinking of comes first when you type its initials,
// and the thing you ran a moment ago is one ⏎ away. commandPalette.js owns
// the DOM and is deliberately thin.
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import {
  collectCommands, filterCommands, recentFirst, pushRecent, MAX_RECENT,
} from "../src/commands.js";
import { filterMatch } from "../src/treeFilter.js";

// A KEYMAP-shaped fixture: the shapes keys.js actually uses — string and
// function-valued keys/labels, guards, hide(), and documentation-only rows.
const noop = () => {};
const sections = () => [
  {
    title: "Panels",
    items: [
      { keys: () => "⌘1 ⌘2", label: () => "Terminal / editor", on: ["1", "2"], run: noop },
      { keys: "⌘B", label: "Toggle the file sidebar", on: ["b"], run: noop },
      { keys: "⌘⇧E", label: "Toggle a switched-off experiment", on: ["E"], hide: () => true, run: noop },
      { keys: "⌘⌥← ⌘⌥→", label: "Previous / next open pane" }, // documentation only
    ],
  },
  {
    title: "Terminal",
    items: [
      { keys: "⌘K", label: "Clear the screen", on: ["k"], guard: () => false, run: noop },
      { keys: "⌘C", label: "Copy the selection", on: ["c"], guard: () => true, run: noop },
    ],
  },
];
const editorBindings = () => [
  { key: "Mod-/", keys: "⌘/", label: "Toggle the line comment", run: noop },
  { key: "Shift-Mod-k", keys: "⌘⇧K", label: "Delete the line", run: noop },
];

// ---- collectCommands ----------------------------------------------------

test("flattens the sections into one list, in section order", () => {
  const list = collectCommands({ globalSections: sections() });
  expect(list.map((c) => c.section)).toEqual(["Panels", "Panels", "Terminal", "Terminal"]);
  expect(list.map((c) => c.title)).toEqual([
    "Terminal / editor", "Toggle the file sidebar", "Clear the screen", "Copy the selection",
  ]);
});

test("resolves function-valued keys and labels", () => {
  const [panels] = collectCommands({ globalSections: sections() });
  expect(panels.keys).toBe("⌘1 ⌘2");
  expect(panels.title).toBe("Terminal / editor");
});

test("drops hidden entries and documentation-only rows", () => {
  const list = collectCommands({ globalSections: sections() });
  expect(list.some((c) => c.title === "Toggle a switched-off experiment")).toBe(false);
  expect(list.some((c) => c.title === "Previous / next open pane")).toBe(false);
});

test("a guard is the row's enabled flag; no guard means enabled", () => {
  const by = Object.fromEntries(collectCommands({ globalSections: sections() }).map((c) => [c.title, c]));
  expect(by["Clear the screen"].enabled).toBe(false);
  expect(by["Copy the selection"].enabled).toBe(true);
  expect(by["Toggle the file sidebar"].enabled).toBe(true);
});

test("a global command keeps its entry's run and the key it fires on", () => {
  const ran = [];
  const secs = [{ title: "Panels", items: [
    { keys: "⌘1 ⌘2", label: "Panes", on: ["1", "2"], run: (e) => ran.push(e.key) },
  ] }];
  const [cmd] = collectCommands({ globalSections: secs });
  expect(cmd.kind).toBe("global");
  expect(cmd.key).toBe("1");
  cmd.run({ key: cmd.key });
  expect(ran).toEqual(["1"]);
});

test("editor bindings are merged only when there is an editor to run them in", () => {
  const without = collectCommands({ globalSections: sections(), editorBindings: editorBindings() });
  expect(without.some((c) => c.section === "Editor")).toBe(false);

  const withEd = collectCommands({
    globalSections: sections(), editorBindings: editorBindings(), editorFocused: true,
  });
  const ed = withEd.filter((c) => c.section === "Editor");
  expect(ed.map((c) => c.title)).toEqual(["Toggle the line comment", "Delete the line"]);
  expect(ed.map((c) => c.keys)).toEqual(["⌘/", "⌘⇧K"]);
  expect(ed.every((c) => c.kind === "editor" && c.enabled)).toBe(true);
  // The editor rows come after the global ones — the sheet's order.
  expect(withEd.findIndex((c) => c.section === "Editor")).toBe(4);
});

test("ids are unique, and stable across calls", () => {
  const args = { globalSections: sections(), editorBindings: editorBindings(), editorFocused: true };
  const a = collectCommands(args).map((c) => c.id);
  const b = collectCommands(args).map((c) => c.id);
  expect(a).toEqual(b);
  expect(new Set(a).size).toBe(a.length);
  for (const id of a) expect(typeof id).toBe("string");
});

test("an id does not change when a function-valued label or chord changes shape", () => {
  // A row whose chord and label follow an experiment (⌘1 ⌘2 ⌘3 losing its
  // third chord while a third panel is switched off) keeps its
  // remembered-recent id through the change.
  let third = true;
  const secs = [{ title: "Panels", items: [
    { keys: () => (third ? "⌘1 ⌘2 ⌘3" : "⌘1 ⌘2"),
      label: () => (third ? "Terminal / editor / preview" : "Terminal / editor"),
      on: ["1", "2", "3"], run: noop },
  ] }];
  const on = collectCommands({ globalSections: secs })[0].id;
  third = false;
  const off = collectCommands({ globalSections: secs })[0].id;
  expect(on).toBe(off);
});

test("defaults: no sections at all is an empty list, not a throw", () => {
  expect(collectCommands({})).toEqual([]);
});

// ---- filterCommands -----------------------------------------------------

const all = () => collectCommands({
  globalSections: sections(), editorBindings: editorBindings(), editorFocused: true,
});
const titles = (list) => list.map((c) => c.title);

test("an empty query returns everything, in section order", () => {
  expect(titles(filterCommands(all(), ""))).toEqual(titles(all()));
  expect(titles(filterCommands(all(), "   "))).toEqual(titles(all()));
});

test("the exact title is a hit, and comes first", () => {
  const out = filterCommands(all(), "Delete the line");
  expect(out[0].title).toBe("Delete the line");
});

test("word initials match: tc → Toggle comment", () => {
  const list = collectCommands({ globalSections: [{ title: "Editor", items: [
    { keys: "⌘⇧K", label: "Delete the line", on: ["K"], run: noop },
    { keys: "⌘/", label: "Toggle comment", on: ["/"], run: noop },
    { keys: "⌘T", label: "Switch tabs", on: ["t"], run: noop },
  ] }] });
  const out = filterCommands(list, "tc");
  expect(out[0].title).toBe("Toggle comment");
});

test("case-insensitive", () => {
  expect(titles(filterCommands(all(), "CLEAR"))).toEqual(["Clear the screen"]);
  expect(titles(filterCommands(all(), "clear"))).toEqual(["Clear the screen"]);
});

test("non-matches are excluded", () => {
  expect(filterCommands(all(), "zzzz")).toEqual([]);
  expect(titles(filterCommands(all(), "sidebar"))).toEqual(["Toggle the file sidebar"]);
});

test("ordered by score, then by original order", () => {
  const list = collectCommands({ globalSections: [{ title: "X", items: [
    { keys: "⌘1", label: "Restart the focused pane", on: ["1"], run: noop }, // subsequence
    { keys: "⌘2", label: "Clear the screen", on: ["2"], run: noop },        // prefix
    { keys: "⌘3", label: "Copy the selection", on: ["3"], run: noop },      // prefix
    { keys: "⌘4", label: "Reconnect the project", on: ["4"], run: noop },   // substring ("c" at 2)
  ] }] });
  const out = titles(filterCommands(list, "c"));
  // Both prefixes first, in their original order; then the substring hit,
  // then the mere subsequence.
  expect(out).toEqual([
    "Clear the screen", "Copy the selection", "Reconnect the project", "Restart the focused pane",
  ]);
});

test("a prefix of the title outranks initials, which outrank a mid-word substring", () => {
  const list = collectCommands({ globalSections: [{ title: "X", items: [
    { keys: "⌘1", label: "Switch tabs", on: ["1"], run: noop },      // "tc" inside "Switch"
    { keys: "⌘2", label: "Toggle comment", on: ["2"], run: noop },   // initials
    { keys: "⌘3", label: "tcsh here", on: ["3"], run: noop },        // prefix
  ] }] });
  expect(titles(filterCommands(list, "tc"))).toEqual(["tcsh here", "Toggle comment", "Switch tabs"]);
});

test("the section name counts too, so 'term clear' finds the terminal's clear", () => {
  expect(titles(filterCommands(all(), "terminal clear"))).toEqual(["Clear the screen"]);
});

test("filtering never reorders equal-score rows and never mutates its input", () => {
  const input = all();
  const before = titles(input);
  filterCommands(input, "the");
  expect(titles(input)).toEqual(before);
});

test("the matcher is treeFilter's filterMatch, reused rather than forked", () => {
  const src = readFileSync(new URL("../src/commands.js", import.meta.url), "utf8");
  expect(src).toMatch(/import\s*\{[^}]*\bfilterMatch\b[^}]*\}\s*from\s*"\.\/treeFilter\.js"/);
  // And it agrees with it on what is a hit at all.
  for (const q of ["clr", "cls", "the line", "xyz", "dtl"]) {
    const hits = new Set(titles(filterCommands(all(), q)));
    for (const c of all()) {
      const direct = filterMatch(q, c.title) || filterMatch(q, `${c.section} ${c.title}`);
      expect(hits.has(c.title)).toBe(!!direct);
    }
  }
});

// ---- recentFirst / pushRecent -------------------------------------------

test("recentFirst floats the remembered ids to the top, most recent first", () => {
  const list = all();
  const ids = list.map((c) => c.id);
  const out = recentFirst(list, [ids[3], ids[1]]);
  expect(out.map((c) => c.id).slice(0, 2)).toEqual([ids[3], ids[1]]);
  // The rest keep their original order.
  expect(out.slice(2).map((c) => c.id)).toEqual(ids.filter((id) => id !== ids[3] && id !== ids[1]));
  expect(out.length).toBe(list.length);
});

test("recentFirst ignores ids that are no longer commands, and an empty memory", () => {
  const list = all();
  expect(recentFirst(list, ["gone:x"]).map((c) => c.id)).toEqual(list.map((c) => c.id));
  expect(recentFirst(list, []).map((c) => c.id)).toEqual(list.map((c) => c.id));
  expect(recentFirst(list, undefined).map((c) => c.id)).toEqual(list.map((c) => c.id));
});

test("pushRecent puts the id first, dedupes it, and caps the memory at MAX_RECENT", () => {
  expect(MAX_RECENT).toBe(8);
  let ids = [];
  for (let i = 0; i < 12; i++) ids = pushRecent(ids, `c${i}`);
  expect(ids.length).toBe(MAX_RECENT);
  expect(ids[0]).toBe("c11");
  expect(ids[ids.length - 1]).toBe("c4");
  const again = pushRecent(ids, "c7");
  expect(again[0]).toBe("c7");
  expect(again.filter((x) => x === "c7").length).toBe(1);
  expect(again.length).toBe(MAX_RECENT);
});

test("pushRecent returns a new array", () => {
  const ids = ["a"];
  const out = pushRecent(ids, "b");
  expect(out).not.toBe(ids);
  expect(ids).toEqual(["a"]);
});
