// Symbol navigation (ui/src/symbols.js): the pure half behind ⌘⇧O and the
// breadcrumb bar. Pinned here: the one flat shape both LSP reply forms
// normalize to (depth and path from nesting, ordered by position, kinds
// labelled), the syntax-tree outline that stands in when there is no server
// (on real EditorStates from the vendored grammars), the fuzzy filter with
// VS Code's `@:` group-by-kind, the enclosing chain for a caret, the
// per-document-version cache, and the LSP-with-fallback race.
import { test, expect } from "bun:test";
import {
  EditorState, languageForFilename, ensureSyntaxTree,
} from "../vendor/codemirror/codemirror.js";
import {
  normalizeSymbols, outlineFromTree, filterSymbols, breadcrumbAt,
  createSymbolCache, withFallback, kindLabel,
} from "../src/symbols.js";

const names = (list) => list.map((s) => s.name);
const pos = (line, character) => ({ line, character });
const range = (l1, c1, l2, c2) => ({ start: pos(l1, c1), end: pos(l2, c2) });

function stateFor(doc, filename) {
  const lang = languageForFilename(filename);
  const state = EditorState.create({ doc, extensions: lang ? [lang] : [] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}

// ---- normalizeSymbols: hierarchical DocumentSymbol[] --------------------

const DOC = [
  "class Foo {",        // 0
  "  bar() {",          // 1
  "    return 1;",      // 2
  "  }",                // 3
  "  baz = 2;",         // 4
  "}",                  // 5
  "function top() {}",  // 6
  "",
].join("\n");

const HIER = [
  {
    name: "Foo", kind: 5,
    range: range(0, 0, 5, 1), selectionRange: range(0, 6, 0, 9),
    children: [
      { name: "bar", kind: 6, range: range(1, 2, 3, 3), selectionRange: range(1, 2, 1, 5) },
      { name: "baz", kind: 7, range: range(4, 2, 4, 10), selectionRange: range(4, 2, 4, 5) },
    ],
  },
  { name: "top", kind: 12, range: range(6, 0, 6, 17), selectionRange: range(6, 9, 6, 12) },
];

test("hierarchical: flattened in position order with depth and path", () => {
  const list = normalizeSymbols(HIER, DOC);
  expect(names(list)).toEqual(["Foo", "bar", "baz", "top"]);
  expect(list.map((s) => s.depth)).toEqual([0, 1, 1, 0]);
  expect(list[1].path).toEqual(["Foo", "bar"]);
  expect(list[3].path).toEqual(["top"]);
  // Offsets come from the document: `bar` starts on line 1 col 2.
  expect(list[1].from).toBe(DOC.indexOf("  bar()") + 2);
  expect(list[1].selectionFrom).toBe(DOC.indexOf("bar()"));
  expect(list[1].to).toBe(DOC.indexOf("  }\n") + 3);
  expect(list[0].selectionFrom).toBe(DOC.indexOf("Foo"));
});

test("hierarchical: children out of order are sorted, and a child never precedes its parent", () => {
  const swapped = [{ ...HIER[0], children: [HIER[0].children[1], HIER[0].children[0]] }, HIER[1]];
  expect(names(normalizeSymbols(swapped, DOC))).toEqual(["Foo", "bar", "baz", "top"]);
  // Two top-level symbols given out of order come back in document order.
  expect(names(normalizeSymbols([HIER[1], HIER[0]], DOC))).toEqual(["Foo", "bar", "baz", "top"]);
});

test("kindLabel maps the common SymbolKind numbers", () => {
  expect(kindLabel(5)).toBe("class");
  expect(kindLabel(6)).toBe("method");
  expect(kindLabel(12)).toBe("function");
  expect(kindLabel(13)).toBe("variable");
  expect(kindLabel(23)).toBe("struct");
  expect(kindLabel(10)).toBe("enum");
  expect(kindLabel(11)).toBe("interface");
  expect(kindLabel(999)).toBe("symbol"); // unknown: never undefined in the UI
  const list = normalizeSymbols(HIER, DOC);
  expect(list.map((s) => s.kindLabel)).toEqual(["class", "method", "property", "function"]);
  expect(list[0].kind).toBe(5);
});

// ---- normalizeSymbols: flat SymbolInformation[] -------------------------

const FLAT = [
  { name: "top", kind: 12, location: { uri: "file:///a.js", range: range(6, 0, 6, 17) } },
  { name: "Foo", kind: 5, location: { uri: "file:///a.js", range: range(0, 0, 5, 1) } },
  { name: "bar", kind: 6, containerName: "Foo",
    location: { uri: "file:///a.js", range: range(1, 2, 3, 3) } },
];

test("flat: nesting is recovered from range containment, sorted by position", () => {
  const list = normalizeSymbols(FLAT, DOC);
  expect(names(list)).toEqual(["Foo", "bar", "top"]);
  expect(list.map((s) => s.depth)).toEqual([0, 1, 0]);
  expect(list[1].path).toEqual(["Foo", "bar"]);
  // No selectionRange in this shape: the selection start is the range start.
  expect(list[1].selectionFrom).toBe(list[1].from);
});

test("flat: containerName nests a symbol whose range the server gave as just its name", () => {
  const list = normalizeSymbols([
    { name: "Foo", kind: 5, location: { uri: "file:///a.js", range: range(0, 6, 0, 9) } },
    { name: "bar", kind: 6, containerName: "Foo",
      location: { uri: "file:///a.js", range: range(1, 2, 1, 5) } },
  ], DOC);
  expect(names(list)).toEqual(["Foo", "bar"]);
  expect(list[1].depth).toBe(1);
  expect(list[1].path).toEqual(["Foo", "bar"]);
});

test("nothing, null, and garbage all normalize to an empty list", () => {
  expect(normalizeSymbols(null, DOC)).toEqual([]);
  expect(normalizeSymbols([], DOC)).toEqual([]);
  expect(normalizeSymbols([{ nope: 1 }, 42, null], DOC)).toEqual([]);
  expect(normalizeSymbols({ not: "a list" }, DOC)).toEqual([]);
});

test("positions past the end of the document are clamped, never NaN", () => {
  const list = normalizeSymbols([
    { name: "late", kind: 12, range: range(40, 0, 41, 0), selectionRange: range(40, 0, 40, 4) },
  ], DOC);
  expect(list[0].from).toBe(DOC.length);
  expect(list[0].to).toBe(DOC.length);
  expect(list[0].selectionFrom).toBe(DOC.length);
});

test("accepts a CodeMirror Text as the document, not just a string", () => {
  const state = EditorState.create({ doc: DOC });
  const list = normalizeSymbols(HIER, state.doc);
  expect(list[1].from).toBe(DOC.indexOf("  bar()") + 2);
});

// ---- outlineFromTree: the no-server fallback ----------------------------

test("javascript: classes, methods, top-level functions and variables", () => {
  const state = stateFor([
    "class Foo {",
    "  bar() { return 1; }",
    "  static baz = 2;",
    "}",
    "function top(a) {}",
    "const v = 1, w = () => {};",
    "export function ex() {}",
    "export default class D {}",
    "function outer() { const hidden = 1; function inner() {} }",
    "",
  ].join("\n"), "a.js");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["Foo", "bar", "baz", "top", "v", "w", "ex", "D", "outer", "inner"]);
  expect(list.map((s) => s.depth)).toEqual([0, 1, 1, 0, 0, 0, 0, 0, 0, 1]);
  const by = Object.fromEntries(list.map((s) => [s.name, s]));
  expect(by.Foo.kindLabel).toBe("class");
  expect(by.bar.kindLabel).toBe("method");
  expect(by.top.kindLabel).toBe("function");
  expect(by.v.kindLabel).toBe("variable");
  expect(by.w.kindLabel).toBe("function"); // an arrow bound to a name is a function
  expect(by.inner.path).toEqual(["outer", "inner"]);
  // `hidden` is a local inside a function body, not an outline entry.
  expect(by.hidden).toBeUndefined();
  // Ranges: the whole declaration, the selection on the name.
  expect(by.top.from).toBe(state.doc.toString().indexOf("function top"));
  expect(by.top.selectionFrom).toBe(state.doc.toString().indexOf("top(a)"));
  expect(by.Foo.to).toBe(state.doc.toString().indexOf("}\nfunction top") + 1);
  // Sorted by position.
  for (let i = 1; i < list.length; i++) expect(list[i].from).toBeGreaterThanOrEqual(list[i - 1].from);
});

test("typescript: interfaces, type aliases and enums", () => {
  const state = stateFor("interface I { x: number }\ntype T = string;\nenum E { A }\n", "a.ts");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["I", "T", "E"]);
  expect(list.map((s) => s.kindLabel)).toEqual(["interface", "type", "enum"]);
});

