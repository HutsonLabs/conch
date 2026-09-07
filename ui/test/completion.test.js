// Zero-setup completion (ui/src/completion.js): document words and snippets
// behind the LSP source, exercised at the CompletionSource level. The vendored
// bundle doesn't export CompletionContext, so `ctx()` below is the minimal
// stand-in — the same state/pos/explicit/matchBefore surface CM hands a
// source, with matchBefore reimplemented the way CM does it (end-anchored
// search within the last 250 chars of the line).
import { test, expect } from "bun:test";
import {
  EditorState, languageForFilename, ensureSyntaxTree,
} from "../vendor/codemirror/codemirror.js";
import {
  createCompletion, fallbackSource, chainSources, snippetOptions, snippetTheme, isProse,
  MIN_TYPED, NO_COMPLETE_IN,
} from "../src/completion.js";

function ctx(state, pos = state.doc.length, explicit = false) {
  return {
    state, pos, explicit, aborted: false,
    matchBefore(re) {
      const line = state.doc.lineAt(pos);
      const start = Math.max(line.from, pos - 250);
      const str = line.text.slice(start - line.from, pos - line.from);
      const found = str.search(new RegExp(`(?:${re.source})$`, re.flags));
      return found < 0 ? null : { from: start + found, to: pos, text: str.slice(found) };
    },
  };
}

function stateFor(doc, filename = "notes.txt", extra = []) {
  const lang = languageForFilename(filename);
  const state = EditorState.create({ doc, extensions: [...extra, lang ? [lang] : []] });
  // A tiny doc parses fully in the initial budget, but be explicit: the
  // string/comment gate reads the tree.
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state;
}

const labels = (r) => (r?.options ?? []).map((o) => o.label);

// --- Document words ---------------------------------------------------------

test("words from the document are offered while typing", async () => {
  const s = stateFor("alpha beta gamma\nal");
  const r = await fallbackSource(null)(ctx(s));
  expect(labels(r)).toEqual(expect.arrayContaining(["alpha", "beta", "gamma"]));
  expect(r.from).toBe(s.doc.length - 2);
});

test("the token being typed is not offered as its own completion", async () => {
  const s = stateFor("alpha beta\nalp");
  const r = await fallbackSource(null)(ctx(s));
  expect(labels(r)).toContain("alpha");
  expect(labels(r)).not.toContain("alp");
});

test("a word that also occurs elsewhere is still offered", async () => {
  const s = stateFor("format the format");
  const r = await fallbackSource(null)(ctx(s));
  expect(labels(r)).toContain("format");
});

test("nothing before MIN_TYPED identifier chars unless explicit", async () => {
  const s = stateFor("alpha beta\na");
  expect(MIN_TYPED).toBe(2);
  expect(await fallbackSource(null)(ctx(s))).toBe(null);
  const explicit = await fallbackSource(null)(ctx(s, s.doc.length, true));
  expect(labels(explicit)).toContain("alpha");
});

test("explicit trigger (⌃Space) in a plain-text file returns words even with no token", async () => {
  const s = stateFor("hello world ");
  expect(await fallbackSource(null)(ctx(s))).toBe(null);
  const r = await fallbackSource(null)(ctx(s, s.doc.length, true));
  expect(r.from).toBe(s.doc.length);
  expect(labels(r)).toEqual(expect.arrayContaining(["hello", "world"]));
});

test("word options are typed 'text' and the result can be filtered client-side", async () => {
  const s = stateFor("alpha beta\nal");
  const r = await fallbackSource(null)(ctx(s));
  for (const o of r.options.filter((o) => o.type !== "snippet")) expect(o.type).toBe("text");
  expect(r.validFor).toBeInstanceOf(RegExp);
  expect(r.validFor.test("alphab")).toBe(true);
  expect(r.validFor.test("alpha b")).toBe(false);
});

test("a $-prefixed name completes to the same name whatever the grammar's wordChars", async () => {
  // Plain text: `$` is not a word char, so the offered word is "scope" and
  // `from` sits after the `$` — accepting it still yields "$scope".
  const plain = stateFor("$scope other\n$s");
  let r = await fallbackSource(null)(ctx(plain));
  expect(labels(r)).toContain("scope");
  expect(plain.doc.sliceString(0, r.from) + "scope").toEndWith("\n$scope");
  // JavaScript declares `$` a word char: one token, `from` at the `$`.
  const js = stateFor("$scope other\n$s", "a.js");
  r = await fallbackSource("js")(ctx(js));
  expect(labels(r)).toContain("$scope");
  expect(r.from).toBe(js.doc.length - 2);
});

