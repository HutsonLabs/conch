// The curated snippet table (ui/src/snippets.js): pure data, resolved by the
// same extension keys the editor's language table uses.
import { test, expect } from "bun:test";
import { SNIPPETS, GENERIC, snippetsFor, snippetKeyForPath } from "../src/snippets.js";

const labels = (list) => list.map((s) => s.label);

test("every snippet has a label, a detail and a template with a stop", () => {
  const all = [...GENERIC, ...Object.values(SNIPPETS).flat()];
  expect(all.length).toBeGreaterThan(20);
  for (const s of all) {
    expect(typeof s.label).toBe("string");
    expect(s.label.length).toBeGreaterThan(0);
    expect(typeof s.detail).toBe("string");
    expect(s.template.length).toBeGreaterThan(0);
    // A final `${}` or a numbered `${1...}` field — the thing Tab cycles to.
    expect({ label: s.label, hasStop: /\$\{(\d+(:[^}]*)?)?\}/.test(s.template) })
      .toEqual({ label: s.label, hasStop: true });
  }
});

test("no language repeats a label (two identical rows in the popup reads as a bug)", () => {
  for (const [key, list] of Object.entries(SNIPPETS)) {
    const seen = labels(list);
    expect({ key, dupes: seen.filter((l, i) => seen.indexOf(l) !== i) }).toEqual({ key, dupes: [] });
  }
});

test("the required sets exist", () => {
  expect(labels(snippetsFor("js"))).toEqual(expect.arrayContaining(["fn", "arrow", "log"]));
  expect(labels(snippetsFor("py"))).toEqual(expect.arrayContaining(["main", "with"]));
  expect(labels(snippetsFor("rs")))
    .toEqual(expect.arrayContaining(["fn", "impl", "match", "struct", "enum", "test", "println"]));
  expect(labels(snippetsFor("go"))).toEqual(expect.arrayContaining(["iferr", "struct"]));
  expect(labels(snippetsFor("sh"))).toEqual(expect.arrayContaining(["if", "for", "while", "case", "func"]));
  expect(labels(snippetsFor("md"))).toEqual(expect.arrayContaining(["link", "code", "table"]));
});

test("typescript gets the javascript set plus its own", () => {
  const js = labels(snippetsFor("js"));
  const ts = labels(snippetsFor("ts"));
  for (const l of js) expect(ts).toContain(l);
  expect(ts).toContain("importtype");
  expect(js).not.toContain("importtype");
});

// The bundled language packs contribute these themselves; a second copy
// here would show as two identical rows (CM dedupes on `apply` identity).
const PACK_LABELS = {
  js: ["function", "for", "do", "while", "try", "if", "class", "import", "const", "var", "switch"],
  ts: ["interface", "type", "enum"],
  py: ["def", "for", "while", "if", "try", "class", "import", "from"],
  go: ["func", "for", "if", "switch", "select", "type", "import", "var", "const"],
};

test("no set repeats a label its language pack already offers", () => {
  for (const [key, packed] of Object.entries(PACK_LABELS)) {
    const clashes = labels(snippetsFor(key)).filter((l) => packed.includes(l));
    expect({ key, clashes }).toEqual({ key, clashes: [] });
  }
});

test("the generic set rides along with every language, and alone for unknown ones", () => {
  const generic = labels(GENERIC);
  expect(generic.length).toBeGreaterThan(0);
  for (const l of generic) expect(labels(snippetsFor("rs"))).toContain(l);
  expect(labels(snippetsFor("xyz"))).toEqual(generic);
  expect(labels(snippetsFor(null))).toEqual(generic);
});

test("spelled-out names resolve through the fence aliases", () => {
  expect(snippetsFor("python")).toEqual(snippetsFor("py"));
  expect(snippetsFor("Rust")).toEqual(snippetsFor("rs"));
  expect(snippetsFor("bash")).toEqual(snippetsFor("sh"));
});

test("filename → snippet set key", () => {
  expect(snippetKeyForPath("/a/b/App.tsx")).toBe("ts");
  expect(snippetKeyForPath("/a/b/main.rs")).toBe("rs");
  expect(snippetKeyForPath("/a/b/run.sh")).toBe("sh");
  expect(snippetKeyForPath("/a/b/.zshrc")).toBe("sh");
  expect(snippetKeyForPath("/a/b/Dockerfile")).toBe("dockerfile");
  expect(snippetKeyForPath("/a/b/README.md")).toBe("md");
  expect(snippetKeyForPath("/a/b/util.mjs")).toBe("js");
  expect(snippetKeyForPath("/a/b/notes.txt")).toBe(null);
  expect(snippetKeyForPath("")).toBe(null);
  expect(snippetKeyForPath(null)).toBe(null);
});

test("snippetsFor returns fresh arrays (callers may not mutate the table)", () => {
  const a = snippetsFor("rs");
  a.push({ label: "x" });
  expect(labels(snippetsFor("rs"))).not.toContain("x");
});