test("python: classes and defs, methods nested under their class", () => {
  const state = stateFor([
    "class Foo:",
    "    def bar(self):",
    "        pass",
    "def top():",
    "    pass",
    "x = 1",
    "",
  ].join("\n"), "a.py");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["Foo", "bar", "top"]);
  expect(list.map((s) => s.depth)).toEqual([0, 1, 0]);
  expect(list.map((s) => s.kindLabel)).toEqual(["class", "method", "function"]);
  expect(list[1].path).toEqual(["Foo", "bar"]);
});

test("rust: fns, structs, enums, traits, impls, mods", () => {
  const state = stateFor([
    "struct S;",
    "enum E { A }",
    "trait T { fn m(&self); }",
    "impl T for S { fn m(&self) {} }",
    "fn main() {}",
    "mod m { fn inner() {} }",
    "",
  ].join("\n"), "a.rs");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["S", "E", "T", "m", "impl T for S", "m", "main", "m", "inner"]);
  expect(list.map((s) => s.depth)).toEqual([0, 0, 0, 1, 0, 1, 0, 0, 1]);
  expect(list.map((s) => s.kindLabel)).toEqual([
    "struct", "enum", "interface", "method", "impl", "method", "function", "module", "function",
  ]);
  expect(list[5].path).toEqual(["impl T for S", "m"]);
});