// --- Comments and strings ---------------------------------------------------

test("no word completion inside a string or a comment where the grammar can tell", async () => {
  expect(NO_COMPLETE_IN).toEqual(expect.arrayContaining(["String", "Comment", "LineComment", "BlockComment"]));
  const inString = stateFor('const alpha = 1;\nconst x = "al', "a.js");
  expect(await fallbackSource("js")(ctx(inString))).toBe(null);
  const inComment = stateFor("const alpha = 1;\n// al", "a.js");
  expect(await fallbackSource("js")(ctx(inComment))).toBe(null);
  const inBlock = stateFor("const alpha = 1;\n/* al", "a.js");
  expect(await fallbackSource("js")(ctx(inBlock))).toBe(null);
  const inCode = stateFor("const alpha = 1;\nconst x = al", "a.js");
  expect(labels(await fallbackSource("js")(ctx(inCode)))).toContain("alpha");
});

test("python strings and comments are gated too", async () => {
  const inString = stateFor('alpha = 1\nx = "al', "a.py");
  expect(await fallbackSource("py")(ctx(inString))).toBe(null);
  const inComment = stateFor("alpha = 1\n# al", "a.py");
  expect(await fallbackSource("py")(ctx(inComment))).toBe(null);
});

test("StreamLanguage modes (shell) gate on their lowercase token names", async () => {
  const inString = stateFor('alpha=1\necho "al', "run.sh");
  expect(await fallbackSource("sh")(ctx(inString))).toBe(null);
  const inComment = stateFor("alpha=1\n# al", "run.sh");
  expect(await fallbackSource("sh")(ctx(inComment))).toBe(null);
  const inCode = stateFor("alpha=1\necho $al", "run.sh");
  expect(labels(await fallbackSource("sh")(ctx(inCode)))).toContain("alpha");
});

// --- Snippets ---------------------------------------------------------------

test("snippets for the language appear as type 'snippet' with an apply function", async () => {
  const s = stateFor("let x = 1;\nfn", "main.rs");
  const r = await fallbackSource("rs")(ctx(s));
  const fn = r.options.find((o) => o.label === "fn");
  expect(fn).toBeDefined();
  expect(fn.type).toBe("snippet");
  expect(typeof fn.apply).toBe("function");
  expect(typeof fn.detail).toBe("string");
});

test("a document word that is also a snippet label is listed once, as the snippet", async () => {
  const s = stateFor("fn main() {}\nfn", "main.rs");
  const r = await fallbackSource("rs")(ctx(s));
  const fns = r.options.filter((o) => o.label === "fn");
  expect(fns.length).toBe(1);
  expect(fns[0].type).toBe("snippet");
});

test("snippet options are built once per language key", () => {
  expect(snippetOptions("rs")).toBe(snippetOptions("rs"));
  expect(snippetOptions("rs")).not.toBe(snippetOptions("go"));
  expect(snippetOptions(null).length).toBeGreaterThan(0); // the generic set
});

test("the snippet icon theme builds", () => {
  expect(snippetTheme).toBeDefined();
});

// --- Chaining behind the LSP ------------------------------------------------

test("chainSources: the first source with options wins; null and empty fall through", async () => {
  const empty = async () => ({ from: 0, options: [] });
  const none = async () => null;
  const words = async () => ({ from: 0, options: [{ label: "w" }] });
  const chained = chainSources(none, empty, words);
  expect(labels(await chained({ aborted: false }))).toEqual(["w"]);
  const first = chainSources(words, async () => ({ from: 0, options: [{ label: "z" }] }));
  expect(labels(await first({ aborted: false }))).toEqual(["w"]);
  expect(await chainSources(none, empty)({ aborted: false })).toBe(null);
});

test("chainSources: an aborted context stops the chain", async () => {
  let ran = false;
  const chained = chainSources(async () => null, async () => { ran = true; return null; });
  expect(await chained({ aborted: true })).toBe(null);
  expect(ran).toBe(false);
});

function fakeDoc(path) {
  const ext = path.slice(path.lastIndexOf(".") + 1);
  return () => ({ root: "/r", path, ext });
}

