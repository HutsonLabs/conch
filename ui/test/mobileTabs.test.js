// Pins ui/src/mobileTabs.js: the phone's one panel of mixed tabs
// (docs/mockups/ios 04/05) — the merged order, renames, the tab in front,
// the state dots, reordering and scrolling a tab into view.
import { test, expect } from "bun:test";
import { mergeTabs, frontRef, tabDot, moveRef, scrollToShow, keyOf, refOf, ownerOf, idOf } from "../src/mobileTabs.js";

const term = { list: [{ id: 1, title: "Shell 1", key: "p1" }, { id: 2, title: "Claude Code", key: "p2", agent: "claude" }] };
const editor = { list: [{ id: "e1", title: "titlebar.js", path: "/r/ui/src/titlebar.js", key: "/r/ui/src/titlebar.js", dirty: true }] };
const look = (owner, it) => ({ title: it.title, icon: `<${owner}>`, agent: it.agent ?? null });

test("refs name a tab across both owners", () => {
  expect(refOf("term", 7)).toBe("term:7");
  expect(ownerOf("editor:a:b")).toBe("editor");
  expect(idOf("editor:a:b")).toBe("a:b");
});

test("terminals and files merge into one strip; new tabs go at the end, gone ones drop out, the user's order holds", () => {
  const a = mergeTabs({ term, editor, look });
  expect(a.order).toEqual(["term:1", "term:2", "editor:e1"]);
  expect(a.tabs.map((t) => [t.title, t.icon, t.dirty])).toEqual([
    ["Shell 1", "<term>", false], ["Claude Code", "<term>", false], ["titlebar.js", "<editor>", true]]);
  const b = mergeTabs({ term: { list: [term.list[1], { id: 3, title: "Shell 3" }] }, editor, order: ["editor:e1", "term:1", "term:2"], look });
  expect(b.order).toEqual(["editor:e1", "term:2", "term:3"]);
});

test("a rename is kept under the tab's stable key, and wins over its own title", () => {
  const m = mergeTabs({ term, editor, names: { "term:p1": "server logs" }, look });
  expect(m.tabs[0]).toMatchObject({ title: "server logs", renamed: true, key: "term:p1" });
  expect(keyOf("term", { id: 9 })).toBe("term:9");
});

test("the tab in front is the shown owner's active one, else the other's", () => {
  expect(frontRef("term", { term: 2, editor: "e1" })).toBe("term:2");
  expect(frontRef("editor", { term: 2, editor: "e1" })).toBe("editor:e1");
  expect(frontRef("editor", { term: 2, editor: null })).toBe("term:2");
  expect(frontRef("term", { term: null, editor: null })).toBeNull();
});

test("dots: an agent waiting (✳) or working (◐), a shell running a command, a file unsaved", () => {
  const [shell, claude, file] = mergeTabs({ term, editor, look }).tabs;
  expect(tabDot(claude, { title: "✳ Claude Code" })).toBe("wait");
  expect(tabDot(claude, { title: "◐ Claude Code" })).toBe("run");
  expect(tabDot(shell, { title: "zsh", running: true })).toBe("run");
  expect(tabDot(shell, { title: "zsh", running: false })).toBe("");
  expect(tabDot(file)).toBe("dirty");
  expect(tabDot({ owner: "editor", dirty: false })).toBe("");
});

test("long-press reorder moves a tab one place, and not past the ends", () => {
  expect(moveRef(["a", "b", "c"], "a", 1)).toEqual(["b", "a", "c"]);
  expect(moveRef(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
  expect(moveRef(["a", "b"], "a", -1)).toEqual(["a", "b"]);
  expect(moveRef(["a", "b"], "z", 1)).toEqual(["a", "b"]);
});

test("the strip scrolls just enough to bring the tab in front into view", () => {
  expect(scrollToShow({ left: 474, width: 138, scroll: 0, view: 288 })).toBe(474 + 138 + 12 - 288);
  expect(scrollToShow({ left: 4, width: 146, scroll: 200, view: 288 })).toBe(0);
  expect(scrollToShow({ left: 150, width: 90, scroll: 100, view: 288 })).toBe(100);
});