test("go: funcs, methods and type specs (struct / interface)", () => {
  const state = stateFor([
    "package main",
    "type P struct { X int }",
    "type I interface {}",
    "func (p P) M() {}",
    "func main() {}",
    "",
  ].join("\n"), "a.go");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["P", "I", "M", "main"]);
  expect(list.map((s) => s.kindLabel)).toEqual(["struct", "interface", "method", "function"]);
  expect(list.every((s) => s.depth === 0)).toBe(true);
});

test("markdown: headings, depth by level, each running to the next heading of its level", () => {
  const md = "# Title\n\ntext\n\n## Sub\n\nmore\n\n### Deep\n\n## Sub2\n\nAlt\n===\n";
  const state = stateFor(md, "a.md");
  const list = outlineFromTree(state);
  expect(names(list)).toEqual(["Title", "Sub", "Deep", "Sub2", "Alt"]);
  expect(list.map((s) => s.depth)).toEqual([0, 1, 2, 1, 0]);
  expect(list.every((s) => s.kindLabel === "heading")).toBe(true);
  expect(list[2].path).toEqual(["Title", "Sub", "Deep"]);
  // `## Sub` owns everything up to `## Sub2`; `# Title` up to `Alt`.
  expect(list[1].to).toBe(md.indexOf("## Sub2"));
  expect(list[0].to).toBe(md.indexOf("Alt\n==="));
  expect(list[4].to).toBe(md.length);
  // The selection lands on the heading text, past the marker.
  expect(list[1].selectionFrom).toBe(md.indexOf("Sub"));
});