test("LSP options come first and alone; words only when the server has nothing", async () => {
  const s = stateFor("alpha beta\nal");
  const lspOpts = [{ label: "alphaFromServer", type: "function" }];
  let answer = { from: s.doc.length - 2, options: lspOpts };
  const c = createCompletion({
    doc: fakeDoc("/r/a.rs"), enabled: () => true, lsp: async () => answer,
  });
  const withServer = await c.source(ctx(s));
  expect(labels(withServer)).toEqual(["alphaFromServer"]);
  expect(withServer.options[0]).toBe(lspOpts[0]);

  answer = null; // no server for this file / not ready
  expect(labels(await c.source(ctx(s)))).toContain("alpha");
  answer = { from: 0, options: [] }; // server answered, nothing to offer
  expect(labels(await c.source(ctx(s)))).toContain("alpha");
});

test("a source is still built without any LSP at all", async () => {
  const s = stateFor("alpha beta\nal");
  const c = createCompletion({ doc: fakeDoc("/r/a.rs"), enabled: () => true, lsp: null });
  expect(labels(await c.source(ctx(s)))).toContain("alpha");
});

test("the snippet set follows the file in front", async () => {
  const s = stateFor("x\nfn");
  let path = "/r/main.rs";
  const c = createCompletion({ doc: () => ({ root: "/r", path, ext: "rs" }), enabled: () => true, lsp: null });
  expect(labels(await c.source(ctx(s)))).toContain("println");
  path = "/r/main.go";
  expect(labels(await c.source(ctx(s)))).toContain("iferr");
  expect(labels(await c.source(ctx(s)))).not.toContain("derive"); // rust-only
});

test("setting off: no words, no snippets — the LSP still answers", async () => {
  const s = stateFor("alpha beta\nal");
  const c = createCompletion({ doc: fakeDoc("/r/a.rs"), enabled: () => false, lsp: async () => null });
  expect(await c.source(ctx(s))).toBe(null);
  expect(await c.source(ctx(s, s.doc.length, true))).toBe(null);
  const withServer = createCompletion({
    doc: fakeDoc("/r/a.rs"), enabled: () => false,
    lsp: async () => ({ from: 0, options: [{ label: "srv" }] }),
  });
  expect(labels(await withServer.source(ctx(s)))).toEqual(["srv"]);
});

// --- Wiring -----------------------------------------------------------------

test("extensions() register the source through languageData, ahead of the language's own", () => {
  const c = createCompletion({ doc: fakeDoc("/r/a.js"), enabled: () => true, lsp: null });
  const s = stateFor("x", "a.js", c.extensions());
  const sources = s.languageDataAt("autocomplete", 0);
  expect(sources[0]).toBe(c.source);
  // lang-javascript contributes its own (keywords, local names) — still there.
  expect(sources.length).toBeGreaterThan(1);
});

test("extensions() work in a plain-text state too (on request)", async () => {
  const c = createCompletion({ doc: fakeDoc("/r/a.txt"), enabled: () => true, lsp: null });
  const s = stateFor("hello help\nhe", "a.txt", c.extensions());
  const [src] = s.languageDataAt("autocomplete", 0);
  expect(labels(await src(ctx(s, s.doc.length, true)))).toEqual(expect.arrayContaining(["hello", "help"]));
});

// --- Prose ------------------------------------------------------------------

test("prose files (markdown, plain text, no grammar) only complete on ⌃Space", async () => {
  expect(isProse("/r/README.md")).toBe(true);
  expect(isProse("/r/notes.txt")).toBe(true);
  expect(isProse("/r/weird.unknownext")).toBe(true);
  expect(isProse("/r/main.rs")).toBe(false);
  expect(isProse("/r/Dockerfile")).toBe(false);
  for (const [path, name] of [["/r/README.md", "README.md"], ["/r/notes.txt", "notes.txt"]]) {
    const s = stateFor("the there then\nth", name);
    const c = createCompletion({ doc: fakeDoc(path), enabled: () => true, lsp: null });
    expect(await c.source(ctx(s))).toBe(null);
    const r = await c.source(ctx(s, s.doc.length, true));
    expect(labels(r)).toEqual(expect.arrayContaining(["there", "then"]));
  }
  // The markdown set is there on request.
  const md = stateFor("# Title\nta", "README.md");
  const c = createCompletion({ doc: fakeDoc("/r/README.md"), enabled: () => true, lsp: null });
  expect(labels(await c.source(ctx(md, md.doc.length, true)))).toContain("table");
});