test("markdown: a fenced code block's functions are not headings", () => {
  const state = stateFor("# Top\n\n```js\nfunction f() {}\n```\n", "a.md");
  expect(names(outlineFromTree(state))).toEqual(["Top"]);
});

test("a language with no grammar (or no language) yields an empty outline", () => {
  expect(outlineFromTree(stateFor("echo hi\nfoo() { :; }\n", "a.sh"))).toEqual([]);
  expect(outlineFromTree(EditorState.create({ doc: "plain\n" }))).toEqual([]);
});

// ---- filterSymbols -------------------------------------------------------

const LIST = normalizeSymbols([
  { name: "Foo", kind: 5, range: range(0, 0, 5, 1), selectionRange: range(0, 6, 0, 9), children: [
    { name: "bar", kind: 6, range: range(1, 2, 3, 3), selectionRange: range(1, 2, 1, 5) },
    { name: "baz", kind: 7, range: range(4, 2, 4, 10), selectionRange: range(4, 2, 4, 5) },
  ] },
  { name: "top", kind: 12, range: range(6, 0, 6, 17), selectionRange: range(6, 9, 6, 12) },
], DOC);

test("empty query lists everything in document order", () => {
  expect(names(filterSymbols(LIST, ""))).toEqual(["Foo", "bar", "baz", "top"]);
  expect(names(filterSymbols(LIST, "   "))).toEqual(["Foo", "bar", "baz", "top"]);
  // VS Code prefills "@" — on its own it means the same as nothing.
  expect(names(filterSymbols(LIST, "@"))).toEqual(["Foo", "bar", "baz", "top"]);
});

test("fuzzy: subsequence match, case-insensitive, better matches first", () => {
  expect(names(filterSymbols(LIST, "ba"))).toEqual(["bar", "baz"]);
  expect(names(filterSymbols(LIST, "BZ"))).toEqual(["baz"]);
  expect(names(filterSymbols(LIST, "zzz"))).toEqual([]);
  // An exact/prefix match outranks a scattered one regardless of position.
  const l = normalizeSymbols([
    { name: "sandbox_at", kind: 12, range: range(0, 0, 0, 5), selectionRange: range(0, 0, 0, 5) },
    { name: "sat", kind: 12, range: range(1, 0, 1, 5), selectionRange: range(1, 0, 1, 5) },
  ], DOC);
  expect(names(filterSymbols(l, "sat"))).toEqual(["sat", "sandbox_at"]);
  // Each hit carries the matched character indexes, for highlighting.
  expect(filterSymbols(LIST, "bz")[0].hits).toEqual([0, 2]);
});

test("`@:` groups by kind, and the rest of the query still filters", () => {
  const grouped = filterSymbols(LIST, "@:");
  expect(grouped.length).toBe(4);
  // Grouped output is ordered by kind label, then by position within a kind.
  expect(grouped.map((s) => s.kindLabel)).toEqual(["class", "function", "method", "property"]);
  expect(grouped.every((s) => s.group === s.kindLabel)).toBe(true);
  expect(names(filterSymbols(LIST, "@:ba"))).toEqual(["bar", "baz"]);
  expect(names(filterSymbols(LIST, ":ba"))).toEqual(["bar", "baz"]);
  // Ungrouped rows carry no group.
  expect(filterSymbols(LIST, "ba")[0].group).toBeUndefined();
});

test("filtering never mutates the input rows", () => {
  const before = JSON.stringify(LIST);
  filterSymbols(LIST, "@:ba");
  filterSymbols(LIST, "ba");
  expect(JSON.stringify(LIST)).toBe(before);
});

// ---- breadcrumbAt --------------------------------------------------------

test("breadcrumbAt: the enclosing chain, innermost last", () => {
  const inBar = DOC.indexOf("return 1");
  expect(names(breadcrumbAt(LIST, inBar))).toEqual(["Foo", "bar"]);
  const inFooOnly = DOC.indexOf("  baz = 2"); // the indent before baz: Foo's body, nothing else's
  expect(names(breadcrumbAt(LIST, inFooOnly))).toEqual(["Foo"]);
  expect(names(breadcrumbAt(LIST, DOC.indexOf("top()")))).toEqual(["top"]);
});

test("breadcrumbAt: nowhere → nothing", () => {
  expect(breadcrumbAt(LIST, DOC.length)).toEqual([]);
  expect(breadcrumbAt([], 3)).toEqual([]);
});

test("breadcrumbAt: adjacent symbols — the boundary belongs to the one that starts there", () => {
  const two = normalizeSymbols([
    { name: "a", kind: 12, range: range(0, 0, 1, 0), selectionRange: range(0, 0, 0, 1) },
    { name: "b", kind: 12, range: range(1, 0, 2, 0), selectionRange: range(1, 0, 1, 1) },
  ], "aaa\nbbb\nccc\n");
  expect(names(breadcrumbAt(two, 3))).toEqual(["a"]);
  expect(names(breadcrumbAt(two, 4))).toEqual(["b"]);
  // The caret just past a symbol's end (after its closing brace) still counts
  // as inside it — the way VS Code's inclusive containment reads it.
  expect(names(breadcrumbAt(two, 8))).toEqual(["b"]);
  expect(names(breadcrumbAt(two, 9))).toEqual([]);
});

// ---- createSymbolCache ---------------------------------------------------

test("the cache is keyed by document version: a hit on the same key, a miss on any other", async () => {
  const cache = createSymbolCache();
  expect(cache.get("v1")).toBeNull();
  cache.put("v1", LIST);
  expect(cache.get("v1")).toBe(LIST);
  expect(cache.get("v2")).toBeNull();
  // One version at a time: the previous one is gone once a new one lands.
  cache.put("v2", []);
  expect(cache.get("v1")).toBeNull();
  cache.clear();
  expect(cache.get("v2")).toBeNull();
});

test("resolve() runs the fetch once per key and shares the in-flight promise", async () => {
  const cache = createSymbolCache();
  let calls = 0;
  const fetch = async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return LIST; };
  const [a, b] = await Promise.all([cache.resolve("v1", fetch), cache.resolve("v1", fetch)]);
  expect(a).toBe(LIST);
  expect(b).toBe(LIST);
  expect(calls).toBe(1);
  expect(await cache.resolve("v1", fetch)).toBe(LIST); // cached now
  expect(calls).toBe(1);
  await cache.resolve("v2", fetch);
  expect(calls).toBe(2);
});

test("a fetch that throws leaves no poison in the cache", async () => {
  const cache = createSymbolCache();
  await expect(cache.resolve("v1", async () => { throw new Error("nope"); })).rejects.toThrow("nope");
  expect(cache.get("v1")).toBeNull();
  expect(await cache.resolve("v1", async () => LIST)).toBe(LIST);
});

// ---- withFallback --------------------------------------------------------

const later = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));

test("withFallback: a prompt LSP answer wins; a slow or empty one yields to the tree", async () => {
  expect((await withFallback(later(1, LIST), () => [], 50)).source).toBe("lsp");
  expect((await withFallback(later(1, LIST), () => [], 50)).list).toBe(LIST);
  const slow = await withFallback(later(80, LIST), () => [LIST[3]], 10);
  expect(slow.source).toBe("tree");
  expect(names(slow.list)).toEqual(["top"]);
  const empty = await withFallback(later(1, []), () => [LIST[3]], 50);
  expect(empty.source).toBe("tree");
  const none = await withFallback(later(1, null), () => [LIST[3]], 50);
  expect(none.source).toBe("tree");
  const boom = await withFallback(Promise.reject(new Error("x")), () => [LIST[3]], 50);
  expect(boom.source).toBe("tree");
});
